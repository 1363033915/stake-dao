/**
 * 一键部署脚本
 *
 * 部署顺序有依赖关系，不能随意调换：
 *   1. GovToken        —— 治理代币，需要 admin 地址
 *   2. Timelock        —— 时间锁，先由部署者当临时管理员
 *   3. Governor        —— 依赖代币与时间锁的地址
 *   4. 角色接线        —— 把时间锁的提案/执行权交给 Governor，并放弃管理员
 *   5. StakingRewards  —— 依赖代币地址，先由部署者持有，最后移交给时间锁
 *
 * 用法：npx hardhat run scripts/deploy.js --network localhost
 */
const fs = require("fs");
const path = require("path");
const { ethers, network, artifacts } = require("hardhat");

const MIN_DELAY = 600n; // 时间锁排队时间：10 分钟（演示值）
const REWARDS_BUDGET = 5_000_000n * 10n ** 18n; // 注入质押合约的奖励总量
const E18 = 10n ** 18n;

async function main() {
  const signers = await ethers.getSigners();
  const deployer = signers[0];
  console.log("部署账户:", deployer.address);

  // 1. 治理代币
  const GovToken = await ethers.getContractFactory("GovToken");
  const token = await GovToken.deploy(deployer.address);
  await token.waitForDeployment();
  console.log("GovToken        :", await token.getAddress());

  // 2. 时间锁
  const Timelock = await ethers.getContractFactory("TimelockController");
  const timelock = await Timelock.deploy(MIN_DELAY, [], [], deployer.address);
  await timelock.waitForDeployment();
  console.log("Timelock        :", await timelock.getAddress());

  // 3. 治理合约
  const Governor = await ethers.getContractFactory("ProjectGovernor");
  const governor = await Governor.deploy(await token.getAddress(), await timelock.getAddress());
  await governor.waitForDeployment();
  console.log("ProjectGovernor :", await governor.getAddress());

  // 4. 角色接线
  const governorAddress = await governor.getAddress();
  await (await timelock.grantRole(await timelock.PROPOSER_ROLE(), governorAddress)).wait();
  await (await timelock.grantRole(await timelock.EXECUTOR_ROLE(), governorAddress)).wait();
  await (await timelock.grantRole(await timelock.CANCELLER_ROLE(), governorAddress)).wait();
  await (await token.grantRole(await token.MINTER_ROLE(), await timelock.getAddress())).wait();

  // 5. 质押合约
  const Staking = await ethers.getContractFactory("StakingRewards");
  const staking = await Staking.deploy(
    deployer.address,
    await token.getAddress(),
    await token.getAddress(),
  );
  await staking.waitForDeployment();
  console.log("StakingRewards  :", await staking.getAddress());

  // ------------------------------------------------------------------
  // 初始化数据：分配代币、委托投票权、注入奖励
  // ------------------------------------------------------------------
  const demoAccounts = signers.slice(0, 5);
  const allocations = [20_000_000n, 500_000n, 500_000n, 500_000n, 500_000n];

  for (let i = 0; i < demoAccounts.length; i++) {
    const amount = allocations[i] * E18;
    await (await token.mint(demoAccounts[i].address, amount)).wait();
    // 自我委托后才拥有投票权
    await (await token.connect(demoAccounts[i]).delegate(demoAccounts[i].address)).wait();
    console.log(`  分配 ${amount / E18} SDT -> ${demoAccounts[i].address}`);
  }

  // 奖励预算：部署者授权后注入 7 天周期
  await (await token.approve(await staking.getAddress(), REWARDS_BUDGET)).wait();
  await (await staking.notifyRewardAmount(REWARDS_BUDGET)).wait();
  console.log(`  注入奖励 ${REWARDS_BUDGET / E18} SDT，周期 7 天`);

  // 6. DEX：演示稳定币 + 工厂 + 路由 + SDT/dUSD 初始池
  const usd = await (await ethers.getContractFactory("DemoUSD")).deploy();
  await usd.waitForDeployment();
  console.log("DemoUSD         :", await usd.getAddress());

  const factory = await (await ethers.getContractFactory("DexFactory")).deploy();
  await factory.waitForDeployment();
  console.log("DexFactory      :", await factory.getAddress());

  const router = await (await ethers.getContractFactory("DexRouter")).deploy(await factory.getAddress());
  await router.waitForDeployment();
  console.log("DexRouter       :", await router.getAddress());

  await (await factory.createPair(await token.getAddress(), await usd.getAddress())).wait();
  const pairAddress = await factory.getPair(await token.getAddress(), await usd.getAddress());
  const pair = await ethers.getContractAt("DexPair", pairAddress);
  console.log("DexPair         :", pairAddress);

  // 初始流动性：100 万 SDT 对 100 万 dUSD，初始价格 1 SDT = 1 dUSD
  const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp) + 3600n;
  await (await token.approve(await router.getAddress(), 1_000_000n * E18)).wait();
  await (await usd.approve(await router.getAddress(), 1_000_000n * E18)).wait();
  await (
    await router.addLiquidity(
      await token.getAddress(),
      await usd.getAddress(),
      1_000_000n * E18,
      1_000_000n * E18,
      0,
      0,
      deployer.address,
      deadline,
    )
  ).wait();
  console.log("  已注入初始流动性：1,000,000 SDT / 1,000,000 dUSD");

  // 给演示账户发一些 dUSD，方便直接体验兑换
  for (const account of demoAccounts.slice(1)) {
    await (await usd.transfer(account.address, 100_000n * E18)).wait();
  }

  // 7. 交付治理：放弃管理员权限，质押合约所有权进入两步移交
  await (await timelock.renounceRole(await timelock.DEFAULT_ADMIN_ROLE(), deployer.address)).wait();
  await (await staking.transferOwnership(await timelock.getAddress())).wait();
  console.log("  时间锁管理员已放弃；质押合约所有权待治理接管");

  // ------------------------------------------------------------------
  // 导出前端需要的地址与 ABI
  // ------------------------------------------------------------------
  const load = async (name) => {
    const artifact = await artifacts.readArtifact(name);
    return artifact.abi;
  };

  const deployment = {
    network: network.name,
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    deployedAt: new Date().toISOString(),
    contracts: {
      GovToken: { address: await token.getAddress(), abi: await load("GovToken") },
      TimelockController: { address: await timelock.getAddress(), abi: await load("TimelockController") },
      ProjectGovernor: { address: await governor.getAddress(), abi: await load("ProjectGovernor") },
      StakingRewards: { address: await staking.getAddress(), abi: await load("StakingRewards") },
      DemoUSD: { address: await usd.getAddress(), abi: await load("DemoUSD") },
      DexFactory: { address: await factory.getAddress(), abi: await load("DexFactory") },
      DexRouter: { address: await router.getAddress(), abi: await load("DexRouter") },
      DexPair: { address: pairAddress, abi: await load("DexPair") },
    },
    params: {
      minDelay: MIN_DELAY.toString(),
      votingDelay: (await governor.votingDelay()).toString(),
      votingPeriod: (await governor.votingPeriod()).toString(),
      quorumPercent: (await governor.quorumNumerator()).toString(),
      rewardsDuration: (await staking.rewardsDuration()).toString(),
      dexFeeNumerator: "997",
      dexFeeDenominator: "1000",
    },
  };

  const outDir = path.join(__dirname, "..", "frontend");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "deployments.json"), JSON.stringify(deployment, null, 2));
  console.log("\n已写入 frontend/deployments.json");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
