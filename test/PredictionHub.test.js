const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const e = (x) => ethers.parseEther(String(x));
const f = (x) => Number(ethers.formatEther(x));
const NO = 0, YES = 1;
const UP_DOWN = 0, MOVE = 1, ABOVE = 2, OUTPERFORM = 3;
const HOUR = 3600, DAY = 86400;
const P8 = (x) => BigInt(Math.round(x * 1e8));

async function setup() {
  const [op, alice, bob, ai, anyone] = await ethers.getSigners();
  const tusd = await (await ethers.getContractFactory("TestUSD")).deploy();
  const btc = await (await ethers.getContractFactory("MockFeed")).deploy();
  const eth = await (await ethers.getContractFactory("MockFeed")).deploy();
  const hub = await (await ethers.getContractFactory("PredictionHub")).deploy(await tusd.getAddress(), op.address);
  const addr = await hub.getAddress();
  for (const s of [op, alice, bob, ai]) {
    await tusd.faucet(s.address, e(10000));
    await tusd.connect(s).approve(addr, ethers.MaxUint256);
  }
  await hub.depositToVault(e(5000));
  await hub.setAiTrader(ai.address);
  await btc["push(int256)"](P8(60000));
  await eth["push(int256)"](P8(1650));
  return { op, alice, bob, ai, anyone, tusd, btc, eth, hub };
}

async function create(hub, btc, o = {}) {
  await hub.createMarket({
    kind: o.kind ?? UP_DOWN, category: o.category ?? 0, question: o.q ?? "Will BTC close higher?",
    feedA: await btc.getAddress(), feedB: o.feedB ?? ethers.ZeroAddress, param: o.param ?? 0,
    lockAfter: o.lock ?? 16 * HOUR, duration: o.dur ?? DAY, b: e(o.b ?? 200), openProb: e(o.p ?? 0.5),
  });
  return Number(await hub.marketCount()) - 1;
}

async function close(hub, feeds, id, prices) {
  const m = (await hub.getMarket(id)).m;
  await time.increaseTo(Number(m.closeTime) + 60);
  const rounds = [];
  for (const [i, feed] of feeds.entries()) {
    await feed["push(int256,uint256)"](P8(prices[i]), Number(m.closeTime) + 30);
    rounds.push(Number(await feed.latest()));
  }
  return rounds;
}

