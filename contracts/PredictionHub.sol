// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/*
 * PredictionHub v0.2 (Up Down Blue AI), humans vs AI. TESTNET PROTOTYPE ONLY. NOT AUDITED. NO REAL FUNDS.
 *
 * Roles
 *   - Platform vault: the neutral market maker. Funds each market's LMSR subsidy (a capped,
 *     known-in-advance maximum loss) and collects the 1% trading fee. Fees refill the vault.
 *   - Humans and the AI: ordinary traders with identical rules, fees and limits. The AI is just
 *     the wallet registered as `aiTrader` so the site can label it.
 *   - Operator: opens markets (question + rules + opening price). Cannot settle them.
 *
 * Questions (YES = "Long", NO = "Short"), all settled from Chainlink price feeds by anyone:
 *   UP_DOWN    YES if A closes above its opening price
 *   MOVE       YES if A moves at least `param` basis points up OR down from open
 *   ABOVE      YES if A closes above the level `param` (feed decimals)
 *   OUTPERFORM YES if A's % change beats B's % change
 *
 * Trading is open from creation until `lockTime`, which is well before `closeTime`.
 * Settlement needs the first feed round after close, published within MAX_SETTLE_DELAY of it.
 * If the feed stalls, nobody can settle on a stale-forward price; after CANCEL_DELAY anyone can
 * cancel and every position is paid at the final market price.
 * Losers fund winners through the market maker; the vault only covers the imbalance.
 */

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SD59x18, sd, exp, ln} from "@prb/math/src/SD59x18.sol";

interface IPriceFeed {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
    function getRoundData(uint80 roundId) external view returns (uint80, int256, uint256, uint256, uint80);
}

