const GridEngine            = require('../core/GridEngine');
const EAEngine              = require('../core/EAEngine');
const RiskManager           = require('../core/RiskManager');
const SMCEngine             = require('../core/SMCEngine');
const ZoneEngine            = require('../core/ZoneEngine');
const PremiumDiscountFilter = require('../core/PremiumDiscountFilter');
const logger                = require('../utils/logger');
const tg                    = require('../utils/telegram');

class XAUUSDGrid {
  constructor(config, connector = null) {
    this.config    = config;
    this.connector = connector;
    this.grid      = new GridEngine(config);
    this.ea        = new EAEngine(config);
    this.risk      = new RiskManager(config);
    this.smc       = new SMCEngine(config);
    this.zones     = new ZoneEngine(config);
    this.pd        = new PremiumDiscountFilter(config);

    this.symbol         = config.symbol;
    this.isRunning      = false;
    this.tickCount      = 0;
    this.lastGridBuild  = null;
    this._lastPositions = [];
    this._lastSMC       = null;
    this._lastZones     = null;
    this._lastPD        = null;

    this.stats = {
      totalTrades: 0, winTrades: 0, lossTrades: 0, totalPnl: 0, startTime: null,
      zone4RunEntries: 0, rrFilteredOut: 0
    };
  }

  // ─── Lifecycle ────────────────────────────────────────────────────────────
  async start() {
    logger.info(`Starting XAUUSDGrid strategy on ${this.symbol}`);
    this.isRunning       = true;
    this.stats.startTime = new Date();

    const accountInfo = await this.connector.getAccountInfo();
    this.risk.initialize(accountInfo.balance);

    await this._initializeGrid();
    await this._notify(tg.msgBotStarted(process.env.BOT_MODE || 'live', this.symbol));
    logger.info('Strategy started. Monitoring market...');
  }

  async stop() {
    this.isRunning = false;
    await this._notify(tg.msgBotStopped());
    logger.info('Strategy stopped');
  }

  // ─── Tick handler ─────────────────────────────────────────────────────────
  async onTick(price) {
    if (!this.isRunning) return;
    this.tickCount++;

    try {
      const accountInfo = await this.connector.getAccountInfo();
      const positions   = await this.connector.getPositions();
      const myPositions = positions.filter(p => p.symbol === this.symbol);

      // ── Detect position changes → Telegram notify ──
      await this._detectPositionChanges(myPositions, price);

      this._lastPositions = myPositions;
      this._lastBalance   = accountInfo.balance;
      this._lastEquity    = accountInfo.equity;
      this._lastPrice     = price;

      const riskCheck = this.risk.check(accountInfo, myPositions);
      if (!riskCheck.allowed) {
        if (this.tickCount % 100 === 0) logger.warn(`Risk check blocked: ${riskCheck.reason}`);
        return;
      }

      if (this.grid.shouldRebuildGrid(price)) {
        logger.info(`Price ${price} near grid edge — rebuilding grid`);
        await this._clearAndRebuildGrid(price);
      }

      if (this.config.basket?.enabled && myPositions.length > 0) {
        if (this.risk.checkBasketTP(myPositions, price, accountInfo.balance)) {
          logger.info('Basket TP reached — closing all positions');
          await this.connector.closeAllPositions(this.symbol);
          const totalPnl = myPositions.reduce((s, p) => s + (p.unrealizedProfit || 0), 0);
          await this._notify(tg.msgBasketTP(totalPnl, myPositions.length));
          await this._clearAndRebuildGrid(price);
        }
      }

      if (this.tickCount % 10 === 0) {
        await this._managePendingOrders(price, myPositions, null, accountInfo.balance);
      }

    } catch (err) {
      logger.error(`onTick error: ${err.message}`);
    }
  }