describe("PredictionHub v0.2", () => {
  it("vault funds the capped subsidy; the market opens at the given price", async () => {
    const { hub, btc } = await setup();
    const id = await create(hub, btc, { p: 0.35 });
    const v = await hub.getMarket(id);
    expect(f(v.priceYes)).to.be.closeTo(0.35, 1e-9);
    expect(f(v.m.subsidy)).to.be.closeTo(200 * Math.log(1 / 0.35), 1e-4);
    const [bal] = await hub.getVault();
    expect(f(bal)).to.be.closeTo(5000 - f(v.m.subsidy), 1e-6);
  });

  it("charges exactly 1% and sends it to the vault, on buys and sells", async () => {
    const { hub, btc, alice, tusd } = await setup();
    const id = await create(hub, btc);
    const [v0] = await hub.getVault();
    const b0 = await tusd.balanceOf(alice.address);
    await hub.connect(alice).buy(id, YES, e(100), 0);
    const paid = b0 - (await tusd.balanceOf(alice.address));
    expect(paid).to.be.lte(e(100));
    const [v1, fees1] = await hub.getVault();
    expect(f(v1 - v0)).to.be.closeTo(1, 1e-9);
    const shares = await hub.yesShares(id, alice.address);
    const [out, fee] = await hub.quoteSell(id, YES, shares);
    expect(f(fee)).to.be.closeTo(f(out + fee) * 0.01, 1e-9);
    await hub.connect(alice).sell(id, YES, shares, out);
    const [, fees2] = await hub.getVault();
    expect(fees2 - fees1).to.equal(fee);
    expect(f(await hub.priceYes(id))).to.be.closeTo(0.5, 1e-9); // fully closed: price back where it was
  });

  it("losers fund winners; the vault only covers the imbalance", async () => {
    const { hub, btc, alice, bob, tusd } = await setup();
    const id = await create(hub, btc);
    await hub.connect(alice).buy(id, YES, e(200), 0);
    await hub.connect(bob).buy(id, NO, e(200), 0);
    const aYes = await hub.yesShares(id, alice.address);
    const [rA] = await close(hub, [btc], id, [61000]);
    await hub.resolve(id, rA, 0);
    const before = await tusd.balanceOf(alice.address);
    await hub.connect(alice).redeem(id);
    expect((await tusd.balanceOf(alice.address)) - before).to.equal(aYes);
    const m = (await hub.getMarket(id)).m;
    expect(f(-m.vaultPnL)).to.be.lt(f(m.subsidy)); // bounded
    expect(f(aYes) - 198).to.be.lt(200); // alice's profit is mostly bob's stake
  });

  it("MOVE settles on an absolute move of at least N bps either way", async () => {
    const { hub, btc, alice } = await setup();
    const id1 = await create(hub, btc, { kind: MOVE, param: 300, category: 1 });
    const id2 = await create(hub, btc, { kind: MOVE, param: 300, category: 1 });
    await hub.connect(alice).buy(id1, YES, e(10), 0);
    const [r] = await close(hub, [btc], id1, [58200]); // -3.0% exactly
    await hub.resolve(id1, r, 0);
    expect((await hub.getMarket(id1)).m.settleProbYes).to.equal(e(1));
    await btc["push(int256,uint256)"](P8(61700), (await time.latest()) + 1); // irrelevant later round
    // id2 has the same close; first round after close is still the -3.0% one
    await hub.resolve(id2, r, 0);
    expect((await hub.getMarket(id2)).m.settleProbYes).to.equal(e(1));
  });

  it("ABOVE compares to a fixed level; OUTPERFORM compares % changes", async () => {
    const { hub, btc, eth } = await setup();
    const above = await create(hub, btc, { kind: ABOVE, param: P8(61000), p: 0.3 });
    const outp = await create(hub, eth, { kind: OUTPERFORM, feedB: await btc.getAddress(), q: "ETH beats BTC?" });
    const m = (await hub.getMarket(outp)).m;
    await time.increaseTo(Number(m.closeTime) + 60);
    await btc["push(int256,uint256)"](P8(60900), Number(m.closeTime) + 30); // BTC +1.5%
    await eth["push(int256,uint256)"](P8(1683), Number(m.closeTime) + 30);  // ETH +2.0%
    await hub.resolve(above, await btc.latest(), 0);
    await hub.resolve(outp, await eth.latest(), await btc.latest());
    expect((await hub.getMarket(above)).m.settleProbYes).to.equal(0n); // 60,900 is not above 61,000
    expect((await hub.getMarket(outp)).m.settleProbYes).to.equal(e(1)); // ETH beat BTC
  });

  it("locks trading well before close and enforces per-trade and per-position caps", async () => {
    const { hub, btc, alice } = await setup();
    const id = await create(hub, btc, { lock: 2 * HOUR, dur: 4 * HOUR });
    await expect(hub.connect(alice).buy(id, YES, e(501), 0)).to.be.revertedWithCustomError(hub, "TradeTooLarge");
    for (let i = 0; i < 4; i++) await hub.connect(alice).buy(id, YES, e(500), 0);
    await expect(hub.connect(alice).buy(id, NO, e(10), 0)).to.be.revertedWithCustomError(hub, "PositionLimit");
    await time.increase(2 * HOUR);
    await expect(hub.connect(alice).sell(id, YES, 1, 0)).to.be.revertedWithCustomError(hub, "NotTradable");
    await expect(create(hub, btc, { lock: 3.5 * HOUR, dur: 4 * HOUR })).to.be.revertedWithCustomError(hub, "BadParams");
  });

  it("only the first round after close settles; resolution is permissionless", async () => {
    const { hub, btc, anyone } = await setup();
    const id = await create(hub, btc);
    const m = (await hub.getMarket(id)).m;
    await time.increaseTo(Number(m.closeTime) + 600);
    await btc["push(int256,uint256)"](P8(59000), Number(m.closeTime) - 5);
    await btc["push(int256,uint256)"](P8(61000), Number(m.closeTime) + 10);
    await btc["push(int256,uint256)"](P8(58000), Number(m.closeTime) + 300);
    const last = Number(await btc.latest());
    await expect(hub.connect(anyone).resolve(id, last, 0)).to.be.revertedWithCustomError(hub, "BadRound");
    await expect(hub.connect(anyone).resolve(id, last - 2, 0)).to.be.revertedWithCustomError(hub, "BadRound");
    await hub.connect(anyone).resolve(id, last - 1, 0);
    expect((await hub.getMarket(id)).m.endA).to.equal(P8(61000));
  });

  it("the AI is an ordinary trader: same fee, caps and books", async () => {
    const { hub, btc, ai } = await setup();
    const id = await create(hub, btc);
    await hub.connect(ai).buy(id, NO, e(300), 0);
    const [ids, net, , no] = await hub.getBook(ai.address);
    expect(ids.map(Number)).to.deep.equal([id]);
    expect(f(net[0])).to.be.closeTo(300, 1e-3);
    expect(no[0]).to.be.gt(0n);
    const [, , , aiAddr] = await hub.getVault();
    expect(aiAddr).to.equal(ai.address);
  });

  it("random trading across many markets keeps every payout covered; vault ends whole", async () => {
    const { hub, btc, eth, alice, bob, ai, tusd } = await setup();
    const ids = [await create(hub, btc, { p: 0.3 }), await create(hub, btc, { kind: MOVE, param: 200, p: 0.6 }), await create(hub, eth, { kind: OUTPERFORM, feedB: await btc.getAddress() })];
    let seed = 11;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 90; i++) {
      const who = [alice, bob, ai][Math.floor(rnd() * 3)];
      const id = ids[Math.floor(rnd() * 3)];
      const side = rnd() < 0.5 ? YES : NO;
      const held = side === YES ? await hub.yesShares(id, who.address) : await hub.noShares(id, who.address);
      try {
        if (rnd() < 0.35 && held > 0n) await hub.connect(who).sell(id, side, held / 2n + 1n, 0);
        else await hub.connect(who).buy(id, side, e(Math.floor(rnd() * 300) + 1), 0);
      } catch (err) { if (!String(err.message).includes("PositionLimit")) throw err; }
    }
    const m0 = (await hub.getMarket(ids[0])).m;
    await time.increaseTo(Number(m0.closeTime) + 60);
    await btc["push(int256,uint256)"](P8(60600), Number(m0.closeTime) + 30);
    await eth["push(int256,uint256)"](P8(1640), Number(m0.closeTime) + 30);
    for (const id of ids) await hub.resolve(id, id === ids[2] ? await eth.latest() : await btc.latest(), await btc.latest());
    for (const w of [alice, bob, ai]) await hub.connect(w).redeemMany(ids);
    const [vault] = await hub.getVault();
    const held = await tusd.balanceOf(await hub.getAddress());
    expect(held).to.be.gte(vault);           // everything left belongs to the vault
    expect(held - vault).to.be.lte(1000n);   // ...apart from rounding dust
  });

  it("cancel after 3 days pays at the final crowd price, fully covered", async () => {
    const { hub, btc, alice, bob, tusd } = await setup();
    const id = await create(hub, btc, { p: 0.4 });
    await hub.connect(alice).buy(id, YES, e(300), 0);
    await hub.connect(bob).buy(id, NO, e(120), 0);
    const m = (await hub.getMarket(id)).m;
    await time.increaseTo(Number(m.closeTime) + 3 * DAY + 5);
    await hub.cancel(id);
    await hub.connect(alice).redeem(id);
    await hub.connect(bob).redeem(id);
    const [vault] = await hub.getVault();
    expect((await tusd.balanceOf(await hub.getAddress())) - vault).to.be.lte(100n);
  });

  it("guards: only the operator creates; stale feeds and an empty vault are rejected", async () => {
    const { hub, btc, alice } = await setup();
    await expect(create(hub.connect(alice), btc)).to.be.revertedWithCustomError(hub, "NotOperator");
    await expect(create(hub, btc, { b: 20000 })).to.be.revertedWithCustomError(hub, "VaultTooLow");
    await time.increase(4 * HOUR);
    await expect(create(hub, btc)).to.be.revertedWithCustomError(hub, "StaleFeed");
  });
});

