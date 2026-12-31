/* StakeDAO 前端逻辑：零构建步骤，直接调用本地链的 JSON-RPC */

const RPC_URL = "http://127.0.0.1:8545";
const REFRESH_MS = 6000;

const STATE_LABELS = ["待生效", "投票中", "已取消", "已否决", "已通过", "已排队", "已过期", "已执行"];
const STATE_CLASSES = ["pending", "active", "canceled", "defeated", "succeeded", "queued", "expired", "executed"];
const SUPPORT = { against: 0, for: 1, abstain: 2 };

/** 可被治理调用的方法清单，前端据此自动生成参数输入框 */
const ACTIONS = {
  StakingRewards: [
    { name: "acceptOwnership", label: "接受所有权（Ownable2Step 第二步）", params: [] },
    { name: "pause", label: "暂停质押", params: [] },
    { name: "unpause", label: "恢复质押", params: [] },
    {
      name: "setRewardsDuration",
      label: "修改奖励周期（需上一轮结束）",
      params: [{ name: "newDuration", type: "uint256", label: "新周期（秒）", unit: "seconds" }],
    },
  ],
  GovToken: [
    {
      name: "mint",
      label: "增发代币",
      params: [
        { name: "to", type: "address", label: "接收地址", unit: "address" },
        { name: "amount", type: "uint256", label: "数量", unit: "token" },
      ],
    },
    {
      name: "burn",
      label: "销毁代币",
      params: [{ name: "amount", type: "uint256", label: "数量", unit: "token" }],
    },
  ],
};

const $ = (id) => document.getElementById(id);

let provider;
let deployment;
let accounts = [];
let currentAccount = null;
let contracts = {};
let proposalCache = new Map();
let busy = false;

/** DEX 支持兑换的代币：符号 -> 部署配置里的合约名 */
const DEX_TOKENS = {
  SDT: { symbol: "SDT", contract: "GovToken" },
  dUSD: { symbol: "dUSD", contract: "DemoUSD" },
};
let dexQuote = null;
let dexQuoteSeq = 0;

/** K 线可切换的时间周期 */
const KLINE_INTERVALS = [
  { label: "1m", seconds: 60 },
  { label: "5m", seconds: 300 },
  { label: "15m", seconds: 900 },
  { label: "1h", seconds: 3600 },
  { label: "1d", seconds: 86400 },
];
let klineChart = null;
let klineInterval = 300;
let klineRefreshing = false;
let klineDirty = false;
let klineCache = { blockNumber: -1, pair: "", trades: [] };

/* ------------------------------------------------------------------ */
/* 工具函数                                                            */
/* ------------------------------------------------------------------ */

function fmt(value, digits = 2) {
  if (value === null || value === undefined) return "—";
  const text = ethers.formatUnits(value, 18);
  const num = Number(text);
  if (!Number.isFinite(num)) return text;
  if (num === 0) return "0";
  if (num < 0.01) return "<0.01";
  return num.toLocaleString("en-US", { maximumFractionDigits: digits });
}

function short(address) {
  return address ? `${address.slice(0, 6)}…${address.slice(-4)}` : "—";
}

function humanDuration(seconds) {
  if (seconds <= 0) return "已结束";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (d) return `${d} 天 ${h} 小时`;
  if (h) return `${h} 小时 ${m} 分`;
  return `${m} 分 ${s} 秒`;
}

function timestampToText(ts) {
  return new Date(Number(ts) * 1000).toLocaleString("zh-CN", { hour12: false });
}

function toast(message, kind = "") {
  const el = $("toast");
  el.textContent = message;
  el.className = `toast show ${kind}`.trim();
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    el.className = "toast";
  }, 4200);
}

function humanError(error) {
  const raw = error?.shortMessage || error?.reason || error?.message || String(error);
  if (raw.includes("OwnableUnauthorizedAccount")) return "调用者没有权限：该操作已归治理时间锁所有";
  if (raw.includes("EnforcedPause")) return "合约处于暂停状态";
  if (raw.includes("NothingToClaim")) return "当前没有可领取的奖励";
  if (raw.includes("GovernorAlreadyCastVote")) return "该账户已经投过票了";
  if (raw.includes("GovernorUnexpectedProposalState")) return "提案状态不允许该操作";
  if (raw.includes("InsufficientOutputAmount")) return "输出低于滑点保护下限，请调高滑点或减少数量";
  if (raw.includes("InsufficientAAmount") || raw.includes("InsufficientBAmount")) return "可用数量不足或低于最小要求";
  if (raw.includes("Expired")) return "交易已过期，请重试";
  if (raw.includes("PairNotFound")) return "该代币对尚未创建流动性池";
  if (raw.includes("FaucetCooldown")) return "水龙头还在冷却中，请稍后再试";
  if (raw.includes("insufficient funds")) return "账户余额不足以支付 gas";
  return raw.length > 160 ? `${raw.slice(0, 157)}…` : raw;
}

function setBusy(value) {
  busy = value;
  document.querySelectorAll("button").forEach((btn) => {
    if (btn.dataset.keepEnabled === "true") return;
    btn.disabled = value || btn.dataset.disabledForAccount === "true";
  });
}

