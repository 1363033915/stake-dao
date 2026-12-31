// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable2Step, Ownable} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title 质押挖矿合约
 * @notice 用户质押 SDT，按质押份额与时间比例线性获得 SDT 奖励（Synthetix 式奖励分发）。
 *
 * @dev 奖励分发模型（rewardPerToken 累积器）：
 *      每个时间段只更新一个全局累积值 rewardPerTokenStored，用户收益 = 份额 × (当前累积值 − 用户结算时快照值)。
 *      这样领取 N 个用户的奖励不需要遍历，成本恒定，也不会随时间推移增加 gas。
 *
 *      三个关键状态：
 *      - rewardRate        每秒发放多少奖励代币
 *      - lastUpdateTime    上次结算的时间点
 *      - periodFinish      本轮奖励的结束时间
 */
contract StakingRewards is ReentrancyGuard, Pausable, Ownable2Step {
    using SafeERC20 for IERC20;

    /// @notice 质押的代币（本项目为 SDT）
    IERC20 public immutable stakeToken;
    /// @notice 发放的奖励代币（本项目同样为 SDT）
    IERC20 public immutable rewardToken;

    /// @notice 本轮奖励持续时长，默认 7 天
    uint256 public rewardsDuration = 7 days;
    /// @notice 本轮奖励结束时间
    uint256 public periodFinish;
    /// @notice 每秒发放的奖励数量
    uint256 public rewardRate;
    /// @notice 上次结算时间
    uint256 public lastUpdateTime;
    /// @notice 全局每份质押已累积的奖励（放大 1e18）
    uint256 public rewardPerTokenStored;

    mapping(address account => uint256) public userRewardPerTokenPaid;
    mapping(address account => uint256) public rewards;

    uint256 public totalSupply;
    mapping(address account => uint256) public balanceOf;

    event Staked(address indexed user, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event RewardPaid(address indexed user, uint256 reward);
    event RewardAdded(uint256 reward, uint256 periodFinish);
    event RewardsDurationUpdated(uint256 newDuration);
    event Recovered(address indexed token, uint256 amount);

    error ZeroAmount();
    error InsufficientBalance(uint256 requested, uint256 available);
    error RewardPeriodActive(uint256 periodFinish);
    error InvalidDuration();
    error RewardRateTooLow();
    error NothingToClaim();
    error ProtectedToken();

    constructor(address initialOwner, address _stakeToken, address _rewardToken) Ownable(initialOwner) {
        stakeToken = IERC20(_stakeToken);
        rewardToken = IERC20(_rewardToken);
    }

    // ------------------------------------------------------------------
    // 修饰器：所有会改变份额或奖励的操作，进入前先结算
    // ------------------------------------------------------------------

    modifier updateReward(address account) {
        rewardPerTokenStored = rewardPerToken();
        lastUpdateTime = lastTimeRewardApplicable();
        if (account != address(0)) {
            rewards[account] = earned(account);
            userRewardPerTokenPaid[account] = rewardPerTokenStored;
        }
        _;
    }

    // ------------------------------------------------------------------
    // 只读视图
    // ------------------------------------------------------------------

    /// @notice 有效计酬时间：奖励期结束后冻结在 periodFinish
    function lastTimeRewardApplicable() public view returns (uint256) {
        return block.timestamp < periodFinish ? block.timestamp : periodFinish;
    }

    /// @notice 每份质押当前累计的奖励（放大 1e18）
    function rewardPerToken() public view returns (uint256) {
        if (totalSupply == 0) {
            return rewardPerTokenStored;
        }
        return
            rewardPerTokenStored +
            ((lastTimeRewardApplicable() - lastUpdateTime) * rewardRate * 1e18) /
            totalSupply;
    }

    /// @notice 某账户当前可领取的奖励
    function earned(address account) public view returns (uint256) {
        return
            (balanceOf[account] * (rewardPerToken() - userRewardPerTokenPaid[account])) /
            1e18 +
            rewards[account];
    }

    /// @notice 剩余未发放的奖励预算
    function remainingRewards() external view returns (uint256) {
        if (block.timestamp >= periodFinish) return 0;
        return (periodFinish - block.timestamp) * rewardRate;
    }

    // ------------------------------------------------------------------
    // 用户操作
    // ------------------------------------------------------------------

    /// @notice 质押代币。需要先对本品执行 approve
    function stake(uint256 amount) external nonReentrant whenNotPaused updateReward(msg.sender) {
        if (amount == 0) revert ZeroAmount();
        totalSupply += amount;
        balanceOf[msg.sender] += amount;
        stakeToken.safeTransferFrom(msg.sender, address(this), amount);
        emit Staked(msg.sender, amount);
    }

    /// @notice 取回质押。暂停期间也允许，避免用户资产被锁死
    function withdraw(uint256 amount) external nonReentrant updateReward(msg.sender) {
        if (amount == 0) revert ZeroAmount();
        uint256 balance = balanceOf[msg.sender];
        if (amount > balance) revert InsufficientBalance(amount, balance);
        totalSupply -= amount;
        balanceOf[msg.sender] = balance - amount;
        stakeToken.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    /// @notice 领取奖励
    function getReward() external nonReentrant updateReward(msg.sender) {
        uint256 reward = rewards[msg.sender];
        if (reward == 0) revert NothingToClaim();
        rewards[msg.sender] = 0;
        rewardToken.safeTransfer(msg.sender, reward);
        emit RewardPaid(msg.sender, reward);
    }

    /// @notice 一次取回全部质押并领取奖励
    function exit() external nonReentrant updateReward(msg.sender) {
        uint256 balance = balanceOf[msg.sender];
        if (balance > 0) {
            totalSupply -= balance;
            balanceOf[msg.sender] = 0;
            stakeToken.safeTransfer(msg.sender, balance);
            emit Withdrawn(msg.sender, balance);
        }
        uint256 reward = rewards[msg.sender];
        if (reward > 0) {
            rewards[msg.sender] = 0;
            rewardToken.safeTransfer(msg.sender, reward);
            emit RewardPaid(msg.sender, reward);
        }
    }

    // ------------------------------------------------------------------
    // 管理操作（所有权最终移交给治理时间锁）
    // ------------------------------------------------------------------

    /// @notice 注入新一轮奖励，并把代币转入本合约
    /// @dev 若上一轮尚未结束，未发放的预算会并入本轮，避免奖励被吞
    function notifyRewardAmount(uint256 reward) external onlyOwner updateReward(address(0)) {
        if (reward == 0) revert ZeroAmount();
        rewardToken.safeTransferFrom(msg.sender, address(this), reward);

        uint256 leftover = 0;
        if (block.timestamp < periodFinish) {
            leftover = (periodFinish - block.timestamp) * rewardRate;
        }

        rewardRate = (reward + leftover) / rewardsDuration;
        if (rewardRate == 0) revert RewardRateTooLow();

        lastUpdateTime = block.timestamp;
        periodFinish = block.timestamp + rewardsDuration;
        emit RewardAdded(reward, periodFinish);
    }

    /// @notice 修改奖励时长，只允许在上一轮结束后操作
    function setRewardsDuration(uint256 newDuration) external onlyOwner {
        if (block.timestamp <= periodFinish) revert RewardPeriodActive(periodFinish);
        if (newDuration == 0) revert InvalidDuration();
        rewardsDuration = newDuration;
        emit RewardsDurationUpdated(newDuration);
    }

    /// @notice 暂停/恢复质押。赎回与领取不受影响
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice 误转入的其它代币可以被取回；质押与奖励代币永远不可动
    function recoverERC20(address token, uint256 amount) external onlyOwner {
        if (token == address(stakeToken) || token == address(rewardToken)) revert ProtectedToken();
        IERC20(token).safeTransfer(owner(), amount);
        emit Recovered(token, amount);
    }
}
