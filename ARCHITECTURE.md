# 架构说明

## 1. 整体结构

```mermaid
graph TB
    subgraph 治理层
        G[ProjectGovernor<br/>提案·投票·计票]
        T[TimelockController<br/>延迟执行·国库]
    end
    subgraph 资产层
        TK[GovToken<br/>ERC20+Permit+Votes]
        ST[StakingRewards<br/>质押与奖励]
    end
    subgraph 用户
        U[持有人 / 委托人]
        D[前端 DApp]
    end

    U -- 持有·委托·投票 --> TK
    U -- stake/withdraw/getReward --> ST
    D -- 读写 --> G
    D -- 读写 --> ST
    G -- 提案通过后调度 --> T
    T -- MINTER_ROLE --> TK
    T -- owner（两步移交后） --> ST
    ST -- 奖励发放 --> TK
```

四条依赖边是单向的，没有循环依赖：

| 边 | 含义 |
| --- | --- |
| Governor → Timelock | Governor 持有时间锁的 `PROPOSER` / `EXECUTOR` / `CANCELLER` 角色 |
| Timelock → GovToken | 时间锁持有 `MINTER_ROLE`，增发必须经过治理 |
| Timelock → StakingRewards | 所有权移交后，时间锁是唯一能改参数/暂停的地址 |
| StakingRewards → GovToken | 质押与奖励代币都是 SDT |

## 2. 合约职责

### GovToken

```solidity
contract GovToken is ERC20, ERC20Permit, ERC20Votes, AccessControl
```

| 父合约 | 提供的能力 |
| --- | --- |
| `ERC20` | 余额、转账、授权基础 |
| `ERC20Permit` | EIP-2612：链下签名完成 approve，用户不必先发一笔交易 |
| `ERC20Votes` | ERC-5805：投票权、委托、按时间点的历史快照 |
| `AccessControl` | 铸币角色 `MINTER_ROLE` 与管理员角色 |
| 自定义 | `MAX_SUPPLY = 1 亿`，`mint` 受上限约束，`burn` 销毁 |

关键重写：

```solidity
function clock() public view override returns (uint48) { return Time.timestamp(); }
function CLOCK_MODE() public pure override returns (string memory) { return "mode=timestamp"; }
function _update(address from, address to, uint256 value) internal override(ERC20, ERC20Votes)
function nonces(address owner) public view override(ERC20Permit, Nonces)
```

`_update` 是唯一的状态变更入口：转账、铸造、销毁都会经过它，ERC20Votes 在这里同步更新检查点，因此"余额变化"与"投票权变化"天然一致，不需要额外钩子。

### StakingRewards

奖励模型来自 Synthetix 的 `StakingRewards`，核心是四个状态量：

| 变量 | 作用 |
| --- | --- |
| `rewardRate` | 每秒发放多少奖励 |
| `lastUpdateTime` | 上次结算时间 |
| `periodFinish` | 本轮奖励结束时间 |
| `rewardPerTokenStored` | 每份质押累计已发放奖励（放大 1e18） |

用户侧只存两个数：`balanceOf` 与 `userRewardPerTokenPaid`（结算快照）。

```mermaid
sequenceDiagram
    participant U as 用户
    participant S as StakingRewards
    participant T as SDT

    U->>S: stake(amount)
    S->>S: rewardPerTokenStored = rewardPerToken()
    S->>S: lastUpdateTime = now
    S->>S: rewards[u] = earned(u)
    S->>S: userRewardPerTokenPaid[u] = rewardPerTokenStored
    S->>T: transferFrom(u, this, amount)
    S->>S: totalSupply += amount; balanceOf[u] += amount
```

`earned(u) = balanceOf[u] × (rewardPerToken() − userRewardPerTokenPaid[u]) / 1e18 + rewards[u]`

因为是"先结算再变更"，任何顺序的存入/取出都不会重复计酬；因为不遍历用户，成本与质押人数无关。

安全设计：

