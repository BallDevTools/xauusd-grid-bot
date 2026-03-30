const PaperConnector = require('./PaperConnector');
const tg             = require('../utils/telegram');
const logger         = require('../utils/logger');

/**
 * SignalConnector — ส่งสัญญาณ Telegram แทนการเทรดจริง
 *
 * - ราคาจริงจาก MT5 (passthrough)
 * - Order จำลองเหมือน PaperConnector
 * - ทุก event (signal, fill, TP, SL) → ส่ง Telegram
 */
class SignalConnector extends PaperConnector {
  constructor(realConnector, initialBalance, tgConfig) {
    super(realConnector, initialBalance);
    this.tg     = tgConfig;   // { botToken, chatId }
    this._token = tgConfig?.botToken;
    this._chat  = tgConfig?.chatId;
  }

  // ── ส่ง Telegram helper ──────────────────────────────────────────────────
  async _tg(msg) {
    await tg.sendMessage(this._token, this._chat, msg);
  }

  // ── Intercept: วาง limit order → ส่งสัญญาณ "แนะนำเข้า" ─────────────────
  async placeLimitOrder(symbol, type, lots, price, sl = 0, tp = 0, comment = '') {
    const result = await super.placeLimitOrder(symbol, type, lots, price, sl, tp, comment);
    await this._tg(tg.msgSignalEntry(type, symbol, price, tp, sl, lots));
    return result;
  }

  // ── Intercept: cancel → แจ้งยกเลิกสัญญาณ ────────────────────────────────
  async cancelAllOrders(symbol) {
    const count = this.orders.filter(o => o.symbol === symbol).length;
    await super.cancelAllOrders(symbol);
    if (count > 0) {
      await this._tg(tg.msgSignalCancelled(symbol, count));
    }
  }

  // ── Intercept: simulateFills — ตรวจ fill + TP/SL ─────────────────────────
  simulateFills(currentBid, currentAsk, symbol) {
    // ── Check pending order fills ──
    for (let i = this.orders.length - 1; i >= 0; i--) {
      const order  = this.orders[i];
      if (order.symbol !== symbol) continue;

      const isBuy  = order.type === 'buy_limit';
      const filled = isBuy
        ? currentBid <= order.openPrice
        : currentAsk >= order.openPrice;

      if (filled) {
        // ส่ง "order filled" ก่อน super จัดการ
        const fillPrice = order.openPrice;
        this._tg(tg.msgSignalFilled(
          isBuy ? 'buy' : 'sell',
          order.symbol,
          fillPrice,
          order.tp,
          order.sl
        ));
      }
    }

    // ── Check TP/SL on existing positions ──
    for (let i = this.positions.length - 1; i >= 0; i--) {
      const pos   = this.positions[i];
      if (pos.symbol !== symbol) continue;
      const isBuy = pos.type === 'POSITION_TYPE_BUY';
      const price = isBuy ? currentBid : currentAsk;

      let closeReason = null;
      let closePrice  = 0;

      if (pos.tp > 0 && (isBuy ? currentBid >= pos.tp : currentAsk <= pos.tp)) {
        closeReason = 'tp';
        closePrice  = pos.tp;
      } else if (pos.sl > 0 && (isBuy ? currentBid <= pos.sl : currentAsk >= pos.sl)) {
        closeReason = 'sl';
        closePrice  = pos.sl;
      }

      if (closeReason) {
        const pnl = this._calcPnl(pos, closePrice);
        this.virtualBalance += pnl;
        this.stats.totalTrades++;
        if (pnl > 0) this.stats.winTrades++; else this.stats.lossTrades++;
        this.stats.totalPnl += pnl;

        this._tg(tg.msgSignalClose(
          isBuy ? 'buy' : 'sell',
          pos.symbol,
          pos.openPrice,
          closePrice,
          pnl,
          closeReason
        ));

        logger.info(`[SIGNAL] ${closeReason.toUpperCase()} @ ${closePrice} | PnL $${pnl.toFixed(2)}`);
        this.positions.splice(i, 1);
      }
    }

    // ── Run normal paper fill logic (fills orders, updates unrealized) ──
    // แต่ positions ที่ปิดไปแล้วข้างบนจะถูก skip เองเพราะไม่อยู่ใน array แล้ว
    const beforeLen = this.positions.length;
    super.simulateFills(currentBid, currentAsk, symbol);
    // ถ้า super เพิ่ม position ใหม่จากการ fill → ไม่ต้องทำอะไรเพิ่ม (แจ้งไปแล้วข้างบน)
  }

  // ── Intercept: closeAllPositions (Basket TP) ──────────────────────────────
  async closeAllPositions(symbol) {
    // ไม่ส่งสัญญาณแยก เพราะ XAUUSDGrid จะส่ง msgBasketTP ให้เอง
    return super.closeAllPositions(symbol);
  }
}

module.exports = SignalConnector;