async function sendTx(factory, successMessage) {
  if (busy) return;
  try {
    setBusy(true);
    const tx = await factory();
    toast("交易已发送，等待打包…");
    await tx.wait();
    toast(successMessage, "ok");
    await refresh();
  } catch (error) {
    console.error(error);
    toast(humanError(error), "error");
  } finally {
    setBusy(false);
    await refresh();
  }
}

/* ------------------------------------------------------------------ */
/* 初始化                                                              */
/* ------------------------------------------------------------------ */

async function init() {
  deployment = await (await fetch("./deployments.json", { cache: "no-store" })).json();
  provider = new ethers.JsonRpcProvider(RPC_URL, deployment.chainId, { staticNetwork: true });

  contracts = Object.fromEntries(
    Object.entries(deployment.contracts).map(([name, config]) => [
      name,
      new ethers.Contract(config.address, config.abi, provider),
    ]),
  );

  try {
    accounts = await provider.send("eth_accounts", []);
  } catch (error) {
    $("chainBadge").textContent = "未连接本地链";
    toast("无法连接 127.0.0.1:8545，请先运行 npx hardhat node", "error");
    return;
  }

  $("chainBadge").textContent = `${deployment.network} · ${deployment.chainId}`;
  renderAccountOptions();
  setupTabs();
  setupProposalForm();
  setupHandlers();
  setupDex();
  renderAddresses();

  await selectAccount(accounts[0]);
  setInterval(() => refresh().catch(() => {}), REFRESH_MS);
}

function renderAccountOptions() {
  const select = $("accountSelect");
  select.innerHTML = "";
  accounts.forEach((address, index) => {
    const option = document.createElement("option");
    option.value = address;
    option.textContent = `账户 #${index} · ${short(address)}`;
    select.appendChild(option);
  });
}

async function selectAccount(address) {
  currentAccount = address;
  $("accountAddr").textContent = short(address);
  $("accountSelect").value = address;
  await refresh();
}

function setupTabs() {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
      tab.classList.add("active");
      document.querySelectorAll(".panel").forEach((panel) => panel.classList.add("hidden"));
      $(`panel-${tab.dataset.tab}`).classList.remove("hidden");
      if (tab.dataset.tab === "governance") refreshProposals().catch(() => {});
      if (tab.dataset.tab === "dex") refreshDex().catch(() => {});
    });
  });
}

function renderAddresses() {
  const labels = {
    GovToken: "治理代币",
    StakingRewards: "质押合约",
    ProjectGovernor: "治理合约",
    TimelockController: "时间锁",
    DemoUSD: "演示稳定币 dUSD",
    DexFactory: "DEX 工厂",
    DexRouter: "DEX 路由",
    DexPair: "SDT/dUSD 交易对（LP）",
  };
  $("addressList").innerHTML = Object.entries(deployment.contracts)
    .map(
      ([name, config]) => `
      <div>
        <span>${labels[name] || name}</span>
        <code>${config.address}</code>
      </div>`,
    )
    .join("");
}

/* ------------------------------------------------------------------ */
/* 数据刷新                                                            */
/* ------------------------------------------------------------------ */

async function refresh() {
  if (!currentAccount) return;

  const token = contracts.GovToken;
  const staking = contracts.StakingRewards;

  const [balance, votes, staked, earned, totalStaked, remaining, rewardRate, periodFinish, allowance, block] =
    await Promise.all([
      token.balanceOf(currentAccount),
      token.getVotes(currentAccount),
      staking.balanceOf(currentAccount),
      staking.earned(currentAccount),
      staking.totalSupply(),
      staking.remainingRewards(),
      staking.rewardRate(),
      staking.periodFinish(),
      token.allowance(currentAccount, deployment.contracts.StakingRewards.address),
      provider.getBlock("latest"),
    ]);

  const now = Number(block.timestamp);
  const finish = Number(periodFinish);

  $("statBalance").textContent = fmt(balance);
  $("statVotes").textContent = fmt(votes);
  $("statStaked").textContent = fmt(staked);
  $("statEarned").textContent = fmt(earned);
  $("statTotal").textContent = fmt(totalStaked);
  $("statRemaining").textContent = fmt(remaining);

  $("earnedValue").textContent = `${fmt(earned, 4)} SDT`;
  $("stakedValue").textContent = `${fmt(staked, 4)} SDT`;
  $("shareValue").textContent =
    totalStaked > 0n ? `${((Number(staked) / Number(totalStaked)) * 100).toFixed(2)} %` : "0 %";
  $("rateValue").textContent = `${fmt(rewardRate * 86400n, 2)} SDT / 天`;
  $("periodValue").textContent = now >= finish ? "本轮已结束" : humanDuration(finish - now);
  $("remainingValue").textContent = `${fmt(remaining, 2)} SDT`;
  $("allowanceText").textContent = fmt(allowance, 4);

  $("chainTime").textContent = timestampToText(block.timestamp);
  $("blockNumber").textContent = `#${block.number.toLocaleString()}`;
  $("govParams").textContent = `${Number(deployment.params.votingDelay)} 秒 / ${Number(
    deployment.params.votingPeriod,
  )} 秒`;
  $("timelockDelay").textContent = humanDuration(Number(deployment.params.minDelay));

  if (!$("panel-governance").classList.contains("hidden")) {
    await refreshProposals();
  }
  if (contracts.DexPair) {
    await refreshDex();
  }
}

/* ------------------------------------------------------------------ */
/* 质押操作                                                            */
/* ------------------------------------------------------------------ */

