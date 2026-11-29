// Full local rehearsal: deploys everything to a local Hardhat node with mock BTC/ETH feeds,
// writes a site folder, and runs the keeper once (2-hour markets, trading locks after 30 minutes).
//   terminal 1: npx hardhat node
//   terminal 2: npm run local   -> then serve the folder it prints (python3 -m http.server)
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { ethers } = require("ethers");

const RPC = "http://127.0.0.1:8545";
// Hardhat's public default dev accounts (local only, never use elsewhere)
const OPERATOR = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const LOCAL_ENV = { DURATION: "7200", LOCK_AFTER: "1800", REFRESH_BEFORE_LOCK: "600", BRAIN_DURATION: "7200", BRAIN_LOCK_AFTER: "1800", BRAIN_REFRESH_BEFORE_LOCK: "600" };
const SITE = process.env.SITE_DIR || path.join(__dirname, "..", ".local-site");

const art = (p) => JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "contracts", p), "utf8"));

async function deploy(wallet, p) {
  const a = art(p);
  const c = await new ethers.ContractFactory(a.abi, a.bytecode, wallet).deploy(...[].slice.call(arguments, 2));
  await c.waitForDeployment();
  return c;
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet = new ethers.NonceManager(new ethers.Wallet(OPERATOR, provider));
  const token = await deploy(wallet, "TestUSD.sol/TestUSD.json");
  const hub = await deploy(wallet, "PredictionHub.sol/PredictionHub.json", await token.getAddress(), await wallet.getAddress());
  const feeds = {};
  const now = Number((await provider.getBlock("latest")).timestamp);
  for (const [sym, price] of [["BTC", 59866], ["ETH", 1652]]) {
    const f = await deploy(wallet, "mocks/MockFeed.sol/MockFeed.json");
    for (const [ago, mult] of [[90000, 0.985], [43200, 0.995], [600, 1]]) {
      await (await f["push(int256,uint256)"](BigInt(Math.round(price * mult * 1e8)), now - ago)).wait();
    }
    feeds[sym] = await f.getAddress();
  }
  fs.rmSync(SITE, { recursive: true, force: true });
  fs.cpSync(path.join(__dirname, "..", "docs"), SITE, { recursive: true });
  fs.writeFileSync(path.join(SITE, "ai-log.json"), "{}\n");
  fs.writeFileSync(path.join(SITE, "config.json"), JSON.stringify({
    network: "localhost", chainId: 31337, chainName: "Hardhat Local", rpc: RPC, explorer: "",
    hub: await hub.getAddress(), token: await token.getAddress(), operator: await wallet.getAddress(),
    deployedAt: new Date().toISOString(), assets: Object.entries(feeds).map(([symbol, feed]) => ({ symbol, feed })),
  }, null, 2));
  execFileSync("node", [path.join(__dirname, "..", "keeper", "run.js")], {
    stdio: "inherit",
    env: { ...process.env, ...LOCAL_ENV, OPERATOR_KEY: OPERATOR, RPC_URL: RPC, DOCS_DIR: SITE },
  });
  console.log(`\nLocal site ready in ${SITE}\nServe it:  cd ${SITE} && python3 -m http.server 8080`);
  console.log(JSON.stringify({ feeds, hub: await hub.getAddress(), token: await token.getAddress() }));
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