- `nonReentrant` 覆盖所有资金操作；
- `whenNotPaused` 只作用于 `stake`，暂停期间**仍然可以赎回和领奖**，避免管理权限变成冻结资产的工具；
- `recoverERC20` 显式禁止质押代币与奖励代币，防止"回收"变成挪用；
- `notifyRewardAmount` 在上一轮未结束时把剩余预算并入新一轮，避免奖励被吞。

### ProjectGovernor

由 1 个核心 + 5 个扩展组合：

| 组件 | 职责 |
| --- | --- |
| `Governor` | 提案、投票、计票的骨架与状态机 |
| `GovernorSettings` | 投票延迟/投票期/门槛可由治理修改 |
| `GovernorCountingSimple` | 赞成/反对/弃权三选一 |
| `GovernorVotes` | 投票权取自 `ERC20Votes` 的提案快照 |
| `GovernorVotesQuorumFraction` | 法定人数 = 总供应量 × 4% |
| `GovernorTimelockControl` | 执行必须经过时间锁排队与延迟 |

多处同名函数需要显式声明合并顺序（`votingDelay`、`votingPeriod`、`proposalThreshold`、`state`、`proposalNeedsQueuing` 以及 `_queueOperations`、`_executeOperations`、`_cancel`、`_executor`）。这是 Solidity 多继承的硬性要求，漏一个就编译失败——反过来说，编译器会帮你确认没有遗漏。

## 3. 提案状态机

```mermaid
stateDiagram-v2
    [*] --> Pending: propose()
    Pending --> Active: 投票延迟结束
    Pending --> Canceled: 提案人撤销
    Active --> Defeated: 未达法定人数 / 反对多于赞成
    Active --> Succeeded: 达到法定人数且赞成占多数
    Succeeded --> Queued: queue() 进入时间锁
    Queued --> Executed: 时间锁延迟结束 + execute()
    Queued --> Canceled: 治理取消
    Active --> Expired: 超过投票期仍未结束计票
    Executed --> [*]
```

前端通过 `governor.state(id)` 读取整数状态码，映射为中文徽章。

## 4. 权限矩阵

| 操作 | 部署者 | 时间锁 | Governor | 普通用户 |
| --- | --- | --- | --- | --- |
| `GovToken.mint` | ❌（未授予） | ✅ `MINTER_ROLE` | 通过提案 | ❌ |
| `GovToken.burn` | 自己的余额 | 自己的余额 | — | ✅ 自己的余额 |
| `StakingRewards.stake/withdraw/getReward` | ✅ | ✅ | — | ✅ |
| `StakingRewards.notifyRewardAmount` | ❌ | ✅（owner） | 通过提案 | ❌ |
| `StakingRewards.pause/unpause` | ❌ | ✅（owner） | 通过提案 | ❌ |
| `StakingRewards.setRewardsDuration` | ❌ | ✅（owner） | 通过提案 | ❌ |
| `Timelock.schedule/execute` | ❌ | — | ✅ `PROPOSER`/`EXECUTOR` | ❌ |

注意部署者在部署脚本最后主动放弃了 `TimelockController` 的管理员角色，因此即使掌握部署私钥，也无法绕过治理直接调度时间锁。

## 4.5 DEX 层

```mermaid
graph LR
    U[用户] --> R[DexRouter]
    R --> F[DexFactory]
    F --> P1[DexPair SDT/dUSD<br/>LP 代币 SLP]
    R -->|transferFrom + mint/swap/burn| P1
    P1 --- SDT[GovToken]
    P1 --- USD[DemoUSD]
```

| 合约 | 职责 | 关键设计 |
| --- | --- | --- |
| `DexPair` | 恒定乘积池 + LP 代币 | `x·y=k`；0.3% 手续费（997/1000）；首次注入 `LP = √(amount0·amount1) − 1000`，1000 份永久锁到 `0x…dEaD`；swap 后用扣费调整余额校验恒定乘积 |
| `DexFactory` | 建池与查询 | 按地址排序 token0/token1，同一对代币只会有一个池子；无权限门槛 |
| `DexRouter` | 用户入口 | `addLiquidity` 按储备比例自动调整实际用量；`removeLiquidity` 按份额取回两种资产（含手续费收益）；`swapExactTokensForTokens` 支持多跳路径 `[A,B,C]`，带 `amountOutMin` 滑点保护与 `deadline` |
| `DemoUSD` | 演示稳定币 | 部署者获得 500 万初始供应用于建池；任何地址每小时可从 `faucet()` 领 10,000 dUSD |