function amountValue(inputId) {
  const raw = $(inputId).value.trim();
  if (!raw || Number(raw) <= 0) {
    toast("请输入大于 0 的数量", "error");
    return null;
  }
  try {
    return ethers.parseUnits(raw, 18);
  } catch {
    toast("数量格式不正确", "error");
    return null;
  }
}

function setupHandlers() {
  $("accountSelect").addEventListener("change", (event) => selectAccount(event.target.value));

  $("maxBtn").addEventListener("click", async () => {
    const balance = await contracts.GovToken.balanceOf(currentAccount);
    $("stakeAmount").value = ethers.formatUnits(balance, 18);
  });

  $("maxWithdrawBtn").addEventListener("click", () => {
    contracts.StakingRewards.balanceOf(currentAccount).then((value) => {
      $("withdrawAmount").value = ethers.formatUnits(value, 18);
    });
  });

  $("approveBtn").addEventListener("click", async () => {
    const amount = amountValue("stakeAmount");
    if (!amount) return;
    const signer = await provider.getSigner(currentAccount);
    await sendTx(
      () => contracts.GovToken.connect(signer).approve(deployment.contracts.StakingRewards.address, amount),
      "授权成功",
    );
  });

  $("stakeBtn").addEventListener("click", async () => {
    const amount = amountValue("stakeAmount");
    if (!amount) return;
    const signer = await provider.getSigner(currentAccount);
    await sendTx(() => contracts.StakingRewards.connect(signer).stake(amount), "质押成功");
  });

  $("withdrawBtn").addEventListener("click", async () => {
    const amount = amountValue("withdrawAmount");
    if (!amount) return;
    const signer = await provider.getSigner(currentAccount);
    await sendTx(() => contracts.StakingRewards.connect(signer).withdraw(amount), "赎回成功");
  });

  $("exitBtn").addEventListener("click", async () => {
    const signer = await provider.getSigner(currentAccount);
    await sendTx(() => contracts.StakingRewards.connect(signer).exit(), "已退出并领取奖励");
  });

  $("claimBtn").addEventListener("click", async () => {
    const signer = await provider.getSigner(currentAccount);
    await sendTx(() => contracts.StakingRewards.connect(signer).getReward(), "奖励已领取");
  });

  $("proposeBtn").addEventListener("click", createProposal);

  document.querySelectorAll("[data-advance]").forEach((button) => {
    button.addEventListener("click", async () => {
      const seconds = Number(button.dataset.advance);
      await provider.send("evm_increaseTime", [seconds]);
      await provider.send("evm_mine", []);
      toast(`链上时间已快进 ${humanDuration(seconds)}`, "ok");
      await refresh();
    });
  });

  $("proposalList").addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const { action, id } = button.dataset;
    const cached = proposalCache.get(id);
    if (!cached) return;
    const signer = await provider.getSigner(currentAccount);
    const governor = contracts.ProjectGovernor.connect(signer);

    if (action === "for" || action === "against" || action === "abstain") {
      await sendTx(() => governor.castVote(id, SUPPORT[action]), "投票成功");
      return;
    }
    if (action === "queue") {
      await sendTx(
        () => governor.queue(cached.targets, cached.values, cached.calldatas, cached.descriptionHash),
        "提案已进入时间锁队列",
      );
      return;
    }
    if (action === "execute") {
      await sendTx(
        () => governor.execute(cached.targets, cached.values, cached.calldatas, cached.descriptionHash),
        "提案已执行",
      );
    }
  });
}

/* ------------------------------------------------------------------ */
/* DEX 兑换与流动性                                                    */
/* ------------------------------------------------------------------ */

function dexToken(symbol) {
  const meta = DEX_TOKENS[symbol];
  const config = deployment.contracts[meta.contract];
  return {
    symbol,
    address: config.address,
    contract: contracts[meta.contract],
  };
}

function otherDexSymbol(symbol) {
  return symbol === "SDT" ? "dUSD" : "SDT";
}

function chainDeadline(seconds = 600) {
  return provider.getBlock("latest").then((block) => BigInt(block.timestamp) + BigInt(seconds));
}

function setupDex() {
  if (!contracts.DexRouter || !contracts.DexPair) return;
  const from = $("dexFrom");
  const to = $("dexTo");
  const options = Object.keys(DEX_TOKENS)
    .map((symbol) => `<option value="${symbol}">${symbol}</option>`)
    .join("");
  from.innerHTML = options;
  to.innerHTML = options;
  from.value = "SDT";
  to.value = "dUSD";

  from.addEventListener("change", () => {
    if (from.value === to.value) to.value = otherDexSymbol(from.value);
    updateDexQuote();
    refreshDex();
  });
  to.addEventListener("change", () => {
    if (from.value === to.value) from.value = otherDexSymbol(to.value);
    updateDexQuote();
    refreshDex();
  });
  $("dexAmountIn").addEventListener("input", updateDexQuote);
  $("dexSlippage").addEventListener("change", () => updateDexQuote());
  $("dexFlipBtn").addEventListener("click", () => {
    const fromValue = from.value;
    from.value = to.value;
    to.value = fromValue;
    $("dexAmountIn").value = "";
    updateDexQuote();
    refreshDex();
  });
  $("dexMaxBtn").addEventListener("click", async () => {
    const token = dexToken(from.value);
    const balance = await token.contract.balanceOf(currentAccount);
    $("dexAmountIn").value = ethers.formatUnits(balance, 18);
    updateDexQuote();
  });

  $("dexApproveBtn").addEventListener("click", dexApprove);
  $("dexSwapBtn").addEventListener("click", dexSwap);
  $("dexAddBtn").addEventListener("click", dexAddLiquidity);
  $("dexRemoveBtn").addEventListener("click", dexRemoveLiquidity);
  $("dexRemoveLp").addEventListener("input", updateDexRemovePreview);
  $("dexRemoveMaxBtn").addEventListener("click", async () => {
    const lp = await contracts.DexPair.balanceOf(currentAccount);
    $("dexRemoveLp").value = ethers.formatUnits(lp, 18);
    updateDexRemovePreview();
  });
  $("dexFaucetBtn").addEventListener("click", async () => {
    const signer = await provider.getSigner(currentAccount);
    await sendTx(() => contracts.DemoUSD.connect(signer).faucet(), "已领取 10,000 dUSD");
  });

  setupKline();
}

