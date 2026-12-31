# StakeDAO · 治理代币 + 质押挖矿 + 链上治理

一个完整可运行的 Web3 示例项目，全部合约基于 [OpenZeppelin Contracts](https://github.com/OpenZeppelin/openzeppelin-contracts)。

它把四件事串成了一条闭环：

1. **治理代币**：ERC-20 基础上叠加 `ERC20Votes`（投票权快照）与 `ERC20Permit`（无 gas 授权）；
2. **质押挖矿**：按份额与时间线性发放奖励，用 `rewardPerToken` 累积器实现 O(1) 结算；
3. **DEX 兑换**：恒定乘积 AMM（x·y=k），支持添加/移除流动性、滑点保护、0.3% 手续费留在池中；
4. **链上治理**：`Governor` + `TimelockController`，投票通过后延迟执行，最终由治理接管质押合约的所有权。

附带一个零构建步骤的网页 DApp，可以直接在浏览器里质押、领取、兑换、添加/移除流动性、创建提案、投票、排队与执行。

---

## 目录结构

```text
stake-dao/
├── contracts/
│   ├── GovToken.sol          # 治理代币：ERC20 + Permit + Votes + AccessControl + 总量上限
│   ├── StakingRewards.sol    # 质押挖矿：累积器模型、暂停、参数治理、误转代币回收
│   ├── ProjectGovernor.sol   # 治理合约：Governor + Settings/CountingSimple/Votes/QuorumFraction/TimelockControl
│   ├── DemoUSD.sol           # 演示用稳定币 dUSD：初始 500 万给部署者 + 每小时 1 万的水龙头
│   ├── dex/
│   │   ├── DexPair.sol       # 恒定乘积池（ERC-20 LP），0.3% 手续费，sqrt 初始份额，锁定最小流动性
│   │   ├── DexFactory.sol    # 任意两种 ERC-20 建池，同一对代币只对应一个池子
│   │   └── DexRouter.sol     # 添加/移除流动性、按路径兑换、报价、滑点与 deadline 校验
│   └── mocks/MockERC20.sol   # 仅测试用的普通 ERC-20
├── test/
│   ├── GovToken.test.js      # 12 个用例：铸造、上限、销毁、委托、快照、permit
│   ├── StakingRewards.test.js# 23 个用例：注入、质押、赎回、收益分配、暂停、参数
│   ├── Governance.test.js    #  8 个用例：参数、完整生命周期、否决、重复投票、接管所有权
│   └── Dex.test.js           # 16 个用例：建池、加/remove 流动性、兑换公式、滑点、多跳、水龙头
├── scripts/
│   ├── deploy.js             # 一键部署 + 角色接线 + 分配 + 注入奖励 + 导出前端配置
│   ├── seed-demo.js          # 演示数据：质押、创建提案、投票、DEX 兑换与流动性
│   ├── seed-history.js       # 生成 48 笔跨时间的演示成交，让 K 线图有走势可看
│   └── serve.js              # 零依赖静态服务器（前端用）
├── frontend/
│   ├── index.html            # 四个页签：质押 / 兑换 / 治理 / 演示工具
│   ├── styles.css
│   ├── app.js                # ethers v6 直连本地链，无打包步骤
│   ├── kline.js              # 零依赖 Canvas K 线图渲染器（蜡烛 + 成交量 + 十字线悬停）
│   ├── vendor/ethers.umd.min.js
│   └── deployments.json      # 由 deploy.js 自动生成（地址 + ABI + 参数）
├── ARCHITECTURE.md           # 架构、模块职责、权限矩阵、时序图
├── SECURITY.md               # 威胁模型、已实现防护、生产化清单
└── hardhat.config.js
```

---

## 快速开始

### 环境要求

- Node.js **22.x**（Hardhat 2.26 要求 ≥ 18；本项目在 22.19.0 上验证）
- 无需全局安装 Hardhat

```bash
npm install
```

### 1. 编译

```bash
npm run compile
```

产物：`GovToken` ≈ 8.5 KB、`StakingRewards` ≈ 4.8 KB、`ProjectGovernor` ≈ 17.2 KB，均在 24 KB 上限内。

### 2. 运行测试

```bash
npm test
```

共 59 个用例，包含质押奖励的数值验证、治理七态流转、否决路径与 `Ownable2Step` 接管，以及 DEX 的建池、流动性、兑换手续费、滑点保护、deadline、多跳兑换与水龙头冷却。

### 3. 启动本地链

```bash
npm run node
```

会输出 20 个已解锁账户与测试私钥，RPC 位于 `http://127.0.0.1:8545`（chainId 31337）。

### 4. 部署

另开一个终端：

```bash
npm run deploy:local
npm run seed:local
npm run seed:history   # 可选：生成 K 线演示走势
```

`deploy.js` 会完成：部署 GovToken、Timelock、Governor、StakingRewards，以及 DEX 的 DemoUSD / DexFactory / DexRouter / SDT-dUSD 交易对；把时间锁的提案/执行/取消权交给 Governor；给 5 个演示账户分配 SDT 并自我委托；注入 500 万 SDT 的 7 天奖励预算；以 1,000,000 SDT 对 1,000,000 dUSD 注入初始流动性；给演示账户各发 10 万 dUSD；最后把质押合约所有权以两步移交的方式挂到时间锁上。

`seed-demo.js` 会让账户 #1/#2 分别质押 10 万 / 5 万 SDT、创建第一个"接管质押合约所有权"的提案并投票，还会做几笔 SDT ↔ dUSD 兑换、让账户 #4 添加一组流动性，让兑换页一打开就有池子数据与历史。

### 5. 打开前端

```bash
npm run serve
```

访问 `http://127.0.0.1:8787`。

---

## 前端能做什么

- **连接方式**：直接读取本地链的 `eth_accounts`，用节点已解锁账户签名，不依赖 MetaMask；顶部下拉可切换 20 个账户。
- **质押页**：授权 → 质押 → 赎回 → 领取 → 一键退出；实时显示待领奖励、占池比例、每秒速率、本轮剩余时间。
- **兑换页**：顶部是 SDT/dUSD K 线图（纯 Canvas 绘制，1m/5m/15m/1h/1d 可切换，含成交量与悬停 OHLC 提示，数据来自链上 Swap 事件按成交价聚合）；下方显示池子储备、价格与我的 LP 份额；输入数量实时报价（含价格影响与手续费）、可切换滑点容忍与兑换方向；额度不足时先自动授权；支持按比例添加流动性、输入 LP 数量移除流动性并预览可取回的两种资产；dUSD 水龙头每小时可领 10,000。
- **治理页**：提案列表带状态徽章、票数、法定人数进度条；可投票、排队、执行；表单可自动生成"目标合约 + 方法 + 参数"的提案编码。
- **演示工具**：显示链上时间与区块高度；一键快进 10 分钟 / 1 小时 / 1 天，用于跨越投票延迟、投票期与时间锁延迟。

---

## 治理参数

| 参数 | 本项目取值 | 生产建议 |
| --- | --- | --- |
| 投票延迟 `votingDelay` | 300 秒 | 1~2 天（留出审阅时间） |
| 投票期 `votingPeriod` | 3600 秒 | 3~7 天 |
| 提案门槛 `proposalThreshold` | 0 SDT | 总供应量的 0.1%~1% |
| 法定人数 `quorum` | 总供应量 4% | 4%~10% |
| 时间锁延迟 `minDelay` | 600 秒 | 2~7 天（给用户退出窗口） |
| 奖励周期 `rewardsDuration` | 7 天 | 按排放计划设定 |

参数都可以由治理自己修改（`GovernorSettings` 与 `StakingRewards.setRewardsDuration`），不需要重新部署。

---

## 一些实现上的取舍

**治理时钟用时间戳而不是区块号。** `GovToken` 重写了 `clock()` 返回 `Time.timestamp()`，并声明 `CLOCK_MODE = "mode=timestamp"`。好处是治理参数用"天/小时"表达更直观，且在不同出块速度的链上行为一致；代价是快照按时间而不是按区块，极端情况下同一秒内的多次转账会共享一个检查点。

**质押会减少投票权。** 代币转入质押合约后，质押合约没有做委托，因此这部分投票权会暂时退出治理。这是有意保留的真实行为——如果希望"质押也能投票"，需要让质押合约实现委托逻辑（例如质押时把投票权委托给某个代表），这是一个产品决策而不是实现缺陷。

**所有权用两步移交。** `StakingRewards` 继承 `Ownable2Step`，部署者先 `transferOwnership(timelock)`，必须再由治理提案调用 `acceptOwnership()` 才算完成。这样即便部署者转错地址，对方也无法直接接管。本项目的第一个提案就是这个动作。

**奖励结算不遍历用户。** `notifyRewardAmount` 只更新 `rewardRate`、`lastUpdateTime`、`periodFinish` 与全局累积值；用户收益在 `stake` / `withdraw` / `getReward` 时按 `balance × (rewardPerToken − 用户快照)` 结算。因此无论有多少质押人，单次操作的 gas 都是常数。

---

## 已知限制

- 所有参数都是**演示值**，不适合直接上主网。
- 合约**未经审计**，仅用于学习与原型验证。
- 前端明文使用本地链的公开测试私钥（Hardhat 默认账户），**只能连本地链**；接入真实网络需要改成 MetaMask / WalletConnect，并通过 `window.ethereum` 走 `BrowserProvider`。
- `frontend/deployments.json` 由部署脚本覆盖写入，切换网络后需要重新部署生成。
- 本项目依赖 registry 上已审计的 `@openzeppelin/contracts@5.6.1`，编译目标 `evmVersion = cancun`。仓库里的 5.7.0 源码用了 Osaka 新指令 `clz`，无法编译到 cancun，因此没有直接引用本地 checkout。

---

## 本次部署地址（localhost:31337）

| 合约 | 地址 |
| --- | --- |
| GovToken | `0x5FbDB2315678afecb367f032d93F642f64180aa3` |
| TimelockController | `0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512` |
| ProjectGovernor | `0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0` |
| StakingRewards | `0xa513E6E4b8f2a923D98304ec87F64353C4D5C853` |
| DemoUSD | `0x959922bE3CAee4b8Cd9a407cc3ac1C251C2007B1` |
| DexFactory | `0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE` |
| DexRouter | `0x68B1D87F95878fE05B998F19b66F4baba5De1aed` |
| DexPair (SDT/dUSD) | `0x2b961E3959b79326A8e7F64Ef0d2d825707669b5` |

地址每次重启节点都会变化，以前端 `deployments.json` 为准。
