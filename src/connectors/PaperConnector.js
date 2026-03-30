const logger = require('../utils/logger');

/**
 * PaperConnector — Virtual Broker
 * รับข้อมูลราคาจริงจาก MT5 แต่จำลองคำสั่งซื้อขายภายใน
 * ใช้ใน paper mode เพื่อทดสอบ strategy โดยไม่ใช้เงินจริง
 */
class PaperConnector {
  constructor(realConnector, initialBalance = 10000) {
    this.real           = realConnector;
    this.virtualBalance = initialBalance;
    this.virtualEquity  = initialBalance;
    this.positions      = [];  // virtual positions
    this.orders         = [];  // virtual pending orders
    this._orderId       = 10000;

    this.stats = {
      totalTrades: 0,
      winTrades:   0,
      lossTrades:  0,
      totalPnl:    0
    };
  }

  // ── Passthrough: ข้อมูลจาก MT5 ──────────────────────────────────────────
  async connect()                             { return this.real.connect(); }
  async disconnect()                          { return this.real.disconnect(); }
  async getSymbolPrice(symbol)               { return this.real.getSymbolPrice(symbol); }
  async getSymbolSpecification(symbol)       { return this.real.getSymbolSpecification(symbol); }
  async getCandles(symbol, tf, count)        { return this.real.getCandles(symbol, tf, count); }
  async getHistoricalTrades(sym, start, end) { return this.real.getHistoricalTrades(sym, start, end); }

  // ── Virtual account info ──────────────────────────────────────────────────
  async getAccountInfo() {
    return {
      balance:     parseFloat(this.virtualBalance.toFixed(2)),
      equity:      parseFloat(this.virtualEquity.toFixed(2)),
      margin:      0,
      freeMargin:  parseFloat(this.virtualBalance.toFixed(2)),
      currency:    'USD',
      server:      'PAPER'
    };
  }

  // ── Virtual orders ────────────────────────────────────────────────────────
  async getOrders() {
    return [...this.orders];
  }

  async getPositions() {
    return [...this.positions];
  }

  async placeMarketOrder(symbol, type, lots, sl = 0, tp = 0, comment = '') {
    // Market order fills immediately at current (approximate) price
    // caller must call simulateFills() separately; here we just add a limit at 0
    const id  = `PAPER_${this._orderId++}`;
    const pos = {
      id, symbol,
      type:      type === 'buy' ? 'POSITION_TYPE_BUY' : 'POSITION_TYPE_SELL',
      lots,
      openPrice: 0, // will be filled on next simulateFills pass
      sl, tp,
      openTime:  new Date().toISOString(),
      comment,
      unrealizedProfit: 0
    };
    this.positions.push(pos);
    logger.info(`[PAPER] Market ${type} opened: ${lots} lots | ${comment}`);
    return { orderId: id };
  }

  async placeLimitOrder(symbol, type, lots, price, sl = 0, tp = 0, comment = '') {
    const id = `PAPER_${this._orderId++}`;
    this.orders.push({
      id, symbol,
      type:      type + '_limit',  // 'buy_limit' | 'sell_limit'
      lots,
      openPrice: price,
      sl, tp,
      comment
    });
    logger.info(`[PAPER] Limit ${type} @ ${price} | ${lots} lots | ${comment}`);
    return { orderId: id };
  }

  async cancelOrder(orderId) {
    const before = this.orders.length;
    this.orders = this.orders.filter(o => o.id !== orderId);
    if (this.orders.length < before) logger.info(`[PAPER] Order ${orderId} cancelled`);
  }

  async cancelAllOrders(symbol) {
    const count = this.orders.filter(o => o.symbol === symbol).length;
    this.orders = this.orders.filter(o => o.symbol !== symbol);
    if (count > 0) logger.info(`[PAPER] Cancelled ${count} orders for ${symbol}`);
  }

  async closePosition(positionId) {
    this.positions = this.positions.filter(p => p.id !== positionId);
    logger.info(`[PAPER] Position ${positionId} closed`);
  }

  async closeAllPositions(symbol) {
    const count = this.positions.filter(p => p.symbol === symbol).length;
    this.positions = this.positions.filter(p => p.symbol !== symbol);
    if (count > 0) logger.info(`[PAPER] Closed all ${count} positions for ${symbol}`);
  }

  // ── Fill Simulation — เรียกในแต่ละ tick ──────────────────────────────────
  // จำลองว่าคำสั่ง limit orders ถูก fill ที่ราคาปัจจุบัน
  simulateFills(currentBid, currentAsk, symbol) {
    for (let i = this.orders.length - 1; i >= 0; i--) {
      const order = this.orders[i];
      if (order.symbol !== symbol) continue;

      const isBuy  = order.type === 'buy_limit';
      const filled = isBuy
        ? currentBid <= order.openPrice   // buy limit fills when price drops to level
        : currentAsk >= order.openPrice;  // sell limit fills when price rises to level

      if (filled) {
        this.orders.splice(i, 1);
        const fillPrice = isBuy ? order.openPrice : order.openPrice;
        const pos = {
          id:               order.id,
          symbol:           order.symbol,
          type:             isBuy ? 'POSITION_TYPE_BUY' : 'POSITION_TYPE_SELL',
          lots:             order.lots,
          openPrice:        fillPrice,
          sl:               order.sl,
          tp:               order.tp,
          openTime:         new Date().toISOString(),
          comment:          order.comment,
          unrealizedProfit: 0,
          currentPrice:     fillPrice
        };
        this.positions.push(pos);
        logger.info(`[PAPER] Filled: ${pos.type} ${pos.lots} lots @ ${pos.openPrice} | ${pos.comment}`);
      }
    }

    this._updateUnrealized(isBuy => isBuy ? currentBid : currentAsk, currentBid);
  }

  // ── Basket close — ปิดทุก position ──────────────────────────────────────
  closeAllVirtualPositions(closePrice, symbol, reason = 'basket_tp') {
    const toClose = this.positions.filter(p => p.symbol === symbol);
    let totalPnl  = 0;

    for (const pos of toClose) {
      const pnl = this._calcPnl(pos, closePrice);
      totalPnl += pnl;
      this.virtualBalance += pnl;
      this.stats.totalTrades++;
      if (pnl > 0) this.stats.winTrades++; else this.stats.lossTrades++;
      this.stats.totalPnl += pnl;
      logger.info(`[PAPER] Close ${pos.type} @ ${closePrice} | PnL $${pnl.toFixed(2)} (${reason})`);
    }

    this.positions = this.positions.filter(p => p.symbol !== symbol);
    return totalPnl;
  }

  // ── Internal helpers ──────────────────────────────────────────────────────
  _updateUnrealized(priceFn, currentPrice) {
    let totalUnrealized = 0;
    for (const pos of this.positions) {
      const pnl               = this._calcPnl(pos, currentPrice);
      pos.unrealizedProfit    = pnl;
      pos.currentPrice        = currentPrice;
      totalUnrealized        += pnl;
    }
    this.virtualEquity = parseFloat((this.virtualBalance + totalUnrealized).toFixed(2));
  }

  _calcPnl(pos, closePrice) {
    const diff = pos.type === 'POSITION_TYPE_BUY'
      ? closePrice - pos.openPrice
      : pos.openPrice - closePrice;
    return parseFloat((diff * pos.lots * 100).toFixed(2));
  }

  getPaperStats() {
    return {
      virtualBalance: this.virtualBalance,
      virtualEquity:  this.virtualEquity,
      openPositions:  this.positions.length,
      pendingOrders:  this.orders.length,
      ...this.stats
    };
  }
}

module.exports = PaperConnector;
