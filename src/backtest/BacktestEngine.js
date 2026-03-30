const GridEngine            = require('../core/GridEngine');
const EAEngine              = require('../core/EAEngine');
const RiskManager           = require('../core/RiskManager');
const SMCEngine             = require('../core/SMCEngine');
const ZoneEngine            = require('../core/ZoneEngine');
const PremiumDiscountFilter = require('../core/PremiumDiscountFilter');
const DataLoader            = require('./DataLoader');
const logger                = require('../utils/logger');

class BacktestEngine {
  constructor(config) {
    this.config = config;
    this.grid   = new GridEngine(config);
    this.ea     = new EAEngine(config);
    this.risk   = new RiskManager(config);
    this.smc    = new SMCEngine(config);
    this.zones  = new ZoneEngine(config);
    this.pd     = new PremiumDiscountFilter(config);

    this.balance   = config.backtest.initialBalance;
    this.equity    = config.backtest.initialBalance;
    this.positions = [];
    this.orders    = [];
    this.trades    = [];
    this.tickId    = 0;

    this.stats = {
      initialBalance:   config.backtest.initialBalance,
      finalBalance:     0,
      totalReturn:      0,
      totalTrades:      0,
      winTrades:        0,
      lossTrades:       0,
      winRate:          0,
      totalPnl:         0,
      maxDrawdown:      0,
      maxDrawdownPct:   0,
      profitFactor:     0,
      sharpeRatio:      0,
      maxConsecWins:    0,
      maxConsecLoss:    0,
      avgWin:           0,
      avgLoss:          0,
      equityCurve:      [],
      // SMC stats
      smcBosCount:      0,
      smcChochCount:    0,
      tradesInDiscount: 0,
      tradesInPremium:  0,
      // Clip-2 stats
      zone4RunEntries:  0,
      rrFilteredOut:    0
    };

    this.peakEquity  = config.backtest.initialBalance;
    this._smcEnabled = config.smc?.enabled !== false;
  }

  // ─── Main Entry ───────────────────────────────────────────────────────────
  async run() {
    const { startDate, endDate, csvPath, spread, slippage } = this.config.backtest;

    logger.info('=== BACKTEST STARTED ===');
    logger.info(`Period: ${startDate} ~ ${endDate}`);
    logger.info(`Initial Balance: $${this.balance}`);
    logger.info(`SMC Filter: ${this._smcEnabled ? 'ON' : 'OFF'}`);

    const loader = new DataLoader();

    let candles;
    try {
      candles = loader.loadCSV(csvPath);
    } catch {
      logger.warn('CSV not found — generating sample data');
      loader.generateSampleCSV(csvPath, 8000);
      candles = loader.loadCSV(csvPath);
    }

    loader.filter(startDate, endDate);
    candles = loader.getCandles();

    if (candles.length < 100) throw new Error('Not enough historical data');

    this.risk.initialize(this.balance);

    const WARMUP   = 100;
    let gridBuilt  = false;

    for (let i = WARMUP; i < candles.length; i++) {
      const candle   = candles[i];
      const m15Win   = candles.slice(Math.max(0, i - 200), i + 1);

      // ── EA signals on M15 ──
      const eaSignals = this.ea.analyze(m15Win);

      // ── SMC + Zone on H1 (aggregated from M15) ──
      let finalSignals = { allowBuy: eaSignals.allowBuy, allowSell: eaSignals.allowSell };

      if (this._smcEnabled) {
        // Use last 800 M15 bars → 200 H1 bars
        const m15ForH1   = candles.slice(Math.max(0, i - 800), i + 1);
        const h1Win      = this._aggregateToH1(m15ForH1);
        const smcSignals = this.smc.analyze(h1Win);
        const zones      = this.zones.analyze(h1Win);

        if (smcSignals.bosHigh && smcSignals.bosLow) {
          this.pd.setRange(smcSignals.bosHigh, smcSignals.bosLow);
        }

        const pdInfo = this.pd.getInfo(candle.close);
        finalSignals = this._decisionModel(candle.close, smcSignals, zones, eaSignals, pdInfo);

        // Track SMC stats
        if (smcSignals.bos)   this.stats.smcBosCount++;
        if (smcSignals.choch) this.stats.smcChochCount++;
        this._currentPDInfo  = pdInfo;
        this._currentZones   = zones;
      }

      // ── Build/rebuild grid ──
      if (!gridBuilt || this.grid.shouldRebuildGrid(candle.close)) {
        this.grid.buildGrid(candle.close, eaSignals.atrValue);
        this._cancelAllOrders();
        this._placeGridOrders(candle.close, finalSignals, eaSignals.atrValue);
        gridBuilt = true;
      } else {
        // Fill missing orders when signals turn favorable (without full rebuild)
        this._placeGridOrders(candle.close, finalSignals, eaSignals.atrValue);
      }

      this._processCandle(candle, spread, slippage, finalSignals, eaSignals.atrValue);

      if (i % 1000 === 0) {
        const pct = ((i / candles.length) * 100).toFixed(1);
        logger.info(`Progress: ${pct}% | Balance: $${this.balance.toFixed(2)} | Trades: ${this.trades.length}`);
      }
    }

    this._closeAllPositions(candles[candles.length - 1].close);
    this._calculateFinalStats();
    this._printReport();

    return this.stats;
  }

