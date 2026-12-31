/**
 * 生成演示用成交历史，让 DEX 的 K 线图有可看的数据。
 *
 * 在本地链上推进时间并做若干笔大小不一的兑换，
 * 使前端按不同时间周期（1m / 5m / 15m / 1h）都能看到多根蜡烛。
 *
 * 用法：npx hardhat run scripts/seed-history.js --network localhost
 */
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const E18 = 10n ** 18n;

/** 简单线性同余随机数，固定种子让每次生成的走势一致 */
function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

async function main() {
  const deployment = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "frontend", "deployments.json"), "utf8"),
  );
  if (!deployment.contracts.DexRouter || !deployment.contracts.DexPair) {
    throw new Error("请先运行 npm run deploy:local");
  }

  const signers = await ethers.getSigners();
  const token = await ethers.getContractAt("GovToken", deployment.contracts.GovToken.address);
  const usd = await ethers.getContractAt("DemoUSD", deployment.contracts.DemoUSD.address);
  const router = await ethers.getContractAt("DexRouter", deployment.contracts.DexRouter.address);
  const pair = await ethers.getContractAt("DexPair", deployment.contracts.DexPair.address);
  const sdt = await token.getAddress();
  const dusd = await usd.getAddress();
  const routerAddress = await router.getAddress();

  const traders = signers.slice(0, 4);
  for (const trader of traders) {
    await (await token.connect(trader).approve(routerAddress, ethers.MaxUint256)).wait();
    await (await usd.connect(trader).approve(routerAddress, ethers.MaxUint256)).wait();
  }

  const rand = makeRandom(20261231);
  const rounds = 48;
  let executed = 0;

  for (let i = 0; i < rounds; i++) {
    // 时间推进 40~160 秒，覆盖多个 1m / 5m 时间桶
    const dt = 40 + Math.floor(rand() * 120);
    await network.provider.send("evm_increaseTime", [dt]);
    await network.provider.send("evm_mine", []);

    // 用正弦波叠加噪声制造几段上涨、下跌与震荡行情
    const wave = Math.sin(i / 4.2) * 0.5 + Math.sin(i / 1.7) * 0.25 + (rand() - 0.5) * 0.7;
    const buySdt = wave >= 0; // 用 dUSD 买 SDT 会推高价格；卖 SDT 会压低价格
    // 成交量 500 ~ 6500，偶尔放量
    const size = Math.floor(500 + rand() * 6000 + (rand() > 0.85 ? rand() * 10000 : 0));
    let amountIn = BigInt(size) * E18;

    let trader = traders[Math.floor(rand() * traders.length)];
    const tokenIn = buySdt ? usd : token;
    const tokenOut = buySdt ? token : usd;
    let balance = await tokenIn.balanceOf(trader.address);

    // 余额不够就缩小用量，仍不够就换回主账户
    if (balance < amountIn) amountIn = balance / 2n;
    if (amountIn < 100n * E18) {
      trader = signers[0];
      const mainBalance = await tokenIn.balanceOf(trader.address);
      amountIn = mainBalance / 10n;
    }

    const block = await ethers.provider.getBlock("latest");
    const deadline = BigInt(block.timestamp) + 3600n;
    await (
      await router
        .connect(trader)
        .swapExactTokensForTokens(amountIn, 0, [tokenIn, tokenOut], trader.address, deadline)
    ).wait();
    executed += 1;
    if (executed % 8 === 0) {
      console.log(`  已完成 ${executed}/${rounds} 笔历史成交`);
    }
  }

  const [r0, r1, token0] = await Promise.all([pair.reserve0(), pair.reserve1(), pair.token0()]);
  const sdtFirst = token0.toLowerCase() === sdt.toLowerCase();
  const sdtReserve = sdtFirst ? r0 : r1;
  const usdReserve = sdtFirst ? r1 : r0;
  const price = Number(ethers.formatUnits(usdReserve, 18)) / Number(ethers.formatUnits(sdtReserve, 18));
  console.log(`已生成 ${executed} 笔历史成交`);
  console.log(`当前池子储备: ${ethers.formatUnits(sdtReserve, 18)} SDT / ${ethers.formatUnits(usdReserve, 18)} dUSD`);
  console.log(`当前价格: 1 SDT = ${price.toFixed(4)} dUSD`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
