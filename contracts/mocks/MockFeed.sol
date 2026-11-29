// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Minimal Chainlink-style feed for local tests.
contract MockFeed {
    struct Round { int256 answer; uint256 updatedAt; }
    mapping(uint80 => Round) public rounds;
    uint80 public latest;

    function push(int256 answer) external { push(answer, block.timestamp); }

    function push(int256 answer, uint256 at) public {
        latest += 1;
        rounds[latest] = Round(answer, at);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        Round memory r = rounds[latest];
        return (latest, r.answer, r.updatedAt, r.updatedAt, latest);
    }

    function getRoundData(uint80 id) external view returns (uint80, int256, uint256, uint256, uint80) {
        Round memory r = rounds[id];
        require(r.updatedAt != 0, "No data present.");
        return (id, r.answer, r.updatedAt, r.updatedAt, id);
    }

    function decimals() external pure returns (uint8) { return 8; }
}
