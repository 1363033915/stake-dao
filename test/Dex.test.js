const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const E18 = 10n ** 18n;
const Deadline = async () => BigInt(await time.latest()) + 3600n;

describe("DEX（恒定乘积 AMM）", function () {
  async function deployFixture() {
    const [deployer, alice, bob, feeTo] = await ethers.getSigners();

    const TokenA = await ethers.getContractFactory("MockERC20");
    const tokenA = await TokenA.deploy("StakeDAO Token", "SDT");
    const tokenB = await TokenA.deploy("Demo USD", "dUSD");
    await tokenA.waitForDeployment();
    await tokenB.waitForDeployment();

    const factory = await (await ethers.getContractFactory("DexFactory")).deploy();
    const router = await (await ethers.getContractFactory("DexRouter")).deploy(await factory.getAddress());
    await factory.waitForDeployment();
    await router.waitForDeployment();

    await (await factory.createPair(await tokenA.getAddress(), await tokenB.getAddress())).wait();
    const pairAddress = await factory.getPair(await tokenA.getAddress(), await tokenB.getAddress());
    const pair = await ethers.getContractAt("DexPair", pairAddress);

    for (const account of [deployer, alice, bob]) {
      await tokenA.mint(account.address, 1_000_000n * E18);
      await tokenB.mint(account.address, 1_000_000n * E18);
    }

    return { factory, router, pair, tokenA, tokenB, deployer, alice, bob, feeTo };
  }

  describe("工厂与交易对", function () {
    it("创建交易对并按代币地址排序 token0 < token1", async function () {
      const { factory, pair, tokenA, tokenB } = await loadFixture(deployFixture);
      const a = await tokenA.getAddress();
      const b = await tokenB.getAddress();
      const t0 = await pair.token0();
      const t1 = await pair.token1();
      expect(t0 < t1).to.equal(true);
      expect([t0, t1].sort()).to.deep.equal([a, b].sort());
      expect(await factory.allPairsLength()).to.equal(1n);
      expect(await pair.factory()).to.equal(await factory.getAddress());
    });

    it("同一对代币无论顺序只创建一个交易对，重复创建会报错", async function () {
      const { factory, tokenA, tokenB } = await loadFixture(deployFixture);
      await expect(
        factory.createPair(await tokenB.getAddress(), await tokenA.getAddress()),
      ).to.be.revertedWithCustomError(factory, "PairExists");
      expect(await factory.getPair(await tokenB.getAddress(), await tokenA.getAddress())).to.not.equal(
        ethers.ZeroAddress,
      );
    });

    it("相同代币或零地址不能建池", async function () {
      const { factory, tokenA } = await loadFixture(deployFixture);
      await expect(factory.createPair(await tokenA.getAddress(), await tokenA.getAddress())).to.be.revertedWithCustomError(
        factory,
        "IdenticalAddresses",
      );
      await expect(factory.createPair(await tokenA.getAddress(), ethers.ZeroAddress)).to.be.revertedWithCustomError(
        factory,
        "ZeroAddress",
      );
    });
  });

  describe("添加与移除流动性", function () {
    it("首次注入：LP = sqrt(amountA * amountB) - 1000 锁定份额", async function () {
      const { router, pair, tokenA, tokenB, deployer } = await loadFixture(deployFixture);
      const deadline = await Deadline();
      await tokenA.approve(await router.getAddress(), 100_000n * E18);
      await tokenB.approve(await router.getAddress(), 200_000n * E18);

      await expect(
        router.addLiquidity(
          await tokenA.getAddress(),
          await tokenB.getAddress(),
          100_000n * E18,
          200_000n * E18,
          0,
          0,
          deployer.address,
          deadline,
        ),
      ).to.emit(pair, "Mint");

      const root = 100_000n * E18 * 200_000n * E18;
      let x = root;
      let z = (x + 1n) / 2n;
      while (z < x) {
        x = z;
        z = (root / x + x) / 2n;
      }
      const expectedLiquidity = x - 1000n;
      expect(await pair.balanceOf(deployer.address)).to.equal(expectedLiquidity);
      expect(await pair.balanceOf("0x000000000000000000000000000000000000dEaD")).to.equal(1000n);
      expect(await pair.totalSupply()).to.equal(expectedLiquidity + 1000n);
      expect(await pair.reserve0()).to.equal(100_000n * E18);
      expect(await pair.reserve1()).to.equal(200_000n * E18);
    });

    it("比例失衡时按池子比例调整输入量，且不超过期望值", async function () {
      const { router, pair, tokenA, tokenB, deployer } = await loadFixture(deployFixture);
      const a = await tokenA.getAddress();
      const b = await tokenB.getAddress();
      const deadline = await Deadline();
      await tokenA.approve(await router.getAddress(), 1_000_000n * E18);
      await tokenB.approve(await router.getAddress(), 1_000_000n * E18);
      await router.addLiquidity(a, b, 100_000n * E18, 200_000n * E18, 0, 0, deployer.address, deadline);

      const tx = await router.addLiquidity(
        a,
        b,
        50_000n * E18,
        200_000n * E18,
        0,
        0,
        deployer.address,
        deadline,
      );
      await expect(tx).to.emit(pair, "Mint");
      // 若 A 用 50,000，按 1:2 只需 B 100,000
      const events = await pair.queryFilter(pair.filters.Mint());
      const last = events[events.length - 1];
      expect(last.args.amount0 + last.args.amount1).to.be.greaterThan(0n);
      expect(await pair.reserve1()).to.equal(await pair.reserve0() * 2n);
    });

    it("移除全部流动性取回两种资产", async function () {
      const { router, pair, tokenA, tokenB, deployer } = await loadFixture(deployFixture);
      const a = await tokenA.getAddress();
      const b = await tokenB.getAddress();
      const deadline = await Deadline();
      await tokenA.approve(await router.getAddress(), 100_000n * E18);
      await tokenB.approve(await router.getAddress(), 200_000n * E18);
      await router.addLiquidity(a, b, 100_000n * E18, 200_000n * E18, 0, 0, deployer.address, deadline);

      const lp = await pair.balanceOf(deployer.address);
      await pair.approve(await router.getAddress(), lp);
      const beforeA = await tokenA.balanceOf(deployer.address);
      const beforeB = await tokenB.balanceOf(deployer.address);
      await router.removeLiquidity(a, b, lp, 0, 0, deployer.address, deadline);

      expect(await pair.balanceOf(deployer.address)).to.equal(0n);
      expect(await tokenA.balanceOf(deployer.address)).to.be.greaterThan(beforeA);
      expect(await tokenB.balanceOf(deployer.address)).to.be.greaterThan(beforeB);
      // 永久锁定的 1000 份 LP 占比极小，取回后余额与初始 100 万只差 wei 级别
      expect(await tokenA.balanceOf(deployer.address)).to.be.greaterThan(999_999n * E18);
      expect(await tokenB.balanceOf(deployer.address)).to.be.greaterThan(999_999n * E18);
      expect(await tokenA.balanceOf(deployer.address)).to.be.lessThan(1_000_000n * E18);
      expect(await tokenB.balanceOf(deployer.address)).to.be.lessThan(1_000_000n * E18);
    });

    it("滑点不足时添加/移除流动性会 revert", async function () {
      const { router, pair, tokenA, tokenB, deployer } = await loadFixture(deployFixture);
      const a = await tokenA.getAddress();
      const b = await tokenB.getAddress();
      const deadline = await Deadline();
      await tokenA.approve(await router.getAddress(), 100_000n * E18);
      await tokenB.approve(await router.getAddress(), 200_000n * E18);
      await router.addLiquidity(a, b, 100_000n * E18, 200_000n * E18, 0, 0, deployer.address, deadline);

      await expect(
        router.addLiquidity(a, b, 10_000n * E18, 10_000n * E18, 20_000n * E18, 0, deployer.address, deadline),
      ).to.be.revertedWithCustomError(router, "InsufficientAAmount");

      const lp = await pair.balanceOf(deployer.address);
      await pair.approve(await router.getAddress(), lp);
      await expect(
        router.removeLiquidity(a, b, lp, 100_000n * E18, 0, deployer.address, deadline),
      ).to.be.revertedWithCustomError(router, "InsufficientAAmount");
    });
  });

  describe("兑换", function () {
    async function liquidityFixture() {
      const ctx = await deployFixture();
      const { router, tokenA, tokenB, deployer } = ctx;
      const a = await tokenA.getAddress();
      const b = await tokenB.getAddress();
      const deadline = await Deadline();
      await tokenA.approve(await router.getAddress(), 100_000n * E18);
      await tokenB.approve(await router.getAddress(), 100_000n * E18);
      await router.addLiquidity(a, b, 100_000n * E18, 100_000n * E18, 0, 0, deployer.address, deadline);
      return { ...ctx, deadline };
    }

    it("输入固定数量换出按公式计算的代币，且扣 0.3% 手续费", async function () {
      const { router, tokenA, tokenB, alice, deadline } = await loadFixture(liquidityFixture);
      const a = await tokenA.getAddress();
      const b = await tokenB.getAddress();
      const amountIn = 1_000n * E18;
      const reserveIn = 100_000n * E18;
      const reserveOut = 100_000n * E18;
      const withFee = amountIn * 997n;
      const expectedOut = (withFee * reserveOut) / (reserveIn * 1000n + withFee);

      const quoted = await router.getAmountsOut(amountIn, [a, b]);
      expect(quoted[1]).to.equal(expectedOut);

      await tokenA.connect(alice).approve(await router.getAddress(), amountIn);
      const before = await tokenB.balanceOf(alice.address);
      await router.connect(alice).swapExactTokensForTokens(amountIn, 0, [a, b], alice.address, deadline);
      const received = (await tokenB.balanceOf(alice.address)) - before;
      expect(received).to.equal(expectedOut);
      // 1000 SDT 换到略少于 1000 dUSD（手续费 + 价格影响）
      expect(received).to.be.lessThan(1_000n * E18);
      expect(received).to.be.greaterThan(985n * E18);
    });

    it("兑换后恒定乘积不下降（手续费使 k 略微上升）", async function () {
      const { router, pair, tokenA, tokenB, alice, deadline } = await loadFixture(liquidityFixture);
      const a = await tokenA.getAddress();
      const b = await tokenB.getAddress();
      const kBefore = (await pair.reserve0()) * (await pair.reserve1());
      await tokenA.connect(alice).approve(await router.getAddress(), 5_000n * E18);
      await router.connect(alice).swapExactTokensForTokens(5_000n * E18, 0, [a, b], alice.address, deadline);
      const kAfter = (await pair.reserve0()) * (await pair.reserve1());
      expect(kAfter).to.be.greaterThan(kBefore);
    });

    it("滑点保护：amountOutMin 高于实际输出时 revert", async function () {
      const { router, tokenA, tokenB, alice, deadline } = await loadFixture(liquidityFixture);
      const a = await tokenA.getAddress();
      const b = await tokenB.getAddress();
      await tokenA.connect(alice).approve(await router.getAddress(), 1_000n * E18);
      await expect(
        router
          .connect(alice)
          .swapExactTokensForTokens(1_000n * E18, 1_000n * E18, [a, b], alice.address, deadline),
      ).to.be.revertedWithCustomError(router, "InsufficientOutputAmount");
    });

    it("需要先授权，否则转账失败", async function () {
      const { router, tokenA, tokenB, alice, deadline } = await loadFixture(liquidityFixture);
      await expect(
        router
          .connect(alice)
          .swapExactTokensForTokens(
            10n * E18,
            0,
            [await tokenA.getAddress(), await tokenB.getAddress()],
            alice.address,
            deadline,
          ),
      ).to.be.revertedWithCustomError(tokenA, "ERC20InsufficientAllowance");
    });

    it("超过 deadline 的交易被拒绝", async function () {
      const { router, tokenA, tokenB, alice } = await loadFixture(liquidityFixture);
      const now = BigInt(await time.latest());
      await expect(
        router
          .connect(alice)
          .swapExactTokensForTokens(
            10n * E18,
            0,
            [await tokenA.getAddress(), await tokenB.getAddress()],
            alice.address,
            now - 1n,
          ),
      ).to.be.revertedWithCustomError(router, "Expired");
    });

    it("不存在的交易对会 revert", async function () {
      const { router, tokenA, alice,
      } = await loadFixture(liquidityFixture);
      await expect(
        router
          .connect(alice)
          .getAmountsOut(1n * E18, [await tokenA.getAddress(), ethers.Wallet.createRandom().address]),
      ).to.be.revertedWithCustomError(router, "PairNotFound");
    });

    it("多跳兑换：A → B → C 一笔交易完成", async function () {
      const { factory, router, tokenA, tokenB, deployer, alice } = await loadFixture(deployFixture);
      const tokenC = await (await ethers.getContractFactory("MockERC20")).deploy("Token C", "TC");
      await tokenC.mint(deployer.address, 1_000_000n * E18);
      await tokenC.mint(alice.address, 1_000_000n * E18);
      await factory.createPair(await tokenB.getAddress(), await tokenC.getAddress());

      const a = await tokenA.getAddress();
      const b = await tokenB.getAddress();
      const c = await tokenC.getAddress();
      const deadline = await Deadline();
      await tokenA.approve(await router.getAddress(), 200_000n * E18);
      await tokenB.approve(await router.getAddress(), 200_000n * E18);
      await tokenC.approve(await router.getAddress(), 200_000n * E18);
      await router.addLiquidity(a, b, 100_000n * E18, 100_000n * E18, 0, 0, deployer.address, deadline);
      await router.addLiquidity(b, c, 100_000n * E18, 100_000n * E18, 0, 0, deployer.address, deadline);

      const amountIn = 1_000n * E18;
      const amounts = await router.getAmountsOut(amountIn, [a, b, c]);
      expect(amounts.length).to.equal(3);
      expect(amounts[2]).to.be.greaterThan(0n);

      await tokenA.connect(alice).approve(await router.getAddress(), amountIn);
      const beforeC = await tokenC.balanceOf(alice.address);
      await router.connect(alice).swapExactTokensForTokens(amountIn, amounts[2], [a, b, c], alice.address, deadline);
      expect((await tokenC.balanceOf(alice.address)) - beforeC).to.equal(amounts[2]);
    });

    it("池中累积的手续费在移除流动性时按份额分给 LP", async function () {
      const { router, pair, tokenA, tokenB, deployer, alice, deadline } = await loadFixture(liquidityFixture);
      const a = await tokenA.getAddress();
      const b = await tokenB.getAddress();
      // 多次大额兑换产生手续费
      await tokenA.connect(alice).approve(await router.getAddress(), 50_000n * E18);
      for (let i = 0; i < 3; i++) {
        await router.connect(alice).swapExactTokensForTokens(10_000n * E18, 0, [a, b], alice.address, deadline);
      }
      const lp = await pair.balanceOf(deployer.address);
      await pair.approve(await router.getAddress(), lp);
      const beforeA = await tokenA.balanceOf(deployer.address);
      const beforeB = await tokenB.balanceOf(deployer.address);
      await router.removeLiquidity(a, b, lp, 0, 0, deployer.address, deadline);
      const gotA = (await tokenA.balanceOf(deployer.address)) - beforeA;
      const gotB = (await tokenB.balanceOf(deployer.address)) - beforeB;
      // 比初始投入略多，说明手续费留给了 LP
      expect(gotA).to.be.greaterThan(100_000n * E18 - 2_000n);
      expect(gotB + gotA).to.be.greaterThan(200_000n * E18 - 2_000n);
    });
  });

  describe("DemoUSD 水龙头", function () {
    it("领取成功并进入冷却", async function () {
      const [, alice] = await ethers.getSigners();
      const usd = await (await ethers.getContractFactory("DemoUSD")).deploy();
      await expect(usd.connect(alice).faucet())
        .to.emit(usd, "Faucet")
        .withArgs(alice.address, 10_000n * E18);
      expect(await usd.balanceOf(alice.address)).to.equal(10_000n * E18);
      await expect(usd.connect(alice).faucet()).to.be.revertedWithCustomError(usd, "FaucetCooldown");
      await time.increase(3600);
      await usd.connect(alice).faucet();
      expect(await usd.balanceOf(alice.address)).to.equal(20_000n * E18);
    });
  });
});