contract PredictionHub is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Side { NO, YES }
    enum Kind { UP_DOWN, MOVE, ABOVE, OUTPERFORM }
    enum State { None, Open, Resolved, Cancelled }

    struct NewMarket {
        Kind kind;
        uint8 category;      // 0 = always-on, 1 = "Beat Blue AI"
        string question;
        address feedA;
        address feedB;       // OUTPERFORM only
        int256 param;        // MOVE: basis points; ABOVE: price level in feed decimals
        uint64 lockAfter;    // seconds from now until trading locks
        uint64 duration;     // seconds from now until the price is checked
        uint256 b;           // LMSR liquidity
        uint256 openProb;    // opening YES price (1e18 = 100%)
    }

    struct Market {
        Kind kind;
        uint8 category;
        State state;
        uint64 openTime;
        uint64 lockTime;
        uint64 closeTime;
        string question;
        address feedA;
        address feedB;
        int256 param;
        int256 startA;
        int256 startB;
        int256 endA;
        int256 endB;
        int256 b;
        int256 qSeed;
        uint256 openProb;
        uint256 totalYes;
        uint256 totalNo;
        int256 netCollected;   // paid in by traders minus paid back on sells (fees excluded)
        uint256 subsidy;
        uint256 volume;        // gross trade value, fees included
        uint256 settleProbYes; // 1e18 YES won, 0 NO won, crowd price if cancelled
        int256 vaultPnL;       // market maker result for this market
    }

    struct MarketView { uint256 id; Market m; uint256 priceYes; bool tradable; }

    IERC20 public immutable collateral;
    address public operator;
    address public aiTrader;

    uint256 public constant ONE = 1e18;
    uint256 public constant FEE_BPS = 100;               // 1%
    uint256 public constant MAX_TRADE = 500e18;          // per transaction
    uint256 public constant MAX_POSITION = 2_000e18;     // net amount in, per wallet per market
    uint256 public constant MIN_PROB = 0.03e18;
    uint256 public constant MAX_PROB = 0.97e18;
    uint256 public constant MAX_FEED_STALENESS = 3 hours;
    uint256 public constant MIN_LOCK_GAP = 1 hours;      // trading must lock at least this long before close
    uint256 public constant CANCEL_DELAY = 1 days;
    uint256 public constant MAX_SETTLE_DELAY = 2 hours;  // a closing price published later than this is not trusted
    uint256 private constant DUST = 1e12;

    uint256 public vaultBalance;
    uint256 public totalFees;
    int256 public totalVaultPnL;

    Market[] internal markets;
    mapping(uint256 => mapping(address => uint256)) public yesShares;
    mapping(uint256 => mapping(address => uint256)) public noShares;
    mapping(uint256 => mapping(address => int256)) public netIn; // what a wallet put into a market, fees included
    mapping(address => uint256[]) internal userMarkets;
    address[] internal traders;
    mapping(address => bool) internal isTrader;

    event OperatorChanged(address operator);
    event AiTraderChanged(address aiTrader);
    event VaultDeposit(address indexed from, uint256 amount);
    event VaultWithdraw(address indexed to, uint256 amount);
    event MarketCreated(uint256 indexed id, Kind kind, uint8 category, string question, uint256 openProb, uint64 lockTime, uint64 closeTime);
    event Trade(uint256 indexed id, address indexed trader, Side side, bool isBuy, uint256 shares, uint256 value, uint256 fee, uint256 newPriceYes);
    event Resolved(uint256 indexed id, Side winner, int256 endA, int256 endB, int256 vaultPnL);
    event Cancelled(uint256 indexed id, uint256 settleProbYes);
    event Redeemed(uint256 indexed id, address indexed trader, uint256 payout);

    error BadParams();
    error NotOperator();
    error WrongState();
    error NotTradable();
    error TooEarly();
    error StaleFeed();
    error BadRound();
    error Slippage();
    error TradeTooLarge();
    error PositionLimit();
    error InsufficientShares();
    error NothingToRedeem();
    error VaultTooLow();

    constructor(IERC20 _collateral, address _operator) Ownable(msg.sender) {
        collateral = _collateral;
        operator = _operator;
        emit OperatorChanged(_operator);
    }

    modifier onlyOperator() {
        if (msg.sender != operator && msg.sender != owner()) revert NotOperator();
        _;
    }

    // ------------------------------------------------------------------ admin + vault

    function setOperator(address op) external onlyOwner {
        if (op == address(0)) revert BadParams();
        operator = op;
        emit OperatorChanged(op);
    }

    function setAiTrader(address ai) external onlyOwner {
        aiTrader = ai;
        emit AiTraderChanged(ai);
    }

    function depositToVault(uint256 amount) external nonReentrant {
        vaultBalance += amount;
        collateral.safeTransferFrom(msg.sender, address(this), amount);
        emit VaultDeposit(msg.sender, amount);
    }

    function withdrawFromVault(address to, uint256 amount) external onlyOwner nonReentrant {
        if (amount > vaultBalance) revert VaultTooLow();
        vaultBalance -= amount;
        collateral.safeTransfer(to, amount);
        emit VaultWithdraw(to, amount);
    }

    // ------------------------------------------------------------------ create

    function subsidyFor(uint256 b, uint256 p) public pure returns (uint256) {
        uint256 pMin = p < ONE - p ? p : ONE - p;
        return uint256(sd(int256(b)).mul(ln(sd(int256(ONE)).div(sd(int256(pMin))))).unwrap()) + DUST;
    }

    function _freshPrice(address feed) internal view returns (int256 price) {
        uint256 updatedAt;
        (, price,, updatedAt,) = IPriceFeed(feed).latestRoundData();
        if (price <= 0 || block.timestamp - updatedAt > MAX_FEED_STALENESS) revert StaleFeed();
    }

    function createMarket(NewMarket calldata p) external onlyOperator returns (uint256 id) {
        if (p.lockAfter == 0 || uint256(p.lockAfter) + MIN_LOCK_GAP > p.duration || p.duration > 30 days) revert BadParams();
        if (p.b == 0 || p.b > 100_000e18 || p.openProb < MIN_PROB || p.openProb > MAX_PROB) revert BadParams();
        if (p.kind == Kind.MOVE && (p.param <= 0 || p.param >= 10_000)) revert BadParams();
        if (p.kind == Kind.ABOVE && p.param <= 0) revert BadParams();
        if (p.kind == Kind.OUTPERFORM && (p.feedB == address(0) || p.feedB == p.feedA)) revert BadParams();

        uint256 subsidy = subsidyFor(p.b, p.openProb);
        if (vaultBalance < subsidy) revert VaultTooLow();
        vaultBalance -= subsidy;

        id = markets.length;
        Market storage m = markets.push();
        m.kind = p.kind;
        m.category = p.category;
        m.state = State.Open;
        m.openTime = uint64(block.timestamp);
        m.lockTime = uint64(block.timestamp) + p.lockAfter;
        m.closeTime = uint64(block.timestamp) + p.duration;
        m.question = p.question;
        m.feedA = p.feedA;
        m.param = p.param;
        m.startA = _freshPrice(p.feedA);
        if (p.kind == Kind.OUTPERFORM) {
            m.feedB = p.feedB;
            m.startB = _freshPrice(p.feedB);
        }
        m.b = int256(p.b);
        SD59x18 pr = sd(int256(p.openProb));
        m.qSeed = sd(int256(p.b)).mul(ln(pr.div(sd(int256(ONE)) - pr))).unwrap();
        m.openProb = p.openProb;
        m.subsidy = subsidy;
        emit MarketCreated(id, p.kind, p.category, p.question, p.openProb, m.lockTime, m.closeTime);
    }

    // ------------------------------------------------------------------ pricing (LMSR)

    function _lse(int256 b, int256 qY, int256 qN) internal pure returns (SD59x18 mx, SD59x18 eY, SD59x18 eN) {
        SD59x18 bb = sd(b);
        SD59x18 x = sd(qY).div(bb);
        SD59x18 y = sd(qN).div(bb);
        mx = x.gt(y) ? x : y;
        eY = exp(x - mx);
        eN = exp(y - mx);
    }

    function _cost(int256 b, int256 qY, int256 qN) internal pure returns (int256) {
        (SD59x18 mx, SD59x18 eY, SD59x18 eN) = _lse(b, qY, qN);
        return sd(b).mul(mx + ln(eY + eN)).unwrap();
    }

    function _q(Market storage m) internal view returns (int256, int256) {
        return (m.qSeed + int256(m.totalYes), int256(m.totalNo));
    }

    function priceYes(uint256 id) public view returns (uint256) {
        Market storage m = markets[id];
        (int256 qY, int256 qN) = _q(m);
        (, SD59x18 eY, SD59x18 eN) = _lse(m.b, qY, qN);
        return uint256(eY.div(eY + eN).unwrap());
    }

    /// Cost (before fee) of buying `shares` now.
    function costOf(uint256 id, Side side, uint256 shares) public view returns (uint256) {
        Market storage m = markets[id];
        (int256 qY, int256 qN) = _q(m);
        int256 c0 = _cost(m.b, qY, qN);
        int256 c1 = side == Side.YES ? _cost(m.b, qY + int256(shares), qN) : _cost(m.b, qY, qN + int256(shares));
        return uint256(c1 - c0) + 1;
    }

    /// Shares that `net` (after fee) buys now; never costs more than `net`.
    function sharesFor(uint256 id, Side side, uint256 net) public view returns (uint256 shares) {
        Market storage m = markets[id];
        (int256 qY, int256 qN) = _q(m);
        (SD59x18 mx, SD59x18 eY, SD59x18 eN) = _lse(m.b, qY, qN);
        SD59x18 bb = sd(m.b);
        SD59x18 k = exp(sd(int256(net)).div(bb));
        SD59x18 other = side == Side.YES ? eN : eY;
        SD59x18 own = side == Side.YES ? sd(qY).div(bb) : sd(qN).div(bb);
        int256 raw = (mx + ln(k.mul(eY + eN) - other) - own).mul(bb).unwrap();
        if (raw <= 0) return 0;
        shares = uint256(raw);
        shares -= shares / 1e9 + 1;
        while (shares > 0 && costOf(id, side, shares) > net) shares -= shares / 1e6 + 1;
    }

    /// Front-end quote for spending `amount` (fee included).
    function quoteBuy(uint256 id, Side side, uint256 amount) external view returns (uint256 shares, uint256 fee, uint256 newPriceYes) {
        fee = (amount * FEE_BPS) / 10_000;
        shares = sharesFor(id, side, amount - fee);
        Market storage m = markets[id];
        (int256 qY, int256 qN) = _q(m);
        if (side == Side.YES) qY += int256(shares); else qN += int256(shares);
        (, SD59x18 eY, SD59x18 eN) = _lse(m.b, qY, qN);
        newPriceYes = uint256(eY.div(eY + eN).unwrap());
    }

    /// What selling `shares` pays out now, after the fee.
    function quoteSell(uint256 id, Side side, uint256 shares) public view returns (uint256 out, uint256 fee) {
        Market storage m = markets[id];
        (int256 qY, int256 qN) = _q(m);
        int256 c0 = _cost(m.b, qY, qN);
        int256 c1 = side == Side.YES ? _cost(m.b, qY - int256(shares), qN) : _cost(m.b, qY, qN - int256(shares));
        int256 r = c0 - c1 - 1;
        uint256 gross = r > 0 ? uint256(r) : 0;
        fee = (gross * FEE_BPS) / 10_000;
        out = gross - fee;
    }

    function isTradable(uint256 id) public view returns (bool) {
        Market storage m = markets[id];
        return m.state == State.Open && block.timestamp < m.lockTime;
    }

    // ------------------------------------------------------------------ trading

    function _track(uint256 id) internal {
        if (netIn[id][msg.sender] == 0 && yesShares[id][msg.sender] == 0 && noShares[id][msg.sender] == 0) {
            uint256[] storage list = userMarkets[msg.sender];
            if (list.length == 0 || list[list.length - 1] != id) list.push(id);
        }
        if (!isTrader[msg.sender]) { isTrader[msg.sender] = true; traders.push(msg.sender); }
    }

    /// Spend `amount` (1% fee included) on YES (Long) or NO (Short).
    function buy(uint256 id, Side side, uint256 amount, uint256 minShares) external nonReentrant returns (uint256 shares) {
        if (!isTradable(id)) revert NotTradable();
        if (amount == 0 || amount > MAX_TRADE) revert TradeTooLarge();
        uint256 fee = (amount * FEE_BPS) / 10_000;
        shares = sharesFor(id, side, amount - fee);
        if (shares == 0 || shares < minShares) revert Slippage();
        uint256 cost = costOf(id, side, shares);
        uint256 paid = cost + fee;
        _track(id);
        int256 newNet = netIn[id][msg.sender] + int256(paid);
        if (newNet > int256(MAX_POSITION)) revert PositionLimit();
        netIn[id][msg.sender] = newNet;

        Market storage m = markets[id];
        if (side == Side.YES) { m.totalYes += shares; yesShares[id][msg.sender] += shares; }
        else { m.totalNo += shares; noShares[id][msg.sender] += shares; }
        m.netCollected += int256(cost);
        m.volume += paid;
        vaultBalance += fee;
        totalFees += fee;
        collateral.safeTransferFrom(msg.sender, address(this), paid);
        emit Trade(id, msg.sender, side, true, shares, paid, fee, priceYes(id));
    }

    /// Sell back shares at the current price (1% fee). Use it to reduce, close or flip a view.
    function sell(uint256 id, Side side, uint256 shares, uint256 minOut) external nonReentrant returns (uint256 out) {
        if (!isTradable(id)) revert NotTradable();
        mapping(address => uint256) storage book = side == Side.YES ? yesShares[id] : noShares[id];
        if (shares == 0 || book[msg.sender] < shares) revert InsufficientShares();
        uint256 fee;
        (out, fee) = quoteSell(id, side, shares);
        if (out < minOut) revert Slippage();
        Market storage m = markets[id];
        book[msg.sender] -= shares;
        if (side == Side.YES) m.totalYes -= shares; else m.totalNo -= shares;
        m.netCollected -= int256(out + fee);
        m.volume += out + fee;
        netIn[id][msg.sender] -= int256(out);
        vaultBalance += fee;
        totalFees += fee;
        collateral.safeTransfer(msg.sender, out);
        emit Trade(id, msg.sender, side, false, shares, out, fee, priceYes(id));
    }

    // ------------------------------------------------------------------ resolution (permissionless)

    function _closePrice(address feed, uint80 roundId, uint64 closeTime) internal view returns (int256 price) {
        uint256 at;
        (, price,, at,) = IPriceFeed(feed).getRoundData(roundId);
        if (price <= 0 || at < closeTime || at > closeTime + MAX_SETTLE_DELAY) revert BadRound();
        try IPriceFeed(feed).getRoundData(roundId - 1) returns (uint80, int256, uint256, uint256 prevAt, uint80) {
            if (prevAt >= closeTime) revert BadRound(); // must be the FIRST round at/after close
        } catch { revert BadRound(); }
    }

    /// Settle with the first Chainlink round at/after close for feed A (and feed B for OUTPERFORM).
    function resolve(uint256 id, uint80 roundA, uint80 roundB) external {
        Market storage m = markets[id];
        if (m.state != State.Open) revert WrongState();
        if (block.timestamp < m.closeTime) revert TooEarly();
        int256 a = _closePrice(m.feedA, roundA, m.closeTime);
        int256 bEnd = m.kind == Kind.OUTPERFORM ? _closePrice(m.feedB, roundB, m.closeTime) : int256(0);
        bool yes;
        if (m.kind == Kind.UP_DOWN) yes = a > m.startA;
        else if (m.kind == Kind.ABOVE) yes = a > m.param;
        else if (m.kind == Kind.MOVE) {
            int256 diff = a > m.startA ? a - m.startA : m.startA - a;
            yes = diff * 10_000 >= m.param * m.startA;
        } else yes = a * m.startB > bEnd * m.startA; // a/startA > bEnd/startB
        m.endA = a;
        m.endB = bEnd;
        m.state = State.Resolved;
        _release(m, yes ? ONE : 0);
        emit Resolved(id, yes ? Side.YES : Side.NO, a, bEnd, m.vaultPnL);
    }

    /// Safety valve: unresolved 1 day after close -> anyone can cancel; positions pay at the final market price.
    function cancel(uint256 id) external {
        Market storage m = markets[id];
        if (m.state != State.Open) revert WrongState();
        if (block.timestamp < m.closeTime + CANCEL_DELAY) revert TooEarly();
        uint256 p = priceYes(id);
        m.state = State.Cancelled;
        _release(m, p);
        emit Cancelled(id, p);
    }

    function _value(uint256 y, uint256 n, uint256 p) internal pure returns (uint256) {
        return (y * p) / ONE + (n * (ONE - p)) / ONE;
    }

    /// Reserve what traders are owed and return everything else (subsidy +/- result) to the vault.
    function _release(Market storage m, uint256 p) internal {
        m.settleProbYes = p;
        uint256 owed = _value(m.totalYes, m.totalNo, p);
        uint256 escrow = uint256(int256(m.subsidy) + m.netCollected);
        uint256 back = escrow > owed ? escrow - owed : 0;
        vaultBalance += back;
        m.vaultPnL = int256(back) - int256(m.subsidy);
        totalVaultPnL += m.vaultPnL;
    }

    function claimable(uint256 id, address user) public view returns (uint256) {
        Market storage m = markets[id];
        if (m.state != State.Resolved && m.state != State.Cancelled) return 0;
        return _value(yesShares[id][user], noShares[id][user], m.settleProbYes);
    }

    function redeem(uint256 id) public nonReentrant returns (uint256 payout) {
        payout = claimable(id, msg.sender);
        if (payout == 0) revert NothingToRedeem();
        Market storage m = markets[id];
        m.totalYes -= yesShares[id][msg.sender];
        m.totalNo -= noShares[id][msg.sender];
        yesShares[id][msg.sender] = 0;
        noShares[id][msg.sender] = 0;
        netIn[id][msg.sender] -= int256(payout); // so profit/loss = position value - netIn, always
        collateral.safeTransfer(msg.sender, payout);
        emit Redeemed(id, msg.sender, payout);
    }

    function redeemMany(uint256[] calldata ids) external returns (uint256 total) {
        for (uint256 i; i < ids.length; i++) if (claimable(ids[i], msg.sender) > 0) total += redeem(ids[i]);
    }

    // ------------------------------------------------------------------ views for the site and the AI

    function marketCount() external view returns (uint256) { return markets.length; }

    function getMarket(uint256 id) public view returns (MarketView memory) {
        return MarketView(id, markets[id], priceYes(id), isTradable(id));
    }

    function getLatestMarkets(uint256 count) external view returns (MarketView[] memory out) {
        uint256 n = markets.length;
        if (count > n) count = n;
        out = new MarketView[](count);
        for (uint256 i; i < count; i++) out[i] = getMarket(n - 1 - i);
    }

    function getTraders() external view returns (address[] memory) { return traders; }

    /// Everything a wallet holds, for portfolios and the leaderboard.
    function getBook(address user)
        external view
        returns (uint256[] memory ids, int256[] memory net, uint256[] memory yes, uint256[] memory no, uint256[] memory claims)
    {
        ids = userMarkets[user];
        net = new int256[](ids.length);
        yes = new uint256[](ids.length);
        no = new uint256[](ids.length);
        claims = new uint256[](ids.length);
        for (uint256 i; i < ids.length; i++) {
            net[i] = netIn[ids[i]][user];
            yes[i] = yesShares[ids[i]][user];
            no[i] = noShares[ids[i]][user];
            claims[i] = claimable(ids[i], user);
        }
    }

    function getVault() external view returns (uint256 balance, uint256 fees, int256 pnl, address ai) {
        return (vaultBalance, totalFees, totalVaultPnL, aiTrader);
    }
}
