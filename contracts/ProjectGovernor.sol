// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Governor} from "@openzeppelin/contracts/governance/Governor.sol";
import {GovernorSettings} from "@openzeppelin/contracts/governance/extensions/GovernorSettings.sol";
import {GovernorCountingSimple} from "@openzeppelin/contracts/governance/extensions/GovernorCountingSimple.sol";
import {GovernorVotes} from "@openzeppelin/contracts/governance/extensions/GovernorVotes.sol";
import {GovernorVotesQuorumFraction} from "@openzeppelin/contracts/governance/extensions/GovernorVotesQuorumFraction.sol";
import {GovernorTimelockControl} from "@openzeppelin/contracts/governance/extensions/GovernorTimelockControl.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";

/**
 * @title 项目治理合约
 * @notice 由 OpenZeppelin Governor 与四个扩展拼装而成，职责边界非常清晰：
 *
 *  - GovernorCore         提案、投票、计票、执行的主流程
 *  - GovernorSettings     投票延迟/投票期/提案门槛可以由治理自己修改
 *  - GovernorCountingSimple 支持/反对/弃权三选一计票
 *  - GovernorVotes        投票权来自 ERC20Votes 的快照，投票时余额被锁定无法操纵
 *  - GovernorVotesQuorumFraction 法定人数按总供应量百分比动态计算
 *  - GovernorTimelockControl 执行前必须进入 TimelockController 排队等待
 *
 * @dev 关键顺序：提案 → (投票延迟) → 投票 → (投票期结束且达到法定人数) → 排队 → (时间锁延迟) → 执行。
 *      时间锁的意义是给用户留出“如果不满意，先退出”的窗口，这也是治理被攻击时的最后防线。
 */
contract ProjectGovernor is
    Governor,
    GovernorSettings,
    GovernorCountingSimple,
    GovernorVotes,
    GovernorVotesQuorumFraction,
    GovernorTimelockControl
{
    constructor(
        IVotes _token,
        TimelockController _timelock
    )
        Governor("StakeDAO Governor")
        GovernorSettings(
            300, // 投票延迟：5 分钟（演示值，生产建议 1~2 天）
            3600, // 投票期：1 小时（演示值，生产建议 3~7 天）
            0 // 提案门槛：0 票即可提案（生产建议设为总供应量的 0.1%~1%）
        )
        GovernorVotes(_token)
        GovernorVotesQuorumFraction(4) // 法定人数：总供应量的 4%
        GovernorTimelockControl(_timelock)
    {}

    // ------------------------------------------------------------------
    // 多个父合约都实现了同名函数，必须显式指定合并顺序
    // ------------------------------------------------------------------

    function votingDelay() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.votingDelay();
    }

    function votingPeriod() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.votingPeriod();
    }

    function proposalThreshold() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.proposalThreshold();
    }

    function state(
        uint256 proposalId
    ) public view override(Governor, GovernorTimelockControl) returns (ProposalState) {
        return super.state(proposalId);
    }

    function proposalNeedsQueuing(
        uint256 proposalId
    ) public view override(Governor, GovernorTimelockControl) returns (bool) {
        return super.proposalNeedsQueuing(proposalId);
    }

    function _queueOperations(
        uint256 proposalId,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) returns (uint48) {
        return super._queueOperations(proposalId, targets, values, calldatas, descriptionHash);
    }

    function _executeOperations(
        uint256 proposalId,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) {
        super._executeOperations(proposalId, targets, values, calldatas, descriptionHash);
    }

    function _cancel(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) returns (uint256) {
        return super._cancel(targets, values, calldatas, descriptionHash);
    }

    function _executor() internal view override(Governor, GovernorTimelockControl) returns (address) {
        return super._executor();
    }
}