/* ------------------------------------------------------------------ */
/* K 线图                                                              */
/* ------------------------------------------------------------------ */

function setupKline() {
  const canvas = $("klineCanvas");
  if (!canvas || typeof KlineChart === "undefined") return;
  klineChart = new KlineChart(canvas, {
    intervalSeconds: klineInterval,
    onHover: showKlineTooltip,
  });

  const container = $("klineIntervals");
  container.innerHTML = KLINE_INTERVALS.map(
    (item) =>
      `<button class="kline-interval${item.seconds === klineInterval ? " active" : ""}" data-seconds="${item.seconds}">${item.label}</button>`,
  ).join("");
  container.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-seconds]");
    if (!button) return;
    klineInterval = Number(button.dataset.seconds);
    container.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === button));
    updateKline().catch(() => {});
  });
}

/** 从 Swap 事件还原每笔成交的成交价（dUSD / SDT）与成交量（dUSD） */
function priceFromSwap(args, sdtIsToken0) {
  const in0 = args.amount0In;
  const in1 = args.amount1In;
  const out0 = args.amount0Out;
  const out1 = args.amount1Out;
  const baseIn = sdtIsToken0 ? in0 : in1;
  const baseOut = sdtIsToken0 ? out0 : out1;
  const quoteIn = sdtIsToken0 ? in1 : in0;
  const quoteOut = sdtIsToken0 ? out1 : out0;
  const baseAmount = baseIn > baseOut ? baseIn - baseOut : baseOut - baseIn;
  const quoteAmount = quoteIn > quoteOut ? quoteIn - quoteOut : quoteOut - quoteIn;
  if (baseAmount <= 0n) return null;
  return {
    price: Number(quoteAmount) / Number(baseAmount),
    volume: Number(ethers.formatUnits(quoteAmount, 18)),
  };
}

async function fetchSwapTrades() {
  const pair = contracts.DexPair;
  const pairAddress = deployment.contracts.DexPair.address;
  const latestBlock = await provider.getBlockNumber();
  if (klineCache.blockNumber === latestBlock && klineCache.pair === pairAddress) {
    return klineCache.trades;
  }

  const [token0, logs] = await Promise.all([
    pair.token0(),
    pair.queryFilter(pair.filters.Swap(), 0, "latest"),
  ]);
  const sdtIsToken0 = token0.toLowerCase() === deployment.contracts.GovToken.address.toLowerCase();
  const blockNumbers = [...new Set(logs.map((log) => log.blockNumber))];
  const blocks = await Promise.all(blockNumbers.map((number) => provider.getBlock(number)));
  const timeByBlock = new Map(blockNumbers.map((number, index) => [number, Number(blocks[index].timestamp)]));

  const trades = [];
  for (const log of logs) {
    const parsed = priceFromSwap(log.args, sdtIsToken0);
    if (!parsed) continue;
    trades.push({
      time: timeByBlock.get(log.blockNumber),
      price: parsed.price,
      volume: parsed.volume,
    });
  }
  trades.sort((a, b) => a.time - b.time);

  klineCache = { blockNumber: latestBlock, pair: pairAddress, trades };
  return trades;
}