  // ─── Decision Model ───────────────────────────────────────────────────────
  _decisionModel(price, smcSignals, zones, eaSignals, pdInfo) {
    const smcCfg = this.config.smc || {};

    const buyTrend  = smcSignals.trend === 'bullish' || smcSignals.chochDir === 'bullish';
    const buyZone   = zones.nearDemand(price) || zones.nearBullFVG(price) || zones.nearBullOB(price) || zones.nearBullZone4Run(price);
    const buyPD     = !pdInfo.initialized || pdInfo.isDiscount;
    const buyIDM    = !smcCfg.requireIDMSweep    || smcSignals.idmSwept;
    const buyChoCh  = !smcCfg.requireChochConfirm || smcSignals.choch;
    const buyEA     = !this.config.ea?.enabled    || eaSignals.allowBuy;

    const sellTrend = smcSignals.trend === 'bearish' || smcSignals.chochDir === 'bearish';
    const sellZone  = zones.nearSupply(price) || zones.nearBearFVG(price) || zones.nearBearOB(price) || zones.nearBearZone4Run(price);
    const sellPD    = !pdInfo.initialized || pdInfo.isPremium;
    const sellIDM   = !smcCfg.requireIDMSweep    || smcSignals.idmSwept;
    const sellChoCh = !smcCfg.requireChochConfirm || smcSignals.choch;
    const sellEA    = !this.config.ea?.enabled    || eaSignals.allowSell;

    return {
      allowBuy:  buyTrend  && buyZone  && buyPD  && buyIDM  && buyChoCh  && buyEA,
      allowSell: sellTrend && sellZone && sellPD && sellIDM && sellChoCh && sellEA
    };
  }

  // ─── H1 Aggregation ───────────────────────────────────────────────────────
  _aggregateToH1(m15Candles) {
    const barsPerH1 = this.config.smc?.h1AggregationBars || 4;
    const h1        = [];
    for (let i = 0; i + barsPerH1 - 1 < m15Candles.length; i += barsPerH1) {
      const batch = m15Candles.slice(i, i + barsPerH1);
      h1.push({
        time:   batch[0].time,
        open:   batch[0].open,
        high:   Math.max(...batch.map(c => c.high)),
        low:    Math.min(...batch.map(c => c.low)),
        close:  batch[batch.length - 1].close,
        volume: batch.reduce((s, c) => s + (c.volume || 0), 0)
      });
    }
    return h1;
  }

