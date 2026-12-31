// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";
import {Time} from "@openzeppelin/contracts/utils/types/Time.sol";

/**
 * @title StakeDAO 治理代币
 * @notice 组合了四种能力的 ERC-20：
 *         1. ERC20Permit（EIP-2612）：用签名完成授权，用户不必先发一笔 approve 交易；
 *         2. ERC20Votes（ERC-5805）：把余额转成可委托、可快照的投票权；
 *         3. AccessControl：铸币权限由角色控制，而不是写死一个 owner；
 *         4. 供应量上限：总量永不超过 MAX_SUPPLY。
 *
 * @dev 时钟采用时间戳（ERC-6372 的 timestamp 模式）而非区块号，原因是治理参数用
 *      “分钟/天”表达比“区块数”更直观，也让不同出块速度的链上行为一致。
 */
contract GovToken is ERC20, ERC20Permit, ERC20Votes, AccessControl {
    /// @notice 铸币角色，通常授予治理时间锁（TimelockController）
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");

    /// @notice 总量上限：1 亿枚
    uint256 public constant MAX_SUPPLY = 100_000_000e18;

    error MaxSupplyExceeded(uint256 requested, uint256 available);

    constructor(address admin) ERC20("StakeDAO Token", "SDT") ERC20Permit("StakeDAO Token") {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(MINTER_ROLE, admin);
    }

    /// @notice 增发代币，受总量上限约束
    function mint(address to, uint256 amount) external onlyRole(MINTER_ROLE) {
        uint256 available = MAX_SUPPLY - totalSupply();
        if (amount > available) revert MaxSupplyExceeded(amount, available);
        _mint(to, amount);
    }

    /// @notice 销毁自己的代币（同时减少投票权）
    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }

    /// @notice 治理时钟改用时间戳，而不是区块号
    function clock() public view override returns (uint48) {
        return Time.timestamp();
    }

    /// @notice 时钟模式标识，必须与 clock() 的实现保持一致
    // solhint-disable-next-line func-name-mixedcase
    function CLOCK_MODE() public pure override returns (string memory) {
        return "mode=timestamp";
    }

    // ------------------------------------------------------------------
    // 多继承钩子：必须显式声明由哪些父合约合并实现
    // ------------------------------------------------------------------

    function _update(address from, address to, uint256 value) internal override(ERC20, ERC20Votes) {
        super._update(from, to, value);
    }

    function nonces(address owner) public view override(ERC20Permit, Nonces) returns (uint256) {
        return super.nonces(owner);
    }
}
