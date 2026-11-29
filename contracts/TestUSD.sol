// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// Worthless test token with an open faucet. TESTNET ONLY.
contract TestUSD is ERC20 {
    uint256 public constant FAUCET_LIMIT = 10_000e18;

    constructor() ERC20("Test USD (no value)", "tUSD") {}

    uint256 public constant CLAIM_AMOUNT = 1_000e18;

    function faucet(address to, uint256 amount) external {
        require(amount <= FAUCET_LIMIT, "faucet limit");
        _mint(to, amount);
    }

    /// One-click top-up for the front end.
    function claim() external {
        _mint(msg.sender, CLAIM_AMOUNT);
    }
}
