/**
 * 极简 K 线图（蜡烛图）渲染器
 *
 * 纯 Canvas 2D 实现，不依赖任何第三方图表库，便于本项目保持零构建步骤。
 * 数据格式：[{ time, open, high, low, close, volume }, ...]，time 为秒级时间戳。
 *
 * 用法：
 *   const chart = new KlineChart(canvas, { onHover(candle, index, pos) { ... } });
 *   chart.setData(candles, intervalSeconds);
 */
(function (global) {
  "use strict";

  class KlineChart {
    constructor(canvas, options = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.candles = [];
      this.options = Object.assign(
        {
          upColor: "#4be1b0",
          downColor: "#ff6b81",
          gridColor: "rgba(120, 150, 200, 0.12)",
          textColor: "#8fa0be",
          textMuted: "rgba(143, 160, 190, 0.72)",
          crosshairColor: "rgba(232, 238, 252, 0.32)",
          intervalSeconds: 300,
          onHover: null,
        },
        options,
      );
      this.hoverIndex = -1;
      this.mouse = null;
      this._geom = null;

      this._onMouseMove = this._onMouseMove.bind(this);
      this._onMouseLeave = this._onMouseLeave.bind(this);
      this.canvas.addEventListener("mousemove", this._onMouseMove);
      this.canvas.addEventListener("mouseleave", this._onMouseLeave);

      if (typeof ResizeObserver !== "undefined") {
        this._observer = new ResizeObserver(() => this.render());
        this._observer.observe(this.canvas);
      } else {
        window.addEventListener("resize", () => this.render());
      }
    }

    setData(candles, intervalSeconds) {
      this.candles = Array.isArray(candles) ? candles : [];
      if (intervalSeconds) this.options.intervalSeconds = intervalSeconds;
      this.hoverIndex = -1;
      this.mouse = null;
      if (this.options.onHover) this.options.onHover(null, -1, null);
      this.render();
    }

    /* ----------------------------- 事件 ----------------------------- */

    _onMouseMove(event) {
      if (!this._geom || this.candles.length === 0) return;
      const rect = this.canvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const { left, step, count, priceTop, priceBottom } = this._geom;
      const index = Math.floor((x - left) / step);
      const inside = x >= left && x <= left + step * count && y >= priceTop - 8 && y <= priceBottom + 24;
      const nextIndex = inside ? Math.max(0, Math.min(count - 1, index)) : -1;

      if (nextIndex !== this.hoverIndex || !this.mouse) {
        this.hoverIndex = nextIndex;
        this.mouse = { x, y };
        this.render();
        if (this.options.onHover) {
          const candle = nextIndex >= 0 ? this.candles[nextIndex] : null;
          this.options.onHover(candle, nextIndex, candle ? { x, y } : null);
        }
      } else {
        this.mouse = { x, y };
        this.render();
      }
    }

    _onMouseLeave() {
      if (this.hoverIndex === -1 && !this.mouse) return;
      this.hoverIndex = -1;
      this.mouse = null;
      this.render();
      if (this.options.onHover) this.options.onHover(null, -1, null);
    }

    /* ----------------------------- 尺寸 ----------------------------- */

    _resize() {
      const dpr = window.devicePixelRatio || 1;
      const rect = this.canvas.getBoundingClientRect();
      this.cssWidth = rect.width;
      this.cssHeight = rect.height;
      if (rect.width === 0 || rect.height === 0) return false;
      const width = Math.round(rect.width * dpr);
      const height = Math.round(rect.height * dpr);
      if (this.canvas.width !== width || this.canvas.height !== height) {
        this.canvas.width = width;
        this.canvas.height = height;
      }
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return true;
    }

    /* ----------------------------- 绘制 ----------------------------- */

    render() {
      if (!this.ctx) return;
      if (!this._resize()) return;
      const ctx = this.ctx;
      const W = this.cssWidth;
      const H = this.cssHeight;
      const candles = this.candles;

      ctx.clearRect(0, 0, W, H);

      if (candles.length === 0) {
        this._geom = null;
        ctx.fillStyle = this.options.textColor;
        ctx.font = '13px "Segoe UI", "PingFang SC", sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("还没有成交记录，完成一笔兑换后生成第一根 K 线", W / 2, H / 2);
        return;
      }

      const pad = { top: 18, right: 68, bottom: 24, left: 12 };
      const plotW = Math.max(10, W - pad.left - pad.right);
      const totalH = Math.max(40, H - pad.top - pad.bottom);
      const volH = Math.max(34, Math.round(totalH * 0.2));
      const gap = 14;
      const priceTop = pad.top;
      const priceBottom = pad.top + totalH - volH - gap;
      const volTop = priceBottom + gap;
      const volBottom = volTop + volH;

      // 价格与成交量范围
      let min = Infinity;
      let max = -Infinity;
      let maxVol = 0;
      for (const c of candles) {
        if (c.low < min) min = c.low;
        if (c.high > max) max = c.high;
        if (c.volume > maxVol) maxVol = c.volume;
      }
      if (!Number.isFinite(min) || !Number.isFinite(max)) return;
      if (max - min < 1e-12) {
        const delta = Math.max(max * 0.01, 0.0001);
        min -= delta;
        max += delta;
      }
      const rawRange = max - min;
      min -= rawRange * 0.06;
      max += rawRange * 0.06;

      const yOf = (price) => priceTop + ((max - price) / (max - min)) * (priceBottom - priceTop);

      // 水平网格与价格刻度
      ctx.font = '11px "Cascadia Code", Consolas, monospace';
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      const gridRows = 4;
      for (let i = 0; i <= gridRows; i++) {
        const price = max - ((max - min) * i) / gridRows;
        const y = yOf(price);
        ctx.strokeStyle = this.options.gridColor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, Math.round(y) + 0.5);
        ctx.lineTo(pad.left + plotW, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.fillStyle = this.options.textMuted;
        ctx.fillText(this._formatPrice(price), pad.left + plotW + 8, y);
      }

      // K 线几何
      const count = candles.length;
      const step = plotW / count;
      const bodyW = Math.max(1, Math.min(step * 0.64, 16));
      this._geom = { left: pad.left, step, count, priceTop, priceBottom };

      // 时间轴刻度
      const labelEvery = Math.max(1, Math.ceil(count / Math.max(1, Math.floor(plotW / 92))));
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (let i = 0; i < count; i += labelEvery) {
        const cx = pad.left + (i + 0.5) * step;
        ctx.strokeStyle = this.options.gridColor;
        ctx.beginPath();
        ctx.moveTo(Math.round(cx) + 0.5, priceTop);
        ctx.lineTo(Math.round(cx) + 0.5, volBottom);
        ctx.stroke();
        ctx.fillStyle = this.options.textMuted;
        ctx.fillText(this._formatAxisTime(candles[i].time), cx, volBottom + 7);
      }

      // 成交量区域标题
      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.fillStyle = this.options.textMuted;
      ctx.fillText("成交量 (dUSD)", pad.left + 2, volTop - 13);

      // 蜡烛与成交量
      for (let i = 0; i < count; i++) {
        const c = candles[i];
        const cx = pad.left + (i + 0.5) * step;
        const up = c.close >= c.open;
        const color = up ? this.options.upColor : this.options.downColor;
        const yHigh = yOf(c.high);
        const yLow = yOf(c.low);
        const yOpen = yOf(c.open);
        const yClose = yOf(c.close);

        // 上下影线
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(cx) + 0.5, yHigh);
        ctx.lineTo(Math.round(cx) + 0.5, yLow);
        ctx.stroke();

        // 实体
        const top = Math.min(yOpen, yClose);
        const bodyH = Math.max(1, Math.abs(yClose - yOpen));
        ctx.fillStyle = color;
        ctx.fillRect(cx - bodyW / 2, top, bodyW, bodyH);

        // 成交量柱
        if (maxVol > 0 && c.volume > 0) {
          const vh = Math.max(1, (c.volume / maxVol) * volH);
          ctx.globalAlpha = 0.42;
          ctx.fillRect(cx - bodyW / 2, volBottom - vh, bodyW, vh);
          ctx.globalAlpha = 1;
        }
      }

      // 最新价虚线 + 右侧标签
      const last = candles[count - 1];
      const lastColor = last.close >= last.open ? this.options.upColor : this.options.downColor;
      const yLast = yOf(last.close);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = lastColor;
      ctx.globalAlpha = 0.75;
      ctx.beginPath();
      ctx.moveTo(pad.left, Math.round(yLast) + 0.5);
      ctx.lineTo(pad.left + plotW, Math.round(yLast) + 0.5);
      ctx.stroke();
      ctx.restore();
      this._drawAxisTag(last.close, yLast, lastColor, W, pad.right);

      // 悬停十字线
      if (this.hoverIndex >= 0 && this.hoverIndex < count && this.mouse) {
        const c = candles[this.hoverIndex];
        const cx = pad.left + (this.hoverIndex + 0.5) * step;
        const mouseY = Math.max(priceTop, Math.min(priceBottom, this.mouse.y));
        ctx.save();
        ctx.setLineDash([3, 4]);
        ctx.strokeStyle = this.options.crosshairColor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(Math.round(cx) + 0.5, priceTop);
        ctx.lineTo(Math.round(cx) + 0.5, volBottom);
        ctx.moveTo(pad.left, Math.round(mouseY) + 0.5);
        ctx.lineTo(pad.left + plotW, Math.round(mouseY) + 0.5);
        ctx.stroke();
        ctx.restore();

        const hoverPrice = max - ((mouseY - priceTop) / (priceBottom - priceTop)) * (max - min);
        this._drawAxisTag(hoverPrice, mouseY, "#c7d0ff", W, pad.right);

        // 高亮当前蜡烛
        ctx.strokeStyle = "rgba(232, 238, 252, 0.45)";
        ctx.lineWidth = 1;
        ctx.strokeRect(cx - bodyW / 2 - 1.5, yOf(c.high) - 1, bodyW + 3, yOf(c.low) - yOf(c.high) + 3);
      }
    }

    _drawAxisTag(price, y, color, W, rightPad) {
      const ctx = this.ctx;
      const text = this._formatPrice(price);
      ctx.font = '11px "Cascadia Code", Consolas, monospace';
      const textW = ctx.measureText(text).width;
      const tagW = Math.max(48, textW + 12);
      const tagH = 18;
      const x = W - rightPad + 2;
      const top = Math.max(2, Math.min(this.cssHeight - tagH - 2, y - tagH / 2));
      ctx.fillStyle = color;
      ctx.fillRect(x, top, tagW, tagH);
      ctx.fillStyle = "#04140f";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(text, x + tagW / 2, top + tagH / 2 + 0.5);
    }

    /* ----------------------------- 格式化 ----------------------------- */

    _formatPrice(value) {
      if (!Number.isFinite(value)) return "—";
      if (Math.abs(value) >= 1000) return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
      if (Math.abs(value) >= 1) return value.toFixed(4);
      return value.toFixed(6);
    }

    _formatAxisTime(ts) {
      const d = new Date(ts * 1000);
      const interval = this.options.intervalSeconds || 60;
      if (interval >= 86400) return `${d.getMonth() + 1}/${d.getDate()}`;
      const hh = String(d.getHours()).padStart(2, "0");
      const mm = String(d.getMinutes()).padStart(2, "0");
      return `${hh}:${mm}`;
    }
  }

  global.KlineChart = KlineChart;
})(window);