  // ─── Candle Processing ────────────────────────────────────────────────────
  _processCandle(candle, spread, slippage, signals, atrValue) {
    // ── Fill pending limit orders ──
    for (let i = this.orders.length - 1; i >= 0; i--) {
      const order = this.orders[i];
      const filled = order.type === 'buy_limit'
        ? candle.low  <= order.price
        : candle.high >= order.price;

      if (filled) {
        const slipAdj  = (spread + slippage) * 0.1;
        const fillPrice = order.type === 'buy_limit'
          ? order.price + slipAdj
          : order.price - slipAdj;

        this.orders.splice(i, 1);
        this.positions.push({
          id:        ++this.tickId,
          type:      order.type === 'buy_limit' ? 'buy' : 'sell',
          openPrice: fillPrice,
          lots:      order.lots,
          tp:        order.tp,
          sl:        order.sl,
          openTime:  candle.time,
          comment:   order.comment
        });
      }
    }

    // ── Basket TP ──
    if (this.config.basket?.enabled && this.positions.length > 0) {
      const totalUnrealized = this.positions.reduce((sum, pos) => {
        const diff = pos.type === 'buy'
          ? candle.close - pos.openPrice
          : pos.openPrice - candle.close;
        return sum + diff * pos.lots * this._contractSize();
      }, 0);

      const tpTarget = this.config.basket.usePercent
        ? this.balance * (this.config.basket.tpPercent / 100)
        : this.config.basket.tpDollar;

      if (totalUnrealized >= tpTarget) {
        for (const pos of this.positions) {
          const pnl = this._calculatePnl(pos, candle.close);
          this.balance += pnl;
          this.trades.push({ ...pos, closePrice: candle.close, closeTime: candle.time, pnl, closeReason: 'basket_tp' });
        }
        this.positions = [];
        this._cancelAllOrders();
        return;
      }
    }

    // ── Individual SL / Time Stop ──
    for (let i = this.positions.length - 1; i >= 0; i--) {
      const pos = this.positions[i];
      let closed = false, closePrice = 0, closeReason = '';

      if (pos.type === 'buy'  && pos.tp > 0 && candle.high >= pos.tp) {
        closePrice = pos.tp; closed = true; closeReason = 'tp';
      }
      if (pos.type === 'sell' && pos.tp > 0 && candle.low  <= pos.tp) {
        closePrice = pos.tp; closed = true; closeReason = 'tp';
      }
      if (!closed && pos.type === 'buy'  && pos.sl > 0 && candle.low  <= pos.sl) {
        closePrice = pos.sl; closed = true; closeReason = 'sl';
      }
      if (!closed && pos.type === 'sell' && pos.sl > 0 && candle.high >= pos.sl) {
        closePrice = pos.sl; closed = true; closeReason = 'sl';
      }

      if (!closed && this.config.risk?.useTimeStop) {
        const maxHours  = this.config.risk.timeStopHours ?? 48;
        const hoursHeld = (candle.time - new Date(pos.openTime).getTime()) / 3600000;
        if (hoursHeld >= maxHours) {
          closePrice = candle.close; closed = true; closeReason = 'time_stop';
        }
      }

      if (closed) {
        const pnl = this._calculatePnl(pos, closePrice);
        this.balance += pnl;
        this.positions.splice(i, 1);
        this.trades.push({ ...pos, closePrice, closeTime: candle.time, pnl, closeReason });

        // Re-queue grid order at same level (preserve original TP)
        if (signals.allowBuy  && pos.type === 'buy') {
          this.orders.push({ type: 'buy_limit',  price: pos.openPrice, lots: pos.lots, tp: pos.tp, sl: pos.sl, comment: pos.comment });
        } else if (signals.allowSell && pos.type === 'sell') {
          this.orders.push({ type: 'sell_limit', price: pos.openPrice, lots: pos.lots, tp: pos.tp, sl: pos.sl, comment: pos.comment });
        }
      }
    }

    // ── Equity curve ──
    const unrealized = this.positions.reduce((sum, pos) => sum + this._calculatePnl(pos, candle.close), 0);
    this.equity      = this.balance + unrealized;

    if (this.equity > this.peakEquity) this.peakEquity = this.equity;
    const drawdown = this.peakEquity - this.equity;
    if (drawdown > this.stats.maxDrawdown) {
      this.stats.maxDrawdown    = drawdown;
      this.stats.maxDrawdownPct = (drawdown / this.peakEquity) * 100;
    }

    this.stats.equityCurve.push({ time: candle.time, equity: this.equity, balance: this.balance });
  }

