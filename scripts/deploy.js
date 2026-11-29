// Deploys TestUSD + PredictionHub to Base Sepolia and writes docs/config.json.
// Normally run by the GitHub "Deploy" workflow (the key lives only in GitHub secrets).
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");

const FEEDS = {
  // Chainlink price feed proxies on Base Sepolia (verified live, Nov 2026)
  BTC: "0x0FB99723Aee6f420beAD13e6bBB79b7E6F034298",
  ETH: "0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1",
};

async function main() {
  const { ethers, network } = hre;
  const cfgPath = path.join(__dirname, "..", "docs", "config.json");
  if (fs.existsSync(cfgPath) && JSON.parse(fs.readFileSync(cfgPath, "utf8")).hub && process.env.FORCE !== "true") {
    throw new Error("docs/config.json already has a hub. Set FORCE=true to deploy a fresh one.");
  }
  const [deployer] = await ethers.getSigners();
  console.log("deployer / AI operator:", deployer.address);

  const token = await (await ethers.getContractFactory("TestUSD")).deploy();
  await token.waitForDeployment();
  const hub = await (await ethers.getContractFactory("PredictionHub")).deploy(await token.getAddress(), deployer.address);
  await hub.waitForDeployment();

  const config = {
    network: network.name,
    chainId: 84532,
    chainName: "Base Sepolia",
    rpc: "https://sepolia.base.org",
    explorer: "https://sepolia.basescan.org",
    hub: await hub.getAddress(),
    token: await token.getAddress(),
    operator: deployer.address,
    deployedAt: new Date().toISOString(),
    assets: Object.entries(FEEDS).map(([symbol, feed]) => ({ symbol, feed })),
  };
  fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2) + "\n");
  console.log(config);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
