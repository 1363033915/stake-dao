const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");

const E18 = 10n ** 18n;

const ProposalState = {
  Pending: 0n,
  Active: 1n,
  Canceled: 2n,
  Defeated: 3n,
  Succeeded: 4n,
  Queued: 5n,
  Expired: 6n,
  Executed: 7n,
};

describe("治理系统（Governor + Timelock）", function () {
  const MIN_DELAY = 600n;
  const VOTING_DELAY = 300n;
  const VOTING_PERIOD = 3600n;

  async function deployFixture() {
    const [deployer, voter, whale, outsider] = await ethers.getSigners();

    const token = await (await ethers.getContractFactory("GovToken")).deploy(deployer.address);
    await token.waitForDeployment();

    const timelock = await (await ethers.getContractFactory("TimelockController")).deploy(
      MIN_DELAY,
      [],
      [],
      deployer.address,
    );
    await timelock.waitForDeployment();

    const governor = await (await ethers.getContractFactory("ProjectGovernor")).deploy(
      await token.getAddress(),
      await timelock.getAddress(),
    );
    await governor.waitForDeployment();

    // 时间锁的提案/执行/取消权交给 Governor，自己不再保留任何权限
    const PROPOSER = await timelock.PROPOSER_ROLE();
    const EXECUTOR = await timelock.EXECUTOR_ROLE();
    const CANCELLER = await timelock.CANCELLER_ROLE();
    await timelock.grantRole(PROPOSER, await governor.getAddress());
    await timelock.grantRole(EXECUTOR, await governor.getAddress());
    await timelock.grantRole(CANCELLER, await governor.getAddress());
    // 铸币权交给时间锁：只有治理提案通过后才能增发
    await token.grantRole(await token.MINTER_ROLE(), await timelock.getAddress());
    await timelock.renounceRole(await timelock.DEFAULT_ADMIN_ROLE(), deployer.address);

    // 质押合约：先由部署者注入奖励，再准备把所有权交给时间锁
    const staking = await (await ethers.getContractFactory("StakingRewards")).deploy(
      deployer.address,
      await token.getAddress(),
      await token.getAddress(),
    );
    await staking.waitForDeployment();

    await token.mint(voter.address, 10_000_000n * E18);
    await token.mint(whale.address, 5_000_000n * E18);
    await token.connect(voter).delegate(voter.address);
    await token.connect(whale).delegate(whale.address);

    return { token, timelock, governor, staking, deployer, voter, whale, outsider };
  }

  function describeProposal(targets, values, calldatas, description) {
    return {
      targets,
      values,
      calldatas,
      description,
      descriptionHash: ethers.id(description),
    };
  }

  describe("部署参数", function () {
    it("治理参数符合设计", async function () {
      const { governor } = await loadFixture(deployFixture);
      expect(await governor.name()).to.equal("StakeDAO Governor");
      expect(await governor.votingDelay()).to.equal(VOTING_DELAY);
      expect(await governor.votingPeriod()).to.equal(VOTING_PERIOD);
      expect(await governor.proposalThreshold()).to.equal(0n);
      expect(await governor.quorumNumerator()).to.equal(4n);
    });

    it("Governor 持有时间锁的全部操作角色", async function () {
      const { governor, timelock, deployer } = await loadFixture(deployFixture);
      const governorAddress = await governor.getAddress();
      expect(await timelock.hasRole(await timelock.PROPOSER_ROLE(), governorAddress)).to.equal(true);
      expect(await timelock.hasRole(await timelock.EXECUTOR_ROLE(), governorAddress)).to.equal(true);
      expect(await timelock.hasRole(await timelock.CANCELLER_ROLE(), governorAddress)).to.equal(true);
      // 部署者已放弃管理员，无法绕过治理
      expect(
        await timelock.hasRole(await timelock.DEFAULT_ADMIN_ROLE(), deployer.address),
      ).to.equal(false);
    });
  });

  describe("提案生命周期", function () {
    it("从提案到执行走完七个状态", async function () {
      const { governor, token, voter, outsider } = await loadFixture(deployFixture);
      const mintAmount = 1_000n * E18;
      const calldata = token.interface.encodeFunctionData("mint", [outsider.address, mintAmount]);
      const proposal = describeProposal([await token.getAddress()], [0n], [calldata], "向贡献者发放奖励");

      await expect(
        governor.connect(voter).propose(
          proposal.targets,
          proposal.values,
          proposal.calldatas,
          proposal.description,
        ),
      ).to.emit(governor, "ProposalCreated");

      const proposalId = await governor.hashProposal(
        proposal.targets,
        proposal.values,
        proposal.calldatas,
        proposal.descriptionHash,
      );
      expect(await governor.state(proposalId)).to.equal(ProposalState.Pending);

      await time.increase(VOTING_DELAY + 1n);
      expect(await governor.state(proposalId)).to.equal(ProposalState.Active);

      await expect(governor.connect(voter).castVote(proposalId, 1))
        .to.emit(governor, "VoteCast")
        .withArgs(voter.address, proposalId, 1, 10_000_000n * E18, "");

      await time.increase(VOTING_PERIOD + 1n);
      expect(await governor.state(proposalId)).to.equal(ProposalState.Succeeded);

      await governor.queue(
        proposal.targets,
        proposal.values,
        proposal.calldatas,
        proposal.descriptionHash,
      );
      expect(await governor.state(proposalId)).to.equal(ProposalState.Queued);

      // 时间锁未到期时执行必须失败
      await expect(
        governor.execute(
          proposal.targets,
          proposal.values,
          proposal.calldatas,
          proposal.descriptionHash,
        ),
      ).to.be.reverted;

      await time.increase(MIN_DELAY + 1n);
      await governor.execute(
        proposal.targets,
        proposal.values,
        proposal.calldatas,
        proposal.descriptionHash,
      );
      expect(await governor.state(proposalId)).to.equal(ProposalState.Executed);
      expect(await token.balanceOf(outsider.address)).to.equal(mintAmount);
    });

    it("执行前无法绕过治理直接增发", async function () {
      const { token, outsider } = await loadFixture(deployFixture);
      await expect(token.connect(outsider).mint(outsider.address, 1n)).to.be.revertedWithCustomError(
        token,
        "AccessControlUnauthorizedAccount",
      );
    });

    it("投票反对票占多数则提案被否决", async function () {
      const { governor, staking, voter, whale } = await loadFixture(deployFixture);
      const calldata = staking.interface.encodeFunctionData("pause");
      const proposal = describeProposal(
        [await staking.getAddress()],
        [0n],
        [calldata],
        "一个有争议的提案",
      );
      await governor
        .connect(voter)
        .propose(proposal.targets, proposal.values, proposal.calldatas, proposal.description);
      const proposalId = await governor.hashProposal(
        proposal.targets,
        proposal.values,
        proposal.calldatas,
        proposal.descriptionHash,
      );

      await time.increase(VOTING_DELAY + 1n);
      // voter 持有 1000 万票反对，whale 持有 500 万票赞成：达到法定人数但被反对
      await governor.connect(voter).castVote(proposalId, 0);
      await governor.connect(whale).castVote(proposalId, 1);
      await time.increase(VOTING_PERIOD + 1n);

      expect(await governor.state(proposalId)).to.equal(ProposalState.Defeated);
    });

    it("无人投票时无法达到法定人数", async function () {
      const { governor, staking, voter } = await loadFixture(deployFixture);
      const proposal = describeProposal(
        [await staking.getAddress()],
        [0n],
        [staking.interface.encodeFunctionData("pause")],
        "无人投票的提案",
      );
      await governor
        .connect(voter)
        .propose(proposal.targets, proposal.values, proposal.calldatas, proposal.description);
      const proposalId = await governor.hashProposal(
        proposal.targets,
        proposal.values,
        proposal.calldatas,
        proposal.descriptionHash,
      );

      await time.increase(VOTING_DELAY + VOTING_PERIOD + 2n);
      expect(await governor.state(proposalId)).to.equal(ProposalState.Defeated);
    });

    it("同一账户不能重复投票", async function () {
      const { governor, staking, voter } = await loadFixture(deployFixture);
      const proposal = describeProposal(
        [await staking.getAddress()],
        [0n],
        [staking.interface.encodeFunctionData("pause")],
        "重复投票测试",
      );
      await governor
        .connect(voter)
        .propose(proposal.targets, proposal.values, proposal.calldatas, proposal.description);
      const proposalId = await governor.hashProposal(
        proposal.targets,
        proposal.values,
        proposal.calldatas,
        proposal.descriptionHash,
      );
      await time.increase(VOTING_DELAY + 1n);
      await governor.connect(voter).castVote(proposalId, 1);
      await expect(governor.connect(voter).castVote(proposalId, 1)).to.be.revertedWithCustomError(
        governor,
        "GovernorAlreadyCastVote",
      );
    });
  });

  describe("治理接管质押合约", function () {
    it("通过提案完成 Ownable2Step 的接管", async function () {
      const { governor, timelock, staking, voter } = await loadFixture(deployFixture);

      // 部署者发起移交，此时只是 pendingOwner
      await staking.transferOwnership(await timelock.getAddress());
      expect(await staking.pendingOwner()).to.equal(await timelock.getAddress());

      const proposal = describeProposal(
        [await staking.getAddress()],
        [0n],
        [staking.interface.encodeFunctionData("acceptOwnership")],
        "接受质押合约所有权",
      );
      await governor
        .connect(voter)
        .propose(proposal.targets, proposal.values, proposal.calldatas, proposal.description);
      const proposalId = await governor.hashProposal(
        proposal.targets,
        proposal.values,
        proposal.calldatas,
        proposal.descriptionHash,
      );

      await time.increase(VOTING_DELAY + 1n);
      await governor.connect(voter).castVote(proposalId, 1);
      await time.increase(VOTING_PERIOD + 1n);
      await governor.queue(
        proposal.targets,
        proposal.values,
        proposal.calldatas,
        proposal.descriptionHash,
      );
      await time.increase(MIN_DELAY + 1n);
      await governor.execute(
        proposal.targets,
        proposal.values,
        proposal.calldatas,
        proposal.descriptionHash,
      );

      expect(await staking.owner()).to.equal(await timelock.getAddress());
      expect(await staking.pendingOwner()).to.equal(ethers.ZeroAddress);
    });
  });
});