  // ─── Grid Orders (with dynamic lots + RR filter) ─────────────────────────
  _placeGridOrders(currentPrice, signals, atrValue) {
    const rawOrders = this.grid.getOrdersToPlace(currentPrice, this.orders, this.positions, signals);
    const atr       = atrValue ?? this.config.grid.spacing;

    for (const order of rawOrders) {
      const direction = order.type === 'buy_limit' ? 'buy' : 'sell';

      // ── Structure SL ──
      if (this.config.risk?.useStructureSL) {
        order.sl = this.risk.calcStructureSL(order.price, direction, atr);
      }

      // ── TP: ensure RR target ──
      if (order.sl > 0 && this.config.risk.minRR) {
        const tpForRR = this.risk.calcTPForRR(order.price, order.sl, direction);
        order.tp = direction === 'buy'
          ? Math.max(order.tp || 0, tpForRR)
          : order.tp > 0 ? Math.min(order.tp, tpForRR) : tpForRR;
      }

      // ── RR Filter ──
      if (order.sl > 0 && order.tp > 0 && !this.risk.checkRR(order.price, order.sl, order.tp)) {
        this.stats.rrFilteredOut++;
        continue;
      }

      // ── Dynamic lot sizing ──
      if (order.sl > 0) {
        order.lots = this.risk.calcLotSize(this.balance, order.price, order.sl);
      }

      // ── SMC stats ──
      if (this._smcEnabled && this._currentPDInfo) {
        if (order.type === 'buy_limit'  && this._currentPDInfo.isDiscount) this.stats.tradesInDiscount++;
        if (order.type === 'sell_limit' && this._currentPDInfo.isPremium)  this.stats.tradesInPremium++;
        if (this._currentZones?.nearBullZone4Run(order.price) || this._currentZones?.nearBearZone4Run(order.price)) {
          this.stats.zone4RunEntries++;
        }
      }

      this.orders.push(order);
    }
  }

  _cancelAllOrders() { this.orders = []; }

  _closeAllPositions(closePrice) {
    for (const pos of this.positions) {
      const pnl = this._calculatePnl(pos, closePrice);
      this.balance += pnl;
      this.trades.push({ ...pos, closePrice, closeTime: new Date(), pnl, closeReason: 'end_of_backtest' });
    }
    this.positions = [];
  }

  _contractSize() {
    const sym = (this.config.symbol || '').toUpperCase();
    if (sym.includes('BTC') || sym.includes('ETH') || sym.includes('XBT')) return 1;
    return this.config.risk?.contractSize ?? 100;
  }

  _calculatePnl(position, closePrice) {
    const contractSize = this._contractSize();
    const priceDiff    = position.type === 'buy'
      ? closePrice - position.openPrice
      : position.openPrice - closePrice;
    return parseFloat((priceDiff * position.lots * contractSize).toFixed(2));
  }

