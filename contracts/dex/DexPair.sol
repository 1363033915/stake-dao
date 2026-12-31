// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title DexPair 恒定乘积流动性池
 * @notice 采用 x * y = k 的自动做市商模型，每笔交易收取 0.3% 手续费并留在池中归流动性提供者所有。
 *
 * @dev 设计要点：
 *      1. 交易对本身是一个 ERC-20（LP 代币），持有 LP 即代表按比例拥有池中两种资产；
 *      2. 不维护价格，只维护两种代币的储备量；价格由 reserve0 / reserve1 的比值决定；
 *      3. 首次注入流动性时永久锁定 1000 份 LP 到销毁地址，抬高“份额被全部赎回”的攻击成本；
 *      4. 每笔 swap 之后用“扣费后的余额乘积不得小于原储备乘积”校验，防止池子被套空；
 *      5. 所有资金入口加 ReentrancyGuard，并在转账后按实际余额重算储备，兼容手续费代币之外的标准 ERC-20。
 */
contract DexPair is ERC20, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice 手续费分子：1000 份中收 3 份，即 0.3%
    uint256 public constant FEE_NUMERATOR = 997;
    uint256 public constant FEE_DENOMINATOR = 1000;
    /// @notice 首次注入时永久锁定的最小流动性
    uint256 public constant MINIMUM_LIQUIDITY = 1000;
    /// @notice 锁定地址：没有人掌握其私钥，相当于销毁
    address public constant LOCKED = 0x000000000000000000000000000000000000dEaD;

    address public immutable factory;
    address public immutable token0;
    address public immutable token1;

    /// @notice 池中两种代币的储备量（按 token0 / token1 排序后的顺序）
    uint256 public reserve0;
    uint256 public reserve1;

    event Mint(address indexed sender, uint256 amount0, uint256 amount1);
    event Burn(address indexed sender, uint256 amount0, uint256 amount1, address indexed to);
    event Swap(
        address indexed sender,
        uint256 amount0In,
        uint256 amount1In,
        uint256 amount0Out,
        uint256 amount1Out,
        address indexed to
    );
    event Sync(uint256 reserve0, uint256 reserve1);

    error IdenticalAddresses();
    error ZeroAddress();
    error PairNotInitialized();
    error InsufficientLiquidity();
    error InsufficientInputAmount();
    error InsufficientOutputAmount();
    error InvalidTo();

    constructor(address _token0, address _token1) ERC20("StakeDAO LP", "SLP") {
        if (_token0 == address(0) || _token1 == address(0)) revert ZeroAddress();
        if (_token0 == _token1) revert IdenticalAddresses();
        factory = msg.sender;
        // 工厂已保证 token0 < token1，这里再校验一次，防止绕过工厂直接部署
        (token0, token1) = _token0 < _token1 ? (_token0, _token1) : (_token1, _token0);
    }

    // ------------------------------------------------------------------
    // 只读视图
    // ------------------------------------------------------------------

    /// @notice 一次返回两种代币的储备量，供路由与前端读取
    function getReserves() external view returns (uint256, uint256) {
        return (reserve0, reserve1);
    }

    // ------------------------------------------------------------------
    // 流动性与交易
    // ------------------------------------------------------------------

    /// @notice 注入流动性并铸造 LP 代币
    /// @dev 调用方需要先把两种代币转入本合约，再调用本函数；按“实际转入量”计入
    function mint(address to) external nonReentrant returns (uint256 liquidity) {
        if (to == address(0)) revert ZeroAddress();
        uint256 balance0 = IERC20(token0).balanceOf(address(this));
        uint256 balance1 = IERC20(token1).balanceOf(address(this));
        uint256 amount0 = balance0 - reserve0;
        uint256 amount1 = balance1 - reserve1;

        uint256 _totalSupply = totalSupply();
        if (_totalSupply == 0) {
            // 首次注入：几何平均数作为初始份额，并锁定最小流动性
            uint256 root = _sqrt(amount0 * amount1);
            if (root <= MINIMUM_LIQUIDITY) revert InsufficientLiquidity();
            unchecked {
                liquidity = root - MINIMUM_LIQUIDITY;
            }
            _mint(LOCKED, MINIMUM_LIQUIDITY);
        } else {
            if (reserve0 == 0 || reserve1 == 0) revert PairNotInitialized();
            // 按当前储备比例折算，取两种资产中更稀缺的那一边
            liquidity = _min(
                (amount0 * _totalSupply) / reserve0,
                (amount1 * _totalSupply) / reserve1
            );
        }
        if (liquidity == 0) revert InsufficientLiquidity();

        _mint(to, liquidity);
        _update(balance0, balance1);
        emit Mint(msg.sender, amount0, amount1);
    }

    /// @notice 销毁 LP 代币并按比例取回两种资产（包含累积的手续费收益）
    function burn(address to) external nonReentrant returns (uint256 amount0, uint256 amount1) {
        if (to == address(0)) revert ZeroAddress();
        uint256 liquidity = balanceOf(address(this));
        if (liquidity == 0) revert InsufficientLiquidity();

        uint256 _totalSupply = totalSupply();
        uint256 balance0 = IERC20(token0).balanceOf(address(this));
        uint256 balance1 = IERC20(token1).balanceOf(address(this));

        amount0 = (liquidity * balance0) / _totalSupply;
        amount1 = (liquidity * balance1) / _totalSupply;
        if (amount0 == 0 || amount1 == 0) revert InsufficientLiquidity();

        _burn(address(this), liquidity);
        IERC20(token0).safeTransfer(to, amount0);
        IERC20(token1).safeTransfer(to, amount1);

        balance0 = IERC20(token0).balanceOf(address(this));
        balance1 = IERC20(token1).balanceOf(address(this));
        _update(balance0, balance1);
        emit Burn(msg.sender, amount0, amount1, to);
    }

    /// @notice 用池子换出代币。输入代币需要先转入本合约，再调用 swap
    /// @param amount0Out 要换出的 token0 数量
    /// @param amount1Out 要换出的 token1 数量
    /// @param to 接收地址
    function swap(uint256 amount0Out, uint256 amount1Out, address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (to == token0 || to == token1) revert InvalidTo();
        if (amount0Out == 0 && amount1Out == 0) revert InsufficientOutputAmount();
        if (amount0Out >= reserve0 || amount1Out >= reserve1) revert InsufficientLiquidity();

        if (amount0Out > 0) IERC20(token0).safeTransfer(to, amount0Out);
        if (amount1Out > 0) IERC20(token1).safeTransfer(to, amount1Out);

        uint256 balance0 = IERC20(token0).balanceOf(address(this));
        uint256 balance1 = IERC20(token1).balanceOf(address(this));

        uint256 amount0In = balance0 > reserve0 - amount0Out ? balance0 - (reserve0 - amount0Out) : 0;
        uint256 amount1In = balance1 > reserve1 - amount1Out ? balance1 - (reserve1 - amount1Out) : 0;
        if (amount0In == 0 && amount1In == 0) revert InsufficientInputAmount();

        // 恒定乘积校验：把输入中的 0.3% 当作手续费扣除后，乘积不得小于原储备乘积
        uint256 balance0Adjusted = balance0 * FEE_DENOMINATOR - amount0In * (FEE_DENOMINATOR - FEE_NUMERATOR);
        uint256 balance1Adjusted = balance1 * FEE_DENOMINATOR - amount1In * (FEE_DENOMINATOR - FEE_NUMERATOR);
        if (
            balance0Adjusted * balance1Adjusted <
            reserve0 * reserve1 * FEE_DENOMINATOR * FEE_DENOMINATOR
        ) revert InsufficientInputAmount();

        _update(balance0, balance1);
        emit Swap(msg.sender, amount0In, amount1In, amount0Out, amount1Out, to);
    }

    /// @notice 强制把储备同步为当前余额（用于直接转入代币后对账）
    function sync() external nonReentrant {
        _update(IERC20(token0).balanceOf(address(this)), IERC20(token1).balanceOf(address(this)));
    }

    // ------------------------------------------------------------------
    // 内部工具
    // ------------------------------------------------------------------

    function _update(uint256 balance0, uint256 balance1) private {
        reserve0 = balance0;
        reserve1 = balance1;
        emit Sync(balance0, balance1);
    }

    /// @dev 整数平方根（Babylonian 方法），用在首次注入的几何平均数计算
    function _sqrt(uint256 y) private pure returns (uint256 z) {
        if (y > 3) {
            z = y;
            uint256 x = y / 2 + 1;
            while (x < z) {
                z = x;
                x = (y / x + x) / 2;
            }
        } else if (y != 0) {
            z = 1;
        }
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }
}
