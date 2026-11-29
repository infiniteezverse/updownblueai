require("@nomicfoundation/hardhat-toolbox");

// Base Sepolia is used only by the GitHub "Deploy" workflow, which reads OPERATOR_KEY from a repo secret.
const { OPERATOR_KEY, RPC_URL } = process.env;

module.exports = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun" },
  },
  networks: {
    baseSepolia: {
      url: RPC_URL || "https://sepolia.base.org",
      chainId: 84532,
      accounts: OPERATOR_KEY ? [OPERATOR_KEY] : [],
    },
  },
};