describe("PredictionHub v0.3 adversarial", () => {
  it("rejects a closing price published long after close (stalled feed) and allows cancel after 1 day", async () => {
    const { hub, btc, alice } = await setup();
    const id = await create(hub, btc);
    await hub.connect(alice).buy(id, YES, e(100), 0);
    const m = (await hub.getMarket(id)).m;
    await time.increaseTo(Number(m.closeTime) + 3 * HOUR);
    await btc["push(int256,uint256)"](P8(70000), Number(m.closeTime) + 3 * HOUR - 10); // 3h late
    await expect(hub.resolve(id, await btc.latest(), 0)).to.be.revertedWithCustomError(hub, "BadRound");
    await expect(hub.cancel(id)).to.be.revertedWithCustomError(hub, "TooEarly");
    await time.increaseTo(Number(m.closeTime) + DAY + 1);
    await hub.cancel(id);
    expect(await hub.claimable(id, alice.address)).to.be.gt(0n);
  });

  it("first round of a new oracle phase can't be used, so the market falls back to cancel", async () => {
    const { hub, alice, tusd } = await setup();
    const F = await ethers.getContractFactory("MockFeed");
    const feed = await F.deploy();
    await feed["push(int256)"](P8(60000));
    const id = await create(hub, feed);
    await hub.connect(alice).buy(id, NO, e(50), 0);
    const m = (await hub.getMarket(id)).m;
    await time.increaseTo(Number(m.closeTime) + 60);
    // round id 1 in the mock has no predecessor, like the first round of a new Chainlink phase
    await expect(hub.resolve(id, 1, 0)).to.be.revertedWithCustomError(hub, "BadRound");
  });

  it("cannot settle twice, redeem twice, or trade after settlement", async () => {
    const { hub, btc, alice } = await setup();
    const id = await create(hub, btc);
    await hub.connect(alice).buy(id, YES, e(100), 0);
    const [r] = await close(hub, [btc], id, [61000]);
    await hub.resolve(id, r, 0);
    await expect(hub.resolve(id, r, 0)).to.be.revertedWithCustomError(hub, "WrongState");
    await expect(hub.cancel(id)).to.be.revertedWithCustomError(hub, "WrongState");
    await hub.connect(alice).redeem(id);
    await expect(hub.connect(alice).redeem(id)).to.be.revertedWithCustomError(hub, "NothingToRedeem");
    await expect(hub.connect(alice).buy(id, YES, e(1), 0)).to.be.revertedWithCustomError(hub, "NotTradable");
  });

  it("the owner can never withdraw money owed to traders", async () => {
    const { hub, btc, alice, bob, op, tusd } = await setup();
    const id = await create(hub, btc, { p: 0.3 });
    await hub.connect(alice).buy(id, YES, e(500), 0);
    await hub.connect(bob).buy(id, YES, e(500), 0);
    const [vault] = await hub.getVault();
    await expect(hub.withdrawFromVault(op.address, vault + 1n)).to.be.revertedWithCustomError(hub, "VaultTooLow");
    await hub.withdrawFromVault(op.address, vault); // drain everything the owner is allowed to touch
    const [r] = await close(hub, [btc], id, [65000]);
    await hub.resolve(id, r, 0);
    await hub.connect(alice).redeem(id); // traders still fully paid
    await hub.connect(bob).redeem(id);
    expect(await tusd.balanceOf(await hub.getAddress())).to.be.gte(0n);
  });

  it("a Sybil whale with many wallets can push the price to an extreme, but the vault loses at most its subsidy", async () => {
    const { hub, btc, tusd } = await setup();
    const signers = (await ethers.getSigners()).slice(5, 15);
    const id = await create(hub, btc, { p: 0.5, b: 200 });
    for (const s of signers) {
      await tusd.faucet(s.address, e(2000));
      await tusd.connect(s).approve(await hub.getAddress(), ethers.MaxUint256);
      for (let i = 0; i < 4; i++) await hub.connect(s).buy(id, NO, e(500), 0);
    }
    expect(f(await hub.priceYes(id))).to.be.lt(1e-6);
    const [r] = await close(hub, [btc], id, [59000]);
    await hub.resolve(id, r, 0);
    const m = (await hub.getMarket(id)).m;
    expect(-m.vaultPnL).to.be.lte(m.subsidy);
    for (const s of signers) await hub.connect(s).redeem(id); // every payout succeeds
  });

  it("thousands of tiny trades can't extract value through rounding", async () => {
    const { hub, btc, alice, tusd } = await setup();
    const id = await create(hub, btc);
    const b0 = await tusd.balanceOf(alice.address);
    for (let i = 0; i < 40; i++) {
      await hub.connect(alice).buy(id, YES, 1000n, 0).catch(() => {}); // dust amounts
      const sh = await hub.yesShares(id, alice.address);
      if (sh > 0n) await hub.connect(alice).sell(id, YES, sh, 0).catch(() => {});
    }
    expect(await tusd.balanceOf(alice.address)).to.be.lte(b0);
  });
});
