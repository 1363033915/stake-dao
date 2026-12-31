// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {DexPair} from "./DexPair.sol";

/**
 * @title DexFactory 交易对工厂
 * @notice 为任意两种 ERC-20 代币创建唯一的交易对，并记录所有已创建的交易对。
 *
 * @dev 无权限门槛：任何人都可以为任意两种代币建池（与 Uniswap V2 一致）。
 *      同一对代币无论传入顺序如何，都只会对应同一个交易对合约。
 */
contract DexFactory {
    /// @notice token0 => token1 => pair 地址
    mapping(address => mapping(address => address)) private _pairs;
    /// @notice 所有交易对列表，供前端与路由遍历
    address[] public allPairs;

    event PairCreated(address indexed token0, address indexed token1, address pair, uint256);

    error IdenticalAddresses();
    error ZeroAddress();
    error PairExists();

    /// @notice 查询交易对地址，不存在时返回零地址
    function getPair(address tokenA, address tokenB) external view returns (address) {
        return _pairs[tokenA][tokenB];
    }

    function allPairsLength() external view returns (uint256) {
        return allPairs.length;
    }

    /// @notice 创建交易对；重复创建会 revert
    function createPair(address tokenA, address tokenB) external returns (address pair) {
        if (tokenA == tokenB) revert IdenticalAddresses();
        (address token0, address token1) = tokenA < tokenB ? (tokenA, tokenB) : (tokenB, tokenA);
        if (token0 == address(0)) revert ZeroAddress();
        if (_pairs[token0][token1] != address(0)) revert PairExists();

        pair = address(new DexPair(token0, token1));
        _pairs[token0][token1] = pair;
        _pairs[token1][token0] = pair;
        allPairs.push(pair);

        emit PairCreated(token0, token1, pair, allPairs.length);
    }
}
