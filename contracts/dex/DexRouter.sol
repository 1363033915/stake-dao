// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {DexPair} from "./DexPair.sol";

/**
 * @title DexRouter 路由合约
 * @notice 用户在 DEX 上的统一入口：添加/移除流动性、按路径兑换代币，并提供报价查询。
 *
 * @dev 为什么要路由：
 *      - 用户不需要知道交易对地址，也不需要自己算该转多少代币给池子；
 *      - 多跳兑换（A → B → C）需要在一笔交易里串起多个池子，由路由负责中转；
 *      - 滑点保护、截止时间等参数在路由层统一校验。
 */
contract DexRouter {
    using SafeERC20 for IERC20;

    address public immutable factory;

    error Expired(uint256 deadline, uint256 timestamp);
    error IdenticalAddresses();
    error ZeroAddress();
    error PairNotFound(address tokenA, address tokenB);
    error InsufficientAAmount();
    error InsufficientBAmount();
    error InsufficientOutputAmount();
    error InvalidPath();

    constructor(address _factory) {
        if (_factory == address(0)) revert ZeroAddress();
        factory = _factory;
    }

    modifier ensure(uint256 deadline) {
        if (block.timestamp > deadline) revert Expired(deadline, block.timestamp);
        _;
    }

    // ------------------------------------------------------------------
    // 报价
    // ------------------------------------------------------------------

    /// @notice 给定输入量，计算经过价格影响与手续费后的输出量
    function getAmountOut(
        uint256 amountIn,
        uint256 reserveIn,
        uint256 reserveOut
    ) public pure returns (uint256 amountOut) {
        if (amountIn == 0 || reserveIn == 0 || reserveOut == 0) return 0;
        uint256 amountInWithFee = amountIn * DexPairFee.FEE_NUMERATOR;
        uint256 numerator = amountInWithFee * reserveOut;
        uint256 denominator = reserveIn * DexPairFee.FEE_DENOMINATOR + amountInWithFee;
        amountOut = numerator / denominator;
    }

    /// @notice 查询兑换路径上每一步的报价
    /// @param amountIn 输入数量
    /// @param path 代币地址路径，例如 [SDT, dUSD] 或 [SDT, dUSD, X]
    function getAmountsOut(uint256 amountIn, address[] calldata path)
        external
        view
        returns (uint256[] memory amounts)
    {
        if (path.length < 2) revert InvalidPath();
        amounts = new uint256[](path.length);
        amounts[0] = amountIn;
        for (uint256 i = 0; i < path.length - 1; i++) {
            (address input, address output) = (path[i], path[i + 1]);
            (uint256 reserveIn, uint256 reserveOut) = _getReserves(input, output);
            amounts[i + 1] = getAmountOut(amounts[i], reserveIn, reserveOut);
        }
    }

    // ------------------------------------------------------------------
    // 流动性
    // ------------------------------------------------------------------

    /// @notice 添加流动性。输入数量按当前储备比例自动调整，实际使用数量不会超过期望值
    /// @dev ABI 保持平铺参数；实际逻辑在 _addLiquidity 里，避免外部函数局部变量过多导致 stack too deep
    function addLiquidity(
        address _tokenA,
        address _tokenB,
        uint256 amountADesired,
        uint256 amountBDesired,
        uint256 amountAMin,
        uint256 amountBMin,
        address to,
        uint256 deadline
    ) external ensure(deadline) returns (uint256 amountA, uint256 amountB, uint256 liquidity) {
        return _addLiquidity(_tokenA, _tokenB, amountADesired, amountBDesired, amountAMin, amountBMin, to);
    }

    function _addLiquidity(
        address _tokenA,
        address _tokenB,
        uint256 amountADesired,
        uint256 amountBDesired,
        uint256 amountAMin,
        uint256 amountBMin,
        address to
    ) private returns (uint256 amountA, uint256 amountB, uint256 liquidity) {
        if (to == address(0)) revert ZeroAddress();
        (amountA, amountB) = _optimalAmounts(_tokenA, _tokenB, amountADesired, amountBDesired, amountAMin, amountBMin);
        address pair = _pairFor(_tokenA, _tokenB);
        IERC20(_tokenA).safeTransferFrom(msg.sender, pair, amountA);
        IERC20(_tokenB).safeTransferFrom(msg.sender, pair, amountB);
        liquidity = DexPair(pair).mint(to);
    }

    /// @notice 移除流动性，按比例取回两种代币
    function removeLiquidity(
        address _tokenA,
        address _tokenB,
        uint256 liquidity,
        uint256 amountAMin,
        uint256 amountBMin,
        address to,
        uint256 deadline
    ) external ensure(deadline) returns (uint256 amountA, uint256 amountB) {
        if (to == address(0)) revert ZeroAddress();
        address pair = _pairFor(_tokenA, _tokenB);
        DexPair(pair).transferFrom(msg.sender, pair, liquidity);
        (amountA, amountB) = _unwrapBurn(_tokenA, _tokenB, pair, to);
        if (amountA < amountAMin) revert InsufficientAAmount();
        if (amountB < amountBMin) revert InsufficientBAmount();
    }

    function _unwrapBurn(
        address _tokenA,
        address _tokenB,
        address pair,
        address to
    ) private returns (uint256 amountA, uint256 amountB) {
        (uint256 amount0, uint256 amount1) = DexPair(pair).burn(to);
        (address token0, ) = _sortTokens(_tokenA, _tokenB);
        (amountA, amountB) = _tokenA == token0 ? (amount0, amount1) : (amount1, amount0);
    }

    // ------------------------------------------------------------------
    // 兑换
    // ------------------------------------------------------------------

    /// @notice 输入精确数量，换出不少于 amountOutMin 的代币
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external ensure(deadline) returns (uint256[] memory amounts) {
        if (to == address(0)) revert ZeroAddress();
        if (path.length < 2) revert InvalidPath();
        amounts = _getAmountsOut(amountIn, path);
        if (amounts[amounts.length - 1] < amountOutMin) revert InsufficientOutputAmount();

        IERC20(path[0]).safeTransferFrom(msg.sender, _pairFor(path[0], path[1]), amounts[0]);
        _swapPath(amounts, path, to);
    }

    /// @dev 逐跳执行兑换；拆成独立函数是为了避免局部变量过多触发 stack too deep
    function _swapPath(
        uint256[] memory amounts,
        address[] calldata path,
        address to
    ) private {
        uint256 lastIndex = path.length - 1;
        for (uint256 i = 0; i < lastIndex; i++) {
            address input = path[i];
            address output = path[i + 1];
            address pair = _pairFor(input, output);
            (address token0, ) = _sortTokens(input, output);
            uint256 amountOut = amounts[i + 1];
            (uint256 amount0Out, uint256 amount1Out) = input == token0
                ? (uint256(0), amountOut)
                : (amountOut, uint256(0));
            // 最后一跳发给最终接收人，中间跳直接转给下一个池子
            address next = i == lastIndex - 1 ? to : _pairFor(output, path[i + 2]);
            DexPair(pair).swap(amount0Out, amount1Out, next);
        }
    }

    // ------------------------------------------------------------------
    // 内部工具
    // ------------------------------------------------------------------

    function _getAmountsOut(uint256 amountIn, address[] calldata path)
        private
        view
        returns (uint256[] memory amounts)
    {
        amounts = new uint256[](path.length);
        amounts[0] = amountIn;
        for (uint256 i = 0; i < path.length - 1; i++) {
            (uint256 reserveIn, uint256 reserveOut) = _getReserves(path[i], path[i + 1]);
            amounts[i + 1] = getAmountOut(amounts[i], reserveIn, reserveOut);
        }
    }

    function _getReserves(address input, address output)
        private
        view
        returns (uint256 reserveIn, uint256 reserveOut)
    {
        address pair = _pairFor(input, output);
        (address token0, ) = _sortTokens(input, output);
        (uint256 reserve0, uint256 reserve1) = DexPair(pair).getReserves();
        (reserveIn, reserveOut) = input == token0 ? (reserve0, reserve1) : (reserve1, reserve0);
    }

    function _optimalAmounts(
        address _tokenA,
        address _tokenB,
        uint256 amountADesired,
        uint256 amountBDesired,
        uint256 amountAMin,
        uint256 amountBMin
    ) private view returns (uint256 amountA, uint256 amountB) {
        (uint256 reserveA, uint256 reserveB) = _getReserves(_tokenA, _tokenB);
        if (reserveA == 0 && reserveB == 0) {
            (amountA, amountB) = (amountADesired, amountBDesired);
        } else {
            uint256 amountBOptimal = (amountADesired * reserveB) / reserveA;
            if (amountBOptimal <= amountBDesired) {
                if (amountBOptimal < amountBMin) revert InsufficientBAmount();
                (amountA, amountB) = (amountADesired, amountBOptimal);
            } else {
                uint256 amountAOptimal = (amountBDesired * reserveA) / reserveB;
                if (amountAOptimal > amountADesired) revert InsufficientAAmount();
                if (amountAOptimal < amountAMin) revert InsufficientAAmount();
                (amountA, amountB) = (amountAOptimal, amountBDesired);
            }
        }
        if (amountA < amountAMin) revert InsufficientAAmount();
        if (amountB < amountBMin) revert InsufficientBAmount();
    }

    function _pairFor(address tokenX, address tokenY) private view returns (address pair) {
        if (tokenX == tokenY) revert IdenticalAddresses();
        pair = DexFactoryLike(factory).getPair(tokenX, tokenY);
        if (pair == address(0)) revert PairNotFound(tokenX, tokenY);
    }

    function _sortTokens(address tokenX, address tokenY) private pure returns (address token0, address token1) {
        if (tokenX == tokenY) revert IdenticalAddresses();
        (token0, token1) = tokenX < tokenY ? (tokenX, tokenY) : (tokenY, tokenX);
    }
}

/// @dev 只读接口，避免路由与具体工厂实现强绑定
interface DexFactoryLike {
    function getPair(address tokenA, address tokenB) external view returns (address);
}

/// @dev 常量镜像，避免路由额外 import 交易对合约里的常量
library DexPairFee {
    uint256 internal constant FEE_NUMERATOR = 997;
    uint256 internal constant FEE_DENOMINATOR = 1000;
}