关键公式：

```text
getAmountOut(amountIn, reserveIn, reserveOut)
  = amountIn × 997 × reserveOut / (reserveIn × 1000 + amountIn × 997)
```

所有交易对路由调用都走 `transferFrom → 池子收到代币 → pair.swap/mint/burn` 的顺序，池子按“实际余额 − 储备”计算输入，因此兼容直接转账到池子的调用方（可配合 `sync()` 对账）。

注意点：

- `DexPair` 是独立部署的池子，`DexRouter` 不保存池子地址，每一步都通过 `DexFactory.getPair` 查询；
- `DexRouter` 的 `addLiquidity` 拆出了内部函数，避免 0.8.x 非 viaIR 编译时的 stack too deep；
- 前端报价直接调用 `DexRouter.getAmountsOut`，价格影响按“不计手续费与价格影响的公平输出”与“实际输出”的差额计算（数字里已包含 0.3% 手续费）。
- K 线数据来自链上 `DexPair` 的 `Swap` 事件：每笔成交的成交价 = 报价币数量 / 基础币数量（dUSD / SDT），按所选周期（1m/5m/15m/1h/1d）分桶聚合为 OHLC + 成交量（dUSD）；渲染由 `frontend/kline.js` 用 Canvas 2D 完成，不依赖图表库。

## 5. 部署顺序与原因

```mermaid
sequenceDiagram
    participant D as 部署者
    participant TK as GovToken
    participant TL as Timelock
    participant GV as Governor
    participant ST as Staking

    D->>TK: deploy(admin = D)
    D->>TL: deploy(minDelay, [], [], admin = D)
    D->>GV: deploy(TK, TL)
    D->>TL: grantRole(PROPOSER/EXECUTOR/CANCELLER, GV)
    D->>TK: grantRole(MINTER_ROLE, TL)
    D->>ST: deploy(owner = D, TK, TK)
    D->>TK: mint 给演示账户
    D->>TK: 各账户 delegate(self)
    D->>ST: approve + notifyRewardAmount(5,000,000)
    D->>TL: renounceRole(DEFAULT_ADMIN_ROLE, D)
    D->>ST: transferOwnership(TL)  // 只是 pending
    D->>F: new DexFactory()
    D->>R: new DexRouter(F)
    D->>F: createPair(SDT, DemoUSD)
    D->>R: addLiquidity(1M SDT, 1M dUSD)
```

DEX 部署在治理流程之外：工厂与路由无所有者，任何人都能建池与交易；dUSD 是演示资产，不属于治理范围。

Governor 的地址依赖 Timelock，Timelock 的角色又依赖 Governor，所以必须先部署 Timelock（用部署者当临时管理员），再用部署者把角色授予 Governor，最后放弃管理员身份。这个"引导期"是治理系统不可避免的一段中心化窗口，窗口越短越安全。

## 6. 前端与链的交互

- `deploy.js` 读取 `artifacts` 里的 ABI，连同地址、参数一起写入 `frontend/deployments.json`，前端不硬编码任何地址；
- 使用 ethers v6 的 `JsonRpcProvider` 直连 `http://127.0.0.1:8545`，通过 `eth_accounts` 拿到本地链已解锁账户，再由节点代签；
- 每 6 秒轮询一次余额与提案状态，写入 DOM 时使用文本节点或转义，避免提案描述里的 HTML 被执行。

**踩过的坑（值得记录）**：`ProposalCreated` 事件里有一个名为 `values` 的参数，而 ethers v6 的 `Result` 继承自 `Array`，`args.values` 会被 `Array.prototype.values()` 方法遮蔽，拿到的是函数而不是数组，导致 `queue()` 计算出的提案哈希与链上不一致，报 `GovernorNonexistentProposal`。解决方式是按位置取值（`args[3]`）。
