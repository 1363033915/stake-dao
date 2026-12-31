/**
 * 演示数据脚本：构造一个“待投票”的真实提案，让前端一打开就有内容。
 *
 * 用法：npx hardhat run scripts/seed-demo.js --network localhost
 */
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const E18 = 10n ** 18n;

async function main() {
  const deployment = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "frontend", "deployments.json"), "utf8"),
  );
  const signers = await ethers.getSigners();

  const token = await ethers.getContractAt("GovToken", deployment.contracts.GovToken.address);
  const governor = await ethers.getContractAt(
    "ProjectGovernor",
    deployment.contracts.ProjectGovernor.address,
  );
  const staking = await ethers.getContractAt(
    "StakingRewards",
    deployment.contracts.StakingRewards.address,
  );

  // 1. 两个演示账户先质押，让奖池有真实份额
  for (const [index, amount] of [
    [1, 100_000n],
    [2, 50_000n],
  ]) {
    const signer = signers[index];
    await (await token.connect(signer).approve(await staking.getAddress(), amount * E18)).wait();
    await (await staking.connect(signer).stake(amount * E18)).wait();
    console.log(`账户 #${index} 质押 ${amount} SDT`);
  }

  // 2. 发起“接管质押合约所有权”的提案
  const description = "接管质押合约所有权：把 StakingRewards 的控制权交给治理时间锁";
  const calldata = staking.interface.encodeFunctionData("acceptOwnership");
  const targets = [await staking.getAddress()];
  const values = [0n];
  const calldatas = [calldata];

  await (
    await governor
      .connect(signers[0])
      .propose(targets, values, calldatas, description)
  ).wait();
  const proposalId = await governor.hashProposal(targets, values, calldatas, ethers.id(description));
  console.log("提案已创建:", proposalId);

  // 3. 快进过投票延迟，让提案进入可投票状态
  const votingDelay = Number(await governor.votingDelay());
  await network.provider.send("evm_increaseTime", [votingDelay + 5]);
  await network.provider.send("evm_mine", []);

  // 4. 前三个账户先投出赞成票
  for (const index of [0, 1, 2]) {
    await (await governor.connect(signers[index]).castVote(proposalId, 1)).wait();
    console.log(`账户 #${index} 已投票赞成`);
  }

  const state = await governor.state(proposalId);
  console.log("提案当前状态码:", state.toString(), "（1 = 投票进行中）");

  // 5. DEX 演示：几笔兑换 + 一次加池，让兑换页一打开就有池子与历史
  if (deployment.contracts.DexRouter && deployment.contracts.DexPair) {
    const usd = await ethers.getContractAt("DemoUSD", deployment.contracts.DemoUSD.address);
    const router = await ethers.getContractAt("DexRouter", deployment.contracts.DexRouter.address);
    const pair = await ethers.getContractAt("DexPair", deployment.contracts.DexPair.address);
    const sdt = await token.getAddress();
    const dusd = await usd.getAddress();
    const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp) + 3600n;

    const trades = [
      [1, sdt, dusd, 20_000n],
      [2, sdt, dusd, 8_000n],
      [3, dusd, sdt, 5_000n],
    ];
    for (const [index, tokenIn, tokenOut, amount] of trades) {
      const signer = signers[index];
      const tokenInContract = new ethers.Contract(tokenIn, token.interface, signer);
      await (await tokenInContract.approve(await router.getAddress(), amount * E18)).wait();
      await (
        await router
          .connect(signer)
          .swapExactTokensForTokens(amount * E18, 0, [tokenIn, tokenOut], signer.address, deadline)
      ).wait();
      console.log(`账户 #${index} 兑换 ${amount} ${tokenIn === sdt ? "SDT → dUSD" : "dUSD → SDT"}`);
    }

    // 账户 #4 添加一组小额流动性，让 LP 数据不是空的
    const lpProvider = signers[4];
    const approveAmount = 10_000n * E18;
    await (await token.connect(lpProvider).approve(await router.getAddress(), approveAmount)).wait();
    await (await usd.connect(lpProvider).approve(await router.getAddress(), approveAmount)).wait();
    await (
      await router
        .connect(lpProvider)
        .addLiquidity(sdt, dusd, approveAmount, approveAmount, 0, 0, lpProvider.address, deadline)
    ).wait();
    console.log("账户 #4 添加了 10,000 SDT / 10,000 dUSD 流动性");

    const [r0, r1] = await pair.getReserves();
    console.log("当前储备:", ethers.formatUnits(r0, 18), "/", ethers.formatUnits(r1, 18));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