  // ─── Final Stats ─────────────────────────────────────────────────────────
  _calculateFinalStats() {
    const s = this.stats;
    s.finalBalance  = parseFloat(this.balance.toFixed(2));
    s.totalReturn   = parseFloat(((this.balance - s.initialBalance) / s.initialBalance * 100).toFixed(2));
    s.totalTrades   = this.trades.length;
    s.totalPnl      = parseFloat(this.trades.reduce((sum, t) => sum + t.pnl, 0).toFixed(2));

    const wins  = this.trades.filter(t => t.pnl > 0);
    const loses = this.trades.filter(t => t.pnl <= 0);

    s.winTrades  = wins.length;
    s.lossTrades = loses.length;
    s.winRate    = s.totalTrades > 0 ? parseFloat((wins.length / s.totalTrades * 100).toFixed(2)) : 0;

    const grossProfit = wins.reduce((sum, t) => sum + t.pnl, 0);
    const grossLoss   = Math.abs(loses.reduce((sum, t) => sum + t.pnl, 0));
    s.profitFactor    = grossLoss > 0 ? parseFloat((grossProfit / grossLoss).toFixed(2)) : grossProfit > 0 ? 999 : 0;
    s.avgWin          = wins.length  > 0 ? parseFloat((grossProfit / wins.length).toFixed(2))  : 0;
    s.avgLoss         = loses.length > 0 ? parseFloat((grossLoss   / loses.length).toFixed(2)) : 0;

    let cw = 0, cl = 0, mcw = 0, mcl = 0;
    for (const t of this.trades) {
      if (t.pnl > 0) { cw++; cl = 0; mcw = Math.max(mcw, cw); }
      else           { cl++; cw = 0; mcl = Math.max(mcl, cl); }
    }
    s.maxConsecWins = mcw;
    s.maxConsecLoss = mcl;

    // Sharpe Ratio
    if (s.equityCurve.length > 1) {
      const returns = [];
      for (let i = 1; i < s.equityCurve.length; i++) {
        returns.push((s.equityCurve[i].equity - s.equityCurve[i - 1].equity) / s.equityCurve[i - 1].equity);
      }
      const avgR = returns.reduce((a, b) => a + b, 0) / returns.length;
      const stdR = Math.sqrt(returns.map(r => Math.pow(r - avgR, 2)).reduce((a, b) => a + b, 0) / returns.length);
      s.sharpeRatio = stdR > 0 ? parseFloat((avgR / stdR * Math.sqrt(252 * 96)).toFixed(3)) : 0;
    }
  }

  // ─── Report ───────────────────────────────────────────────────────────────
  _printReport() {
    const s    = this.stats;
    const line = '─'.repeat(52);
    console.log(`\n${line}`);
    console.log('        BACKTEST REPORT — XAUUSD Grid+EA+SMC');
    console.log(line);
    console.log(`Initial Balance : $${s.initialBalance.toFixed(2)}`);
    console.log(`Final Balance   : $${s.finalBalance.toFixed(2)}`);
    console.log(`Total Return    : ${s.totalReturn}%`);
    console.log(`Total PnL       : $${s.totalPnl.toFixed(2)}`);
    console.log(line);
    console.log(`Total Trades    : ${s.totalTrades}`);
    console.log(`Win / Loss      : ${s.winTrades} / ${s.lossTrades}`);
    console.log(`Win Rate        : ${s.winRate}%`);
    console.log(`Profit Factor   : ${s.profitFactor}`);
    console.log(`Avg Win         : $${s.avgWin}`);
    console.log(`Avg Loss        : $${s.avgLoss}`);
    console.log(line);
    console.log(`Max Drawdown    : $${s.maxDrawdown.toFixed(2)} (${s.maxDrawdownPct.toFixed(2)}%)`);
    console.log(`Sharpe Ratio    : ${s.sharpeRatio}`);
    console.log(`Max Consec Wins : ${s.maxConsecWins}`);
    console.log(`Max Consec Loss : ${s.maxConsecLoss}`);
    if (this._smcEnabled) {
      console.log(line);
      console.log(`── SMC Stats ──────────────────────────────────────`);
      console.log(`BOS Events      : ${s.smcBosCount}`);
      console.log(`ChoCh Events    : ${s.smcChochCount}`);
      console.log(`Entries Discount: ${s.tradesInDiscount}`);
      console.log(`Entries Premium : ${s.tradesInPremium}`);
      console.log(`Zone4Run Entries: ${s.zone4RunEntries}`);
      console.log(`RR Filtered Out : ${s.rrFilteredOut}`);
    }
    console.log(`${line}\n`);
  }
}

module.exports = BacktestEngine;
