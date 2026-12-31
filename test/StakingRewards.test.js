const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const E18 = 10n ** 18n;
const DAY = 86400n;
const WEEK = 604800n;

function expectClose(actual, expected, tolerance = 10n ** 15n) {
  const diff = actual > expected ? actual - expected : expected - actual;
  expect(diff, `实际 ${actual} 与预期 ${expected} 相差过大`).to.be.lessThanOrEqual(tolerance);
}

describe("StakingRewards", function () {
  async function deployFixture() {
    const [owner, alice, bob, treasury] = await ethers.getSigners();

    const stakeToken = await (await ethers.getContractFactory("MockERC20")).deploy("Stake Token", "STK");
    const rewardToken = await (await ethers.getContractFactory("MockERC20")).deploy("Reward Token", "RWD");
    await stakeToken.waitForDeployment();
    await rewardToken.waitForDeployment();

    const Staking = await ethers.getContractFactory("StakingRewards");
    const staking = await Staking.deploy(owner.address, await stakeToken.getAddress(), await rewardToken.getAddress());
    await staking.waitForDeployment();

    await stakeToken.mint(alice.address, 10_000n * E18);
    await stakeToken.mint(bob.address, 10_000n * E18);
    await rewardToken.mint(owner.address, 100_000n * E18);

    // 注入 7000 奖励，持续 7 天
    await rewardToken.approve(await staking.getAddress(), 7000n * E18);
    await staking.notifyRewardAmount(7000n * E18);

    return { staking, stakeToken, rewardToken, owner, alice, bob, treasury };
  }

  describe("部署与初始化", function () {
    it("保存了质押与奖励代币地址", async function () {
      const { staking, stakeToken, rewardToken } = await loadFixture(deployFixture);
      expect(await staking.stakeToken()).to.equal(await stakeToken.getAddress());
      expect(await staking.rewardToken()).to.equal(await rewardToken.getAddress());
      expect(await staking.rewardsDuration()).to.equal(WEEK);
    });

    it("初始状态下总量与余额都是 0", async function () {
      const { staking, alice } = await loadFixture(deployFixture);
      expect(await staking.totalSupply()).to.equal(0n);
      expect(await staking.balanceOf(alice.address)).to.equal(0n);
      expect(await staking.earned(alice.address)).to.equal(0n);
    });
  });

  describe("注入奖励", function () {
    it("按 时长/周期 计算每秒速率，并拉取奖励代币", async function () {
      const { staking, rewardToken, owner } = await loadFixture(deployFixture);
      expect(await staking.rewardRate()).to.equal((7000n * E18) / WEEK);
      expect(await rewardToken.balanceOf(await staking.getAddress())).to.equal(7000n * E18);
      const periodFinish = await staking.periodFinish();
      expect(periodFinish).to.be.greaterThan(BigInt(await time.latest()));
      expect(await staking.owner()).to.equal(owner.address);
    });

    it("非所有者不能注入奖励", async function () {
      const { staking, rewardToken, alice } = await loadFixture(deployFixture);
      await rewardToken.connect(alice).mint(alice.address, 100n * E18);
      await rewardToken.connect(alice).approve(await staking.getAddress(), 100n * E18);
      await expect(staking.connect(alice).notifyRewardAmount(100n * E18))
        .to.be.revertedWithCustomError(staking, "OwnableUnauthorizedAccount")
        .withArgs(alice.address);
    });

    it("上一轮未发完的预算会并入新一轮", async function () {
      const { staking, rewardToken, owner } = await loadFixture(deployFixture);
      await time.increase(DAY);
      const leftover = await staking.remainingRewards();
      await rewardToken.approve(await staking.getAddress(), 1_000n * E18);
      await staking.notifyRewardAmount(1_000n * E18);
      // notify 本身会多出一个区块（+1 秒），因此用容差比较
      const expectedRate = (1_000n * E18 + leftover) / WEEK;
      expectClose(await staking.rewardRate(), expectedRate, 10n ** 12n);
    });
  });

  describe("质押与赎回", function () {
    it("质押会转移代币并更新账本", async function () {
      const { staking, stakeToken, alice } = await loadFixture(deployFixture);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 1_000n * E18);
      await expect(staking.connect(alice).stake(1_000n * E18))
        .to.emit(staking, "Staked")
        .withArgs(alice.address, 1_000n * E18);

      expect(await staking.balanceOf(alice.address)).to.equal(1_000n * E18);
      expect(await staking.totalSupply()).to.equal(1_000n * E18);
      expect(await stakeToken.balanceOf(await staking.getAddress())).to.equal(1_000n * E18);
    });

    it("没有授权时质押失败", async function () {
      const { staking, stakeToken, alice } = await loadFixture(deployFixture);
      await expect(staking.connect(alice).stake(1n)).to.be.revertedWithCustomError(
        stakeToken,
        "ERC20InsufficientAllowance",
      );
    });

    it("零额度和超出余额的操作被拒绝", async function () {
      const { staking, stakeToken, alice } = await loadFixture(deployFixture);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 100n * E18);
      await expect(staking.connect(alice).stake(0n)).to.be.revertedWithCustomError(staking, "ZeroAmount");
      await staking.connect(alice).stake(100n * E18);
      await expect(staking.connect(alice).withdraw(101n * E18)).to.be.revertedWithCustomError(
        staking,
        "InsufficientBalance",
      );
    });

    it("赎回会返还本金", async function () {
      const { staking, stakeToken, alice } = await loadFixture(deployFixture);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 1_000n * E18);
      await staking.connect(alice).stake(1_000n * E18);
      const before = await stakeToken.balanceOf(alice.address);
      await expect(staking.connect(alice).withdraw(400n * E18))
        .to.emit(staking, "Withdrawn")
        .withArgs(alice.address, 400n * E18);
      expect(await stakeToken.balanceOf(alice.address)).to.equal(before + 400n * E18);
      expect(await staking.balanceOf(alice.address)).to.equal(600n * E18);
    });
  });

  describe("奖励累积", function () {
    it("收益随时间线性增长", async function () {
      const { staking, stakeToken, alice } = await loadFixture(deployFixture);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 1_000n * E18);
      await staking.connect(alice).stake(1_000n * E18);

      await time.increase(DAY);
      // 唯一质押人，理论上 1 天拿 7000/7 = 1000 个奖励
      expectClose(await staking.earned(alice.address), 1_000n * E18, 10n ** 12n);
    });

    it("两个质押人按份额比例分配", async function () {
      const { staking, stakeToken, alice, bob } = await loadFixture(deployFixture);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 3_000n * E18);
      await stakeToken.connect(bob).approve(await staking.getAddress(), 1_000n * E18);
      await staking.connect(alice).stake(3_000n * E18);
      await staking.connect(bob).stake(1_000n * E18);

      await time.increase(DAY);
      const aliceEarned = await staking.earned(alice.address);
      const bobEarned = await staking.earned(bob.address);

      // 质押交易本身各消耗 1 秒，允许 0.1 枚代币的误差
      expectClose(aliceEarned, 750n * E18, 10n ** 17n);
      expectClose(bobEarned, 250n * E18, 10n ** 17n);
    });

    it("后加入者不会分到加入前已产生的奖励", async function () {
      const { staking, stakeToken, alice, bob } = await loadFixture(deployFixture);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 1_000n * E18);
      await staking.connect(alice).stake(1_000n * E18);
      await time.increase(DAY);

      await stakeToken.connect(bob).approve(await staking.getAddress(), 1_000n * E18);
      await staking.connect(bob).stake(1_000n * E18);
      expect(await staking.earned(bob.address)).to.equal(0n);

      await time.increase(DAY);
      expectClose(await staking.earned(bob.address), 500n * E18, 10n ** 17n);
    });

    it("奖励期结束后停止累积", async function () {
      const { staking, stakeToken, alice } = await loadFixture(deployFixture);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 1_000n * E18);
      await staking.connect(alice).stake(1_000n * E18);

      await time.increase(WEEK + DAY);
      const earned = await staking.earned(alice.address);
      await time.increase(DAY);
      expect(await staking.earned(alice.address)).to.equal(earned);
      expect(await staking.remainingRewards()).to.equal(0n);
    });
  });

  describe("领取奖励", function () {
    it("领取后余额归零并收到代币", async function () {
      const { staking, rewardToken, stakeToken, alice } = await loadFixture(deployFixture);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 1_000n * E18);
      await staking.connect(alice).stake(1_000n * E18);
      await time.increase(DAY);

      const before = await rewardToken.balanceOf(alice.address);
      await staking.connect(alice).getReward();
      const after = await rewardToken.balanceOf(alice.address);

      expect(after).to.be.greaterThan(before);
      expect(await staking.earned(alice.address)).to.equal(0n);
    });

    it("没有奖励可领时会 revert", async function () {
      const { staking } = await loadFixture(deployFixture);
      await expect(staking.getReward()).to.be.revertedWithCustomError(staking, "NothingToClaim");
    });

    it("exit 同时取回本金与奖励", async function () {
      const { staking, stakeToken, rewardToken, alice } = await loadFixture(deployFixture);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 1_000n * E18);
      await staking.connect(alice).stake(1_000n * E18);
      await time.increase(DAY);

      const stakeBefore = await stakeToken.balanceOf(alice.address);
      const rewardBefore = await rewardToken.balanceOf(alice.address);
      await staking.connect(alice).exit();

      expect(await staking.balanceOf(alice.address)).to.equal(0n);
      expect(await staking.totalSupply()).to.equal(0n);
      expect(await stakeToken.balanceOf(alice.address)).to.equal(stakeBefore + 1_000n * E18);
      expect(await rewardToken.balanceOf(alice.address)).to.be.greaterThan(rewardBefore);
    });
  });

  describe("暂停", function () {
    it("暂停时禁止质押，但允许赎回与领取", async function () {
      const { staking, stakeToken, alice } = await loadFixture(deployFixture);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 1_000n * E18);
      await staking.connect(alice).stake(1_000n * E18);
      await time.increase(DAY);

      await staking.pause();
      expect(await staking.paused()).to.equal(true);
      await expect(staking.connect(alice).stake(1n)).to.be.revertedWithCustomError(staking, "EnforcedPause");
      await staking.connect(alice).withdraw(500n * E18);
      await staking.connect(alice).getReward();

      await staking.unpause();
      expect(await staking.paused()).to.equal(false);
      await stakeToken.connect(alice).approve(await staking.getAddress(), 1n);
      await staking.connect(alice).stake(1n);
    });

    it("只有所有者可以暂停", async function () {
      const { staking, alice } = await loadFixture(deployFixture);
      await expect(staking.connect(alice).pause()).to.be.revertedWithCustomError(
        staking,
        "OwnableUnauthorizedAccount",
      );
    });
  });

  describe("参数管理", function () {
    it("奖励期内不能修改时长", async function () {
      const { staking } = await loadFixture(deployFixture);
      const periodFinish = await staking.periodFinish();
      await expect(staking.setRewardsDuration(DAY))
        .to.be.revertedWithCustomError(staking, "RewardPeriodActive")
        .withArgs(periodFinish);
    });

    it("奖励期结束后可以修改时长", async function () {
      const { staking } = await loadFixture(deployFixture);
      await time.increase(WEEK + 1n);
      await expect(staking.setRewardsDuration(DAY))
        .to.emit(staking, "RewardsDurationUpdated")
        .withArgs(DAY);
      expect(await staking.rewardsDuration()).to.equal(DAY);
    });

    it("不能取走质押或奖励代币", async function () {
      const { staking, stakeToken, rewardToken } = await loadFixture(deployFixture);
      await expect(
        staking.recoverERC20(await stakeToken.getAddress(), 1n),
      ).to.be.revertedWithCustomError(staking, "ProtectedToken");
      await expect(
        staking.recoverERC20(await rewardToken.getAddress(), 1n),
      ).to.be.revertedWithCustomError(staking, "ProtectedToken");
    });

    it("可以取回误转入的其它代币", async function () {
      const { staking, owner } = await loadFixture(deployFixture);
      const other = await (await ethers.getContractFactory("MockERC20")).deploy("Other", "OTH");
      await other.mint(await staking.getAddress(), 500n * E18);
      await staking.recoverERC20(await other.getAddress(), 500n * E18);
      expect(await other.balanceOf(owner.address)).to.equal(500n * E18);
    });
  });

  describe("质押与奖励为同一代币", function () {
    it("记账互不干扰", async function () {
      const [owner, alice] = await ethers.getSigners();
      const token = await (await ethers.getContractFactory("MockERC20")).deploy("SDT", "SDT");
      const staking = await (await ethers.getContractFactory("StakingRewards")).deploy(
        owner.address,
        await token.getAddress(),
        await token.getAddress(),
      );
      await token.mint(owner.address, 10_000n * E18);
      await token.mint(alice.address, 1_000n * E18);

      await token.approve(await staking.getAddress(), 7_000n * E18);
      await staking.notifyRewardAmount(7_000n * E18);

      await token.connect(alice).approve(await staking.getAddress(), 1_000n * E18);
      await staking.connect(alice).stake(1_000n * E18);
      await time.increase(DAY);

      await staking.connect(alice).exit();
      expect(await token.balanceOf(alice.address)).to.be.greaterThan(1_000n * E18);
      expect(await staking.totalSupply()).to.equal(0n);
    });
  });
});
