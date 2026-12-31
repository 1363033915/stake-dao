const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

describe("GovToken", function () {
  const MAX_SUPPLY = 100_000_000n * 10n ** 18n;

  async function deployFixture() {
    const [admin, alice, bob, carol] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("GovToken");
    const token = await Token.deploy(admin.address);
    await token.waitForDeployment();

    await token.mint(alice.address, 1_000_000n * 10n ** 18n);
    await token.mint(bob.address, 500_000n * 10n ** 18n);
    return { token, admin, alice, bob, carol };
  }

  describe("基础属性", function () {
    it("名称、符号与精度符合预期", async function () {
      const { token } = await loadFixture(deployFixture);
      expect(await token.name()).to.equal("StakeDAO Token");
      expect(await token.symbol()).to.equal("SDT");
      expect(await token.decimals()).to.equal(18n);
    });

    it("部署者同时获得管理员与铸币角色", async function () {
      const { token, admin } = await loadFixture(deployFixture);
      const MINTER = await token.MINTER_ROLE();
      const ADMIN = await token.DEFAULT_ADMIN_ROLE();
      expect(await token.hasRole(MINTER, admin.address)).to.equal(true);
      expect(await token.hasRole(ADMIN, admin.address)).to.equal(true);
    });

    it("治理时钟使用时间戳而不是区块号", async function () {
      const { token } = await loadFixture(deployFixture);
      const latest = await time.latest();
      expect(await token.clock()).to.equal(BigInt(latest));
      expect(await token.CLOCK_MODE()).to.equal("mode=timestamp");
    });
  });

  describe("铸造与销毁", function () {
    it("只有拥有铸币角色的地址才能增发", async function () {
      const { token, alice } = await loadFixture(deployFixture);
      await expect(token.connect(alice).mint(alice.address, 1n)).to.be.revertedWithCustomError(
        token,
        "AccessControlUnauthorizedAccount",
      );
      await expect(token.mint(alice.address, 1n))
        .to.emit(token, "Transfer")
        .withArgs(ethers.ZeroAddress, alice.address, 1n);
    });

    it("总量不会超过上限", async function () {
      const { token, admin } = await loadFixture(deployFixture);
      const minted = await token.totalSupply();
      const remaining = MAX_SUPPLY - minted;
      await token.mint(admin.address, remaining);
      expect(await token.totalSupply()).to.equal(MAX_SUPPLY);
      await expect(token.mint(admin.address, 1n)).to.be.revertedWithCustomError(
        token,
        "MaxSupplyExceeded",
      );
    });

    it("用户可以销毁自己的代币", async function () {
      const { token, alice } = await loadFixture(deployFixture);
      const before = await token.balanceOf(alice.address);
      await token.connect(alice).burn(1_000n * 10n ** 18n);
      expect(await token.balanceOf(alice.address)).to.equal(before - 1_000n * 10n ** 18n);
    });
  });

  describe("投票权", function () {
    it("未委托时没有投票权", async function () {
      const { token, alice } = await loadFixture(deployFixture);
      expect(await token.getVotes(alice.address)).to.equal(0n);
    });

    it("自我委托后投票权等于余额", async function () {
      const { token, alice } = await loadFixture(deployFixture);
      await token.connect(alice).delegate(alice.address);
      expect(await token.getVotes(alice.address)).to.equal(await token.balanceOf(alice.address));
    });

    it("委托给他人后，自己的投票权转移过去", async function () {
      const { token, alice, bob } = await loadFixture(deployFixture);
      await token.connect(alice).delegate(bob.address);
      expect(await token.getVotes(alice.address)).to.equal(0n);
      expect(await token.getVotes(bob.address)).to.equal(await token.balanceOf(alice.address));
    });

    it("转账会同步移动投票权", async function () {
      const { token, alice, carol } = await loadFixture(deployFixture);
      await token.connect(alice).delegate(alice.address);
      await token.connect(carol).delegate(carol.address);
      const votesBefore = await token.getVotes(alice.address);
      await token.connect(alice).transfer(carol.address, 1_000n * 10n ** 18n);
      expect(await token.getVotes(alice.address)).to.equal(votesBefore - 1_000n * 10n ** 18n);
      expect(await token.getVotes(carol.address)).to.equal(1_000n * 10n ** 18n);
    });

    it("历史快照可按时间点回溯", async function () {
      const { token, alice } = await loadFixture(deployFixture);
      await token.connect(alice).delegate(alice.address);
      const snapshot = await token.clock(); // 当前区块时间作为快照点
      await time.increase(60); // 让它变成“过去”
      expect(await token.getPastVotes(alice.address, snapshot)).to.equal(
        await token.balanceOf(alice.address),
      );
    });
  });

  describe("ERC-2612 无 gas 授权", function () {
    it("用链下签名完成 approve", async function () {
      const { token, alice, bob } = await loadFixture(deployFixture);
      const value = 1_000n * 10n ** 18n;
      const deadline = BigInt(await time.latest()) + 3600n;
      const nonce = await token.nonces(alice.address);
      const network = await ethers.provider.getNetwork();

      const domain = {
        name: await token.name(),
        version: "1",
        chainId: network.chainId,
        verifyingContract: await token.getAddress(),
      };
      const types = {
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      };
      const message = {
        owner: alice.address,
        spender: bob.address,
        value,
        nonce,
        deadline,
      };
      const signature = await alice.signTypedData(domain, types, message);
      const { v, r, s } = ethers.Signature.from(signature);

      await token.permit(alice.address, bob.address, value, deadline, v, r, s);
      expect(await token.allowance(alice.address, bob.address)).to.equal(value);
      expect(await token.nonces(alice.address)).to.equal(nonce + 1n);
    });
  });
});