/** 把成交按时间分桶，得到每根蜡烛的开高低收与成交量 */
function buildCandles(trades, intervalSeconds) {
  const buckets = new Map();
  for (const trade of trades) {
    const bucket = Math.floor(trade.time / intervalSeconds) * intervalSeconds;
    const candle = buckets.get(bucket);
    if (!candle) {
      buckets.set(bucket, {
        time: bucket,
        open: trade.price,
        high: trade.price,
        low: trade.price,
        close: trade.price,
        volume: trade.volume,
        trades: 1,
      });
    } else {
      if (trade.price > candle.high) candle.high = trade.price;
      if (trade.price < candle.low) candle.low = trade.price;
      candle.close = trade.price;
      candle.volume += trade.volume;
      candle.trades += 1;
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time).slice(-240);
}

function formatKlineTime(ts) {
  return new Date(ts * 1000).toLocaleString("zh-CN", { hour12: false });
}

function updateKlineHeader(candles) {
  const lastEl = $("klineLast");
  const changeEl = $("klineChange");
  if (!candles.length) {
    lastEl.textContent = "—";
    changeEl.textContent = "—";
    changeEl.className = "";
    return;
  }
  const last = candles[candles.length - 1];
  const prev = candles.length > 1 ? candles[candles.length - 2] : null;
  const base = prev ? prev.close : last.open;
  const change = base > 0 ? (last.close - base) / base : 0;
  const up = change >= 0;
  lastEl.textContent = `${last.close.toFixed(4)} dUSD`;
  lastEl.className = up ? "up" : "down";
  changeEl.textContent = `${up ? "+" : ""}${(change * 100).toFixed(2)}%`;
  changeEl.className = up ? "up" : "down";
}

function showKlineTooltip(candle, index, pos) {
  const tip = $("klineTooltip");
  const info = $("klineInfo");
  if (!candle) {
    tip.classList.remove("show");
    info.textContent = "移动鼠标查看单根 K 线详情";
    return;
  }
  const up = candle.close >= candle.open;
  const cls = up ? "up" : "down";
  tip.innerHTML = `
    <div class="kt-time">${formatKlineTime(candle.time)}</div>
    <div><span>开</span><b class="${cls}">${candle.open.toFixed(6)}</b></div>
    <div><span>高</span><b class="${cls}">${candle.high.toFixed(6)}</b></div>
    <div><span>低</span><b class="${cls}">${candle.low.toFixed(6)}</b></div>
    <div><span>收</span><b class="${cls}">${candle.close.toFixed(6)}</b></div>
    <div><span>成交量</span><b>${candle.volume.toLocaleString("en-US", { maximumFractionDigits: 2 })} dUSD</b></div>`;
  tip.classList.add("show");
  const wrap = tip.parentElement;
  const maxLeft = Math.max(0, wrap.clientWidth - tip.offsetWidth - 8);
  tip.style.left = `${Math.max(8, Math.min(maxLeft, pos.x + 16))}px`;
  tip.style.top = `${Math.max(8, Math.min(wrap.clientHeight - tip.offsetHeight - 8, pos.y - 70))}px`;
  info.textContent = `${formatKlineTime(candle.time)} · 开 ${candle.open.toFixed(4)} 高 ${candle.high.toFixed(4)} 低 ${candle.low.toFixed(4)} 收 ${candle.close.toFixed(4)} · 成交 ${candle.trades} 笔`;
}

async function updateKline() {
  if (!contracts.DexPair || !klineChart) return;
  if (klineRefreshing) {
    klineDirty = true;
    return;
  }
  klineRefreshing = true;
  try {
    const trades = await fetchSwapTrades();
    const candles = buildCandles(trades, klineInterval);
    klineChart.setData(candles, klineInterval);
    updateKlineHeader(candles);
  } catch (error) {
    console.warn("K 线数据加载失败", error);
  } finally {
    klineRefreshing = false;
    if (klineDirty) {
      klineDirty = false;
      updateKline().catch(() => {});
    }
  }
}

/** 不足时先发一笔无限授权；返回是否真的发起了授权交易 */
async function ensureDexAllowance(tokenContract, spender, amount) {
  const allowance = await tokenContract.allowance(currentAccount, spender);
  if (allowance >= amount) return false;
  const signer = await provider.getSigner(currentAccount);
  toast("授权额度不足，先发送授权交易…");
  const tx = await tokenContract.connect(signer).approve(spender, ethers.MaxUint256);
  await tx.wait();
  return true;
}

async function dexApprove() {
  if (busy) return;
  const token = dexToken($("dexFrom").value);
  const raw = $("dexAmountIn").value.trim();
  if (!raw || Number(raw) <= 0) {
    toast("请先输入兑换数量", "error");
    return;
  }
  const signer = await provider.getSigner(currentAccount);
  await sendTx(
    () => token.contract.connect(signer).approve(deployment.contracts.DexRouter.address, ethers.MaxUint256),
    `${token.symbol} 授权成功`,
  );
  await updateDexQuote();
}

function currentSlippageBps() {
  return BigInt(Math.round(Number($("dexSlippage").value) * 100));
}

function applySlippage(amountOut) {
  const bps = currentSlippageBps();
  return (amountOut * (10000n - bps)) / 10000n;
}

/** 读取池子储备并按 SDT/dUSD 符号排列 */
async function dexReserves() {
  const pair = contracts.DexPair;
  const [r0, r1, token0] = await Promise.all([pair.reserve0(), pair.reserve1(), pair.token0()]);
  const sdtAddress = deployment.contracts.GovToken.address.toLowerCase();
  const sdtFirst = token0.toLowerCase() === sdtAddress;
  return {
    SDT: sdtFirst ? r0 : r1,
    dUSD: sdtFirst ? r1 : r0,
  };
}

async function updateDexQuote() {
  if (!contracts.DexRouter) return;
  const seq = ++dexQuoteSeq;
  const from = dexToken($("dexFrom").value);
  const to = dexToken($("dexTo").value);
  const raw = $("dexAmountIn").value.trim();

  const reset = () => {
    dexQuote = null;
    $("dexAmountOut").value = "";
    $("dexRate").textContent = "—";
    $("dexPriceImpact").textContent = "—";
    $("dexMinOut").textContent = "—";
  };

  if (!raw || Number(raw) <= 0) {
    reset();
    return;
  }
  let amountIn;
  try {
    amountIn = ethers.parseUnits(raw, 18);
  } catch {
    reset();
    return;
  }

  try {
    const [amounts, reserves] = await Promise.all([
      contracts.DexRouter.getAmountsOut(amountIn, [from.address, to.address]),
      dexReserves(),
    ]);
    if (seq !== dexQuoteSeq) return;
    const amountOut = amounts[amounts.length - 1];
    const reserveIn = reserves[from.symbol];
    const reserveOut = reserves[to.symbol];
    // 不计价格影响的“公平”输出 = 输入 × 对手方储备 / 本方储备
    const spotOut = reserveIn > 0n ? (amountIn * reserveOut) / reserveIn : 0n;
    const impactBps = spotOut > 0n ? Number(((spotOut - amountOut) * 10000n) / spotOut) / 100 : 0;
    const minOut = applySlippage(amountOut);
    const rate = Number(ethers.formatUnits(amountOut, 18)) / Number(ethers.formatUnits(amountIn, 18));

    dexQuote = { amountIn, amountOut, minOut, from, to, rate, impactBps };
    $("dexAmountOut").value = fmt(amountOut, 6);
    $("dexRate").textContent = `1 ${from.symbol} ≈ ${Number.isFinite(rate) ? rate.toFixed(6) : "—"} ${to.symbol}`;
    $("dexPriceImpact").textContent = `${impactBps.toFixed(2)} %`;
    $("dexPriceImpact").style.color = impactBps > 5 ? "var(--danger)" : impactBps > 1 ? "var(--warn)" : "var(--accent)";
    $("dexMinOut").textContent = `${fmt(minOut, 6)} ${to.symbol}`;
  } catch (error) {
    if (seq !== dexQuoteSeq) return;
    reset();
  }
}

async function refreshDex() {
  if (!contracts.DexPair) return;
  const pair = contracts.DexPair;
  const [r0, r1, token0, totalSupply, myLp] = await Promise.all([
    pair.reserve0(),
    pair.reserve1(),
    pair.token0(),
    pair.totalSupply(),
    pair.balanceOf(currentAccount),
  ]);
  const sdtFirst = token0.toLowerCase() === deployment.contracts.GovToken.address.toLowerCase();
  const sdtReserve = sdtFirst ? r0 : r1;
  const usdReserve = sdtFirst ? r1 : r0;

  $("dexReserveSdt").textContent = `${fmt(sdtReserve)} SDT`;
  $("dexReserveUsd").textContent = `${fmt(usdReserve)} dUSD`;
  const price = sdtReserve > 0n ? Number(ethers.formatUnits(usdReserve, 18)) / Number(ethers.formatUnits(sdtReserve, 18)) : 0;
  $("dexPrice").textContent = `1 SDT = ${price.toFixed(4)} dUSD`;
  $("dexMyLp").textContent = `${fmt(myLp, 6)} SLP`;
  $("dexLpShare").textContent = totalSupply > 0n ? `${((Number(myLp) / Number(totalSupply)) * 100).toFixed(4)} %` : "0 %";

  // 兑换两侧的代币余额
  const from = dexToken($("dexFrom").value);
  const to = dexToken($("dexTo").value);
  const [fromBalance, toBalance, allowance] = await Promise.all([
    from.contract.balanceOf(currentAccount),
    to.contract.balanceOf(currentAccount),
    from.contract.allowance(currentAccount, deployment.contracts.DexRouter.address),
  ]);
  $("dexFromBalance").textContent = `${fmt(fromBalance, 4)} ${from.symbol}`;
  $("dexToBalance").textContent = `${fmt(toBalance, 4)} ${to.symbol}`;
  $("dexAllowanceText").textContent =
    allowance >= ethers.MaxUint256 / 2n
      ? `已授权额度：无限（${from.symbol}）`
      : `已授权额度：${fmt(allowance, 4)} ${from.symbol}`;

  updateDexRemovePreview();
  updateKline().catch(() => {});
}

function updateDexRemovePreview() {
  if (!contracts.DexPair) return;
  const raw = $("dexRemoveLp").value.trim();
  if (!raw || Number(raw) <= 0) {
    $("dexRemovePreview").textContent = "输入 LP 数量后按池子占比取回两种代币（含手续费收益）";
    return;
  }
  Promise.all([
    contracts.DexPair.totalSupply(),
    contracts.DexPair.reserve0(),
    contracts.DexPair.reserve1(),
    contracts.DexPair.token0(),
  ])
    .then(([totalSupply, r0, r1, token0]) => {
      let lp;
      try {
        lp = ethers.parseUnits(raw, 18);
      } catch {
        return;
      }
      if (totalSupply === 0n) return;
      const sdtFirst = token0.toLowerCase() === deployment.contracts.GovToken.address.toLowerCase();
      const sdtReserve = sdtFirst ? r0 : r1;
      const usdReserve = sdtFirst ? r1 : r0;
      const sdtOut = (lp * sdtReserve) / totalSupply;
      const usdOut = (lp * usdReserve) / totalSupply;
      $("dexRemovePreview").textContent = `预计取回 ${fmt(sdtOut, 4)} SDT + ${fmt(usdOut, 4)} dUSD`;
    })
    .catch(() => {});
}

async function dexSwap() {
  if (busy) return;
  const from = dexToken($("dexFrom").value);
  const to = dexToken($("dexTo").value);
  const amountIn = amountValue("dexAmountIn");
  if (!amountIn) return;

  try {
    setBusy(true);
    const routerAddress = deployment.contracts.DexRouter.address;
    await ensureDexAllowance(from.contract, routerAddress, amountIn);
    const router = contracts.DexRouter.connect(await provider.getSigner(currentAccount));
    const amounts = await router.getAmountsOut(amountIn, [from.address, to.address]);
    const minOut = applySlippage(amounts[amounts.length - 1]);
    const deadline = await chainDeadline();
    toast("兑换交易已发送…");
    const tx = await router.swapExactTokensForTokens(
      amountIn,
      minOut,
      [from.address, to.address],
      currentAccount,
      deadline,
    );
    await tx.wait();
    toast(`兑换成功：${fmt(amounts[amounts.length - 1], 4)} ${to.symbol}`, "ok");
    $("dexAmountIn").value = "";
  } catch (error) {
    console.error(error);
    toast(humanError(error), "error");
  } finally {
    setBusy(false);
    await refresh();
  }
}

async function dexAddLiquidity() {
  if (busy) return;
  const sdt = dexToken("SDT");
  const usd = dexToken("dUSD");
  const amountSdt = amountValue("dexAddSdt");
  const amountUsd = amountValue("dexAddUsd");
  if (!amountSdt || !amountUsd) return;

  try {
    setBusy(true);
    const routerAddress = deployment.contracts.DexRouter.address;
    await ensureDexAllowance(sdt.contract, routerAddress, amountSdt);
    await ensureDexAllowance(usd.contract, routerAddress, amountUsd);
    const router = contracts.DexRouter.connect(await provider.getSigner(currentAccount));
    const deadline = await chainDeadline();
    toast("添加流动性交易已发送…");
    const tx = await router.addLiquidity(
      sdt.address,
      usd.address,
      amountSdt,
      amountUsd,
      0,
      0,
      currentAccount,
      deadline,
    );
    await tx.wait();
    toast("流动性添加成功，已获得 LP 代币", "ok");
    $("dexAddSdt").value = "";
    $("dexAddUsd").value = "";
  } catch (error) {
    console.error(error);
    toast(humanError(error), "error");
  } finally {
    setBusy(false);
    await refresh();
  }
}

async function dexRemoveLiquidity() {
  if (busy) return;
  const liquidity = amountValue("dexRemoveLp");
  if (!liquidity) return;
  const sdt = dexToken("SDT");
  const usd = dexToken("dUSD");

  try {
    setBusy(true);
    const routerAddress = deployment.contracts.DexRouter.address;
    await ensureDexAllowance(contracts.DexPair, routerAddress, liquidity);
    const router = contracts.DexRouter.connect(await provider.getSigner(currentAccount));
    const deadline = await chainDeadline();
    toast("移除流动性交易已发送…");
    const tx = await router.removeLiquidity(
      sdt.address,
      usd.address,
      liquidity,
      0,
      0,
      currentAccount,
      deadline,
    );
    await tx.wait();
    toast("已移除流动性并取回两种代币", "ok");
    $("dexRemoveLp").value = "";
  } catch (error) {
    console.error(error);
    toast(humanError(error), "error");
  } finally {
    setBusy(false);
    await refresh();
  }
}

/* ------------------------------------------------------------------ */
/* 提案                                                                */
/* ------------------------------------------------------------------ */

function setupProposalForm() {
  const targetSelect = $("proposalTarget");
  targetSelect.innerHTML = Object.keys(ACTIONS)
    .map((name) => `<option value="${name}">${name}</option>`)
    .join("");

  targetSelect.addEventListener("change", () => renderActions());
  $("proposalAction").addEventListener("change", () => renderParams());
  renderActions();
}

function currentAction() {
  const target = $("proposalTarget").value;
  const actionName = $("proposalAction").value;
  return ACTIONS[target].find((action) => action.name === actionName);
}

function renderActions() {
  const target = $("proposalTarget").value;
  $("proposalAction").innerHTML = ACTIONS[target]
    .map((action) => `<option value="${action.name}">${action.label}</option>`)
    .join("");
  renderParams();
}

function renderParams() {
  const action = currentAction();
  const container = $("proposalParams");
  container.innerHTML = action.params
    .map(
      (param) => `
      <div>
        <label class="field-label">${param.label}</label>
        <input data-param="${param.name}" placeholder="${param.unit === "address" ? "0x…" : "0"}" />
      </div>`,
    )
    .join("");
  updatePreview();
  container.querySelectorAll("input").forEach((input) => input.addEventListener("input", updatePreview));
}

function encodeCurrentAction() {
  const target = $("proposalTarget").value;
  const action = currentAction();
  const args = action.params.map((param) => {
    const raw = document.querySelector(`[data-param="${param.name}"]`)?.value.trim() || "";
    if (param.unit === "token") return ethers.parseUnits(raw || "0", 18);
    if (param.unit === "seconds") return BigInt(raw || "0");
    return raw;
  });
  return {
    target,
    calldata: contracts[target].interface.encodeFunctionData(action.name, args),
  };
}

function updatePreview() {
  const description = $("proposalDescription").value.trim();
  try {
    const { target, calldata } = encodeCurrentAction();
    $("proposalPreview").textContent = `目标 ${target}（${short(
      deployment.contracts[target].address,
    )}）· calldata ${calldata.slice(0, 10)}… · 说明 ${description.length} 字`;
  } catch (error) {
    $("proposalPreview").textContent = "参数不完整或格式不正确";
  }
}

async function createProposal() {
  const description = $("proposalDescription").value.trim();
  if (description.length < 5) {
    toast("提案说明至少 5 个字", "error");
    return;
  }
  let encoded;
  try {
    encoded = encodeCurrentAction();
  } catch (error) {
    toast("参数格式不正确", "error");
    return;
  }
  const targets = [deployment.contracts[encoded.target].address];
  const signer = await provider.getSigner(currentAccount);
  const governor = contracts.ProjectGovernor.connect(signer);
  await sendTx(() => governor.propose(targets, [0n], [encoded.calldata], description), "提案已创建");
  $("proposalDescription").value = "";
  updatePreview();
}

async function refreshProposals() {
  const governor = contracts.ProjectGovernor;
  const events = await governor.queryFilter(governor.filters.ProposalCreated(), 0, "latest");
  const block = await provider.getBlock("latest");
  const now = Number(block.timestamp);
  const items = [];

  for (const event of events.reverse()) {
    const args = event.args;
    // 注意：不能用 args.values 取事件参数。ethers v6 的 Result 继承自 Array，
    // 名为 values 的字段会被 Array.prototype.values 方法遮蔽，这里必须按位置取值。
    const id = args[0];
    const idText = id.toString();
    const proposer = args[1];
    const targets = Array.from(args[2]);
    const values = Array.from(args[3]);
    const calldatas = Array.from(args[5]);
    const description = args[8];
    const voteStart = Number(args[6]);
    const voteEnd = Number(args[7]);

    proposalCache.set(idText, {
      targets,
      values,
      calldatas,
      description,
      descriptionHash: ethers.id(description),
    });

    const [state, votes] = await Promise.all([governor.state(id), governor.proposalVotes(id)]);
    let quorum = null;
    try {
      quorum = await governor.quorum(voteStart);
    } catch {
      quorum = null;
    }

    const hasVoted = await governor.hasVoted(id, currentAccount);

    items.push({
      id,
      idText,
      description,
      proposer,
      state: Number(state),
      votes,
      quorum,
      hasVoted,
      voteStart,
      voteEnd,
      now,
      targets,
      calldatas,
    });
  }

  $("proposalCount").textContent = `共 ${items.length} 个提案`;
  $("proposalList").innerHTML = items.length
    ? items.map(renderProposal).join("")
    : `<div class="card"><p class="hint">还没有提案。在上方创建第一个。</p></div>`;
}

function renderProposal(item) {
  const stateLabel = STATE_LABELS[item.state] || "未知";
  const stateClass = STATE_CLASSES[item.state] || "pending";
  const totalVotes = item.votes.forVotes + item.votes.againstVotes + item.votes.abstainVotes;
  const quorum = item.quorum ?? 0n;
  const progress = quorum > 0n ? Math.min(100, Number((totalVotes * 10000n) / quorum) / 100) : 0;

  let timing = "";
  if (item.state === 1) timing = `投票剩余 ${humanDuration(item.voteEnd - item.now)}`;
  else if (item.state === 0) timing = `投票将在 ${humanDuration(item.voteStart - item.now)} 后开始`;
  else if (item.state === 5) timing = "已进入时间锁，等待延迟结束";
  else timing = `结束于 ${timestampToText(item.voteEnd)}`;

  const actions = [];
  if (item.state === 1 && !item.hasVoted) {
    actions.push(`<button class="btn primary small" data-action="for" data-id="${item.idText}">赞成</button>`);
    actions.push(`<button class="btn danger small" data-action="against" data-id="${item.idText}">反对</button>`);
    actions.push(`<button class="btn ghost small" data-action="abstain" data-id="${item.idText}">弃权</button>`);
  }
  if (item.state === 4) {
    actions.push(`<button class="btn ghost small" data-action="queue" data-id="${item.idText}">排队执行</button>`);
  }
  if (item.state === 5) {
    actions.push(`<button class="btn primary small" data-action="execute" data-id="${item.idText}">执行提案</button>`);
  }
  if (item.hasVoted && item.state === 1) {
    actions.push(`<span class="hint small">本账户已投票</span>`);
  }

  return `
    <article class="proposal">
      <div class="proposal-top">
        <div>
          <p class="proposal-title">${escapeHtml(item.description)}</p>
          <span class="proposal-meta">#${item.idText.slice(0, 10)}… · 发起人 ${short(item.proposer)}</span>
        </div>
        <span class="badge ${stateClass}">${stateLabel}</span>
      </div>
      <div class="votes">
        <span>赞成 <b>${fmt(item.votes.forVotes)}</b></span>
        <span>反对 <b>${fmt(item.votes.againstVotes)}</b></span>
        <span>弃权 <b>${fmt(item.votes.abstainVotes)}</b></span>
        <span>法定人数 <b>${item.quorum === null ? "—" : fmt(item.quorum)}</b></span>
      </div>
      <div class="quorum-bar"><i style="width:${progress}%"></i></div>
      <span class="proposal-meta">${timing}</span>
      ${actions.length ? `<div class="proposal-actions">${actions.join("")}</div>` : ""}
    </article>`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => {
    const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return map[char];
  });
}

init().catch((error) => {
  console.error(error);
  toast(humanError(error), "error");
});
