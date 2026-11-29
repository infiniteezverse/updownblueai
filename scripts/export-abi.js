// Writes the contract ABIs the keeper and front end need to docs/abi.json.
// Run: npx hardhat compile && node scripts/export-abi.js
const fs = require("fs");
const path = require("path");

const art = (p) => JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "contracts", p), "utf8")).abi;
const out = {
  hub: art("PredictionHub.sol/PredictionHub.json"),
  token: art("TestUSD.sol/TestUSD.json"),
  feed: art("mocks/MockFeed.sol/MockFeed.json").filter((x) => ["latestRoundData", "getRoundData", "decimals"].includes(x.name)),
};
fs.writeFileSync(path.join(__dirname, "..", "docs", "abi.json"), JSON.stringify(out) + "\n");
console.log("wrote docs/abi.json");
