// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/**
 * @title DemoUSD 演示用稳定币
 * @notice 仅用于本地演示的 ERC-20 代币，模拟 DEX 里的报价资产（dUSD）。
 *
 * @dev 不是真正的稳定币：没有储备、没有锚定机制、没有治理。
 *      部署者获得 5,000,000 dUSD 作为初始流动性；任何人可以调用 faucet() 领取 10,000 dUSD，每个地址每小时一次。
 *      上线真实环境时应替换为 USDC 等成熟资产，并删除本合约。
 */
contract DemoUSD is ERC20 {
    uint256 public constant INITIAL_SUPPLY = 5_000_000e18;
    uint256 public constant FAUCET_AMOUNT = 10_000e18;
    uint256 public constant FAUCET_COOLDOWN = 1 hours;

    /// @notice 每个地址上次领取水龙头的时间
    mapping(address => uint256) public lastFaucetAt;

    event Faucet(address indexed to, uint256 amount);

    error FaucetCooldown(uint256 availableAt);

    constructor() ERC20("Demo USD", "dUSD") {
        _mint(msg.sender, INITIAL_SUPPLY);
    }

    /// @notice 领取演示代币，带冷却时间防止单地址无限刷量
    function faucet() external {
        uint256 availableAt = lastFaucetAt[msg.sender] + FAUCET_COOLDOWN;
        if (block.timestamp < availableAt) revert FaucetCooldown(availableAt);
        lastFaucetAt[msg.sender] = block.timestamp;
        _mint(msg.sender, FAUCET_AMOUNT);
        emit Faucet(msg.sender, FAUCET_AMOUNT);
    }
}