  // ─── Candle close handler ─────────────────────────────────────────────────
  async onCandleClose(candles) {
    if (!this.isRunning) return;
    try {
      const eaSignals = this.ea.analyze(candles);
      let finalSignals = { allowBuy: eaSignals.allowBuy, allowSell: eaSignals.allowSell };

      if (this.config.smc?.enabled) {
        const h1Candles  = this._aggregateToH1(candles);
        const smcSignals = this.smc.analyze(h1Candles);
        const zones      = this.zones.analyze(h1Candles);

        if (smcSignals.bosHigh && smcSignals.bosLow) {
          this.pd.setRange(smcSignals.bosHigh, smcSignals.bosLow);
        }

        const currentPrice = candles[candles.length - 1].close;
        const pdInfo       = this.pd.getInfo(currentPrice);

        this._lastSMC   = smcSignals;
        this._lastZones = zones;
        this._lastPD    = pdInfo;

        finalSignals = this._decisionModel(currentPrice, smcSignals, zones, eaSignals, pdInfo);

        if (smcSignals.choch) {
          await this._notify(tg.msgChoCh(smcSignals.chochDir, currentPrice, 'H1'));
        }

        // Log Zone4Run opportunities
        const z4rBull = zones.nearBullZone4Run(currentPrice);
        const z4rBear = zones.nearBearZone4Run(currentPrice);
        if (z4rBull || z4rBear) {
          logger.info(
            `Zone4Run ALERT | price:${currentPrice} | ` +
            `bull:${z4rBull} bear:${z4rBear} | ` +
            `fib:${pdInfo.fibPct}% | trend:${smcSignals.trend}`
          );
        }

        logger.info(
          `Decision | buy:${finalSignals.allowBuy} sell:${finalSignals.allowSell} ` +
          `trend:${smcSignals.trend} fib:${pdInfo.fibPct}% ` +
          `z4r:${z4rBull || z4rBear} ` +
          `eqH:${smcSignals.eqHighs?.length} eqL:${smcSignals.eqLows?.length}`
        );
      }

      if (!finalSignals.allowBuy && !finalSignals.allowSell) {
        logger.warn('Decision model blocked all trading — cancelling pending orders');
        await this.connector.cancelAllOrders(this.symbol);
        return;
      }

      const accountInfo  = await this.connector.getAccountInfo();
      const currentPrice = candles[candles.length - 1].close;
      await this._managePendingOrders(
        currentPrice,
        await this.connector.getPositions(),
        finalSignals,
        accountInfo.balance
      );

    } catch (err) {
      logger.error(`onCandleClose error: ${err.message}`);
    }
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
    const h1 = [];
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

  // ─── Grid Initialization ──────────────────────────────────────────────────
  async _initializeGrid() {
    const price   = await this.connector.getSymbolPrice(this.symbol);
    const candles = await this.connector.getCandles(this.symbol, this.config.timeframe, 200);
    const signals = this.ea.analyze(candles);
    this.grid.buildGrid(price.bid, signals.atrValue);
    this.lastGridBuild = new Date();
    const accountInfo  = await this.connector.getAccountInfo();
    await this._managePendingOrders(price.bid, [], signals, accountInfo.balance);
  }

  async _clearAndRebuildGrid(currentPrice) {
    await this.connector.cancelAllOrders(this.symbol);
    const candles = await this.connector.getCandles(this.symbol, this.config.timeframe, 200);
    const signals = this.ea.analyze(candles);
    this.grid.buildGrid(currentPrice, signals.atrValue);
    this.lastGridBuild = new Date();
  }

  // ─── Order Management (with dynamic lots + RR filter) ────────────────────
  async _managePendingOrders(currentPrice, positions, signals, balance) {
    const myPositions = Array.isArray(positions)
      ? positions.filter(p => p.symbol === this.symbol)
      : [];
    const orders     = await this.connector.getOrders();
    const useSignals = signals || this.ea.getSignals();
    const atrValue   = this.ea.getSignals().atrValue || this.config.grid.spacing;

    const toPlace = this.grid.getOrdersToPlace(currentPrice, orders, myPositions, useSignals);

    let placed = 0;

    for (const order of toPlace) {
      const direction = order.type === 'buy_limit' ? 'buy' : 'sell';

      // ── SL: ใช้ Structure SL (ATR-based) ──
      const sl = this.risk.calcStructureSL(order.price, direction, atrValue);

      // ── TP: ปรับให้ได้ RR >= minRR ──
      let tp = order.tp;
      if (sl > 0 && this.config.risk.minRR) {
        const tpForRR = this.risk.calcTPForRR(order.price, sl, direction);
        tp = direction === 'buy'
          ? Math.max(tp || 0, tpForRR)   // TP ต้องไม่ต่ำกว่า RR target
          : tp > 0 ? Math.min(tp, tpForRR) : tpForRR;
      }

      // ── RR Filter ──
      if (sl > 0 && tp > 0 && !this.risk.checkRR(order.price, sl, tp)) {
        this.stats.rrFilteredOut++;
        continue;
      }

      // ── Dynamic lot sizing ──
      const lots = sl > 0 && balance
        ? this.risk.calcLotSize(balance, order.price, sl)
        : order.lots;

      // ── Zone4Run flag ──
      const isZ4R = this._lastZones
        ? (direction === 'buy'
            ? this._lastZones.nearBullZone4Run(order.price)
            : this._lastZones.nearBearZone4Run(order.price))
        : false;
      if (isZ4R) this.stats.zone4RunEntries++;

      const comment = isZ4R ? `Z4R_${direction.toUpperCase()}_${order.comment}` : order.comment;

      try {
        await this.connector.placeLimitOrder(this.symbol, direction, lots, order.price, sl, tp, comment);
        placed++;
        await this._notify(tg.msgLimitOrderPlaced(direction, this.symbol, order.price, lots, tp, sl));
      } catch (err) {
        logger.error(`Failed to place order at ${order.price}: ${err.message}`);
      }
    }

    if (placed > 0) {
      logger.info(`Placed ${placed} grid orders (${this.stats.rrFilteredOut} filtered by RR)`);
    }

    // Cache pending orders count for dashboard
    try {
      const allOrders = await this.connector.getOrders();
      this._lastPendingOrders = allOrders.filter(o => o.symbol === this.symbol);
    } catch (_) {}
  }

  // ─── Telegram helper ──────────────────────────────────────────────────────
  async _detectPositionChanges(currentPositions, price) {
    if (!this._prevPositionIds) {
      this._prevPositionIds = new Map(currentPositions.map(p => [p.id, p]));
      return;
    }

    const prevMap = this._prevPositionIds;
    const currMap = new Map(currentPositions.map(p => [p.id, p]));

    // Position เปิดใหม่ (filled)
    for (const [id, pos] of currMap) {
      if (!prevMap.has(id)) {
        const type = pos.type?.includes('BUY') || pos.type === 'buy' ? 'BUY' : 'SELL';
        const icon = type === 'BUY' ? '🟢' : '🔴';
        const msg  = `${icon} <b>Order Filled</b>\n` +
          `Type: <code>${type}</code>  Lots: <code>${pos.volume ?? pos.lots}</code>\n` +
          `Entry: <code>$${Number(pos.openPrice).toFixed(2)}</code>\n` +
          `Symbol: <code>${this.symbol}</code>`;
        logger.info(`Position opened: ${type} ${pos.volume ?? pos.lots} @ ${pos.openPrice}`);
        await this._notify(msg);
      }
    }

    // Position ปิดแล้ว (TP/SL hit หรือ manual close)
    for (const [id, pos] of prevMap) {
      if (!currMap.has(id)) {
        const type   = pos.type?.includes('BUY') || pos.type === 'buy' ? 'BUY' : 'SELL';
        const lots   = pos.volume ?? pos.lots ?? 0;
        const entry  = Number(pos.openPrice);
        const close  = Number(price);
        const contractSize = pos.contractSize ?? 1;
        const pnl    = type === 'BUY'
          ? (close - entry) * lots * contractSize
          : (entry - close) * lots * contractSize;
        const icon   = pnl >= 0 ? '✅' : '❌';
        const sign   = pnl >= 0 ? '+' : '';
        const msg    = `${icon} <b>Position Closed</b>\n` +
          `Type: <code>${type}</code>  Lots: <code>${pos.volume ?? pos.lots}</code>\n` +
          `Entry: <code>$${Number(pos.openPrice).toFixed(2)}</code>  Close: <code>$${Number(price).toFixed(2)}</code>\n` +
          `PnL: <code>${sign}$${Number(pnl).toFixed(2)}</code>`;
        logger.info(`Position closed: ${type} PnL=$${pnl}`);
        await this._notify(msg);

        // อัปเดต stats
        this.stats.totalTrades++;
        this.stats.totalPnl += pnl;
        if (pnl >= 0) this.stats.winTrades++; else this.stats.lossTrades++;
      }
    }

    this._prevPositionIds = currMap;
  }

  async _notify(text) {
    const notif = this.config.notifications;
    if (!notif?.enabled || !notif?.telegram?.enabled) return;
    const token  = notif.telegram.botToken  || process.env.TELEGRAM_BOT_TOKEN;
    const chatId = notif.telegram.chatId    || process.env.TELEGRAM_CHAT_ID;
    await tg.sendMessage(token, chatId, text);
  }

  // ─── Stats ────────────────────────────────────────────────────────────────
  getStats() {
    return {
      ...this.stats,
      symbol:        this.symbol,
      balance:       this._lastBalance    ?? 0,
      equity:        this._lastEquity     ?? 0,
      currentPrice:  this._lastPrice      ?? 0,
      openPositions:    (this._lastPositions  ?? []).length,
      pendingOrders:    (this._lastPendingOrders ?? []).length,
      positions:        this._lastPositions  ?? [],
      tickCount:     this.tickCount,
      gridLevels:    this.grid.levels.length,
      gridRange:     this.grid.levels.length > 0 ? {
        low:  this.grid.levels[0],
        high: this.grid.levels[this.grid.levels.length - 1]
      } : null,
      lastGridBuild: this.lastGridBuild,
      gridStats:     this.grid.getGridStats(this._lastPositions),
      eaSignals:     this.ea.getSignals(),
      smcSignals:    this._lastSMC,
      zoneStats:     this._lastZones ? {
        demands:     this._lastZones.demands?.length     ?? 0,
        supplies:    this._lastZones.supplies?.length    ?? 0,
        fvgs:        this._lastZones.fvgs?.length        ?? 0,
        orderBlocks: this._lastZones.orderBlocks?.length ?? 0,
        zone4Runs:   this._lastZones.zone4Runs?.length   ?? 0
      } : null,
      pdInfo: this._lastPD
    };
  }
}

module.exports = XAUUSDGrid;
