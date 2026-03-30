const logger = require('../utils/logger');

/**
 * RiskManager — บริหารความเสี่ยง
 *
 * Clip 1: drawdown halt, daily loss, equity stop, time stop, basket TP
 * Clip 2 (ใหม่):
 *   - Dynamic lot sizing: 1-2% risk per trade ตาม SL distance
 *   - RR Filter: เข้าเฉพาะออเดอร์ที่ RR >= minRR (default 1.5)
 *   - Martingale Guard: เตือน/บล็อก lotMultiplier > 1
 */
class RiskManager {
  constructor(config) {
    this.config            = config;
    this.initialBalance    = 0;
    this.dailyStartBalance = 0;
    this.lastDayReset      = new Date().toDateString();
    this.isHalted          = false;
    this.haltReason        = '';
  }

  initialize(balance) {
    this.initialBalance    = balance;
    this.dailyStartBalance = balance;

    // Martingale Guard: เตือนเมื่อ lotMultiplier > 1
    const mult = this.config.grid?.lotMultiplier ?? 1.0;
    if (mult > 1.0) {
      logger.warn(
        `⚠️  MARTINGALE WARNING: grid.lotMultiplier=${mult} > 1 ` +
        `→ lot size เพิ่มขึ้นตาม index = martingale pattern. ` +
        `ตาม EBOOK "No Martingale" ควรเซตเป็น 1.0`
      );
    }
  }

  // ─── Main check ───────────────────────────────────────────────────────────
  check(accountInfo, positions) {
    if (this.isHalted) return { allowed: false, reason: this.haltReason };

    const now = new Date();
    if (now.toDateString() !== this.lastDayReset) {
      this.dailyStartBalance = accountInfo.balance;
      this.lastDayReset      = now.toDateString();
    }

    const { maxDrawdownPercent, maxDailyLossPercent, maxOpenPositions, useEquityStop, equityStopPercent, tradingDays } = this.config.risk;

    if (!tradingDays.includes(now.getDay())) return { allowed: false, reason: 'Outside trading days' };
    if (!this._isWithinTradingHours())        return { allowed: false, reason: 'Outside trading hours' };

    const drawdown = ((this.initialBalance - accountInfo.equity) / this.initialBalance) * 100;
    if (drawdown >= maxDrawdownPercent) {
      this._halt(`Max drawdown ${drawdown.toFixed(2)}%`);
      return { allowed: false, reason: this.haltReason };
    }

    const dailyLoss = ((this.dailyStartBalance - accountInfo.equity) / this.dailyStartBalance) * 100;
    if (dailyLoss >= maxDailyLossPercent) return { allowed: false, reason: `Daily loss limit ${dailyLoss.toFixed(2)}%` };

    if (useEquityStop) {
      const drop = ((this.initialBalance - accountInfo.equity) / this.initialBalance) * 100;
      if (drop >= equityStopPercent) {
        this._halt(`Equity stop ${drop.toFixed(2)}%`);
        return { allowed: false, reason: this.haltReason };
      }
    }

    if (positions.length >= maxOpenPositions) return { allowed: false, reason: `Max positions ${positions.length}/${maxOpenPositions}` };

    return { allowed: true };
  }

  // ─── Contract size ────────────────────────────────────────────────────────
  // XAUUSD: 1 lot = 100 oz → contractSize = 100
  // BTC:    1 lot = 1 BTC  → contractSize = 1
  _contractSize() {
    const sym = (this.config.symbol || '').toUpperCase();
    if (sym.includes('BTC') || sym.includes('ETH') || sym.includes('XBT')) return 1;
    return this.config.risk?.contractSize ?? 100;
  }

  // ─── Dynamic Lot Sizing (Clip 2) ─────────────────────────────────────────
  // คำนวณ lot ให้ความเสี่ยงต่อไม้ = riskPerTradePercent% ของ balance
  // สูตร: lots = riskAmount / (SL_distance * contractSize)
  calcLotSize(balance, entryPrice, slPrice) {
    if (!this.config.risk.dynamicLotSizing) {
      return this.config.grid.lotSize;
    }

    const slDist = Math.abs(entryPrice - slPrice);
    if (slDist <= 0) return this.config.grid.lotSize;

    const riskPct      = (this.config.risk.riskPerTradePercent ?? 1) / 100;
    const riskAmount   = balance * riskPct;
    const contractSize = this._contractSize();

    const rawLot = riskAmount / (slDist * contractSize);

    // minLot = ค่าต่ำสุดตาม config (XAUUSD=0.01, BTC=0.001)
    const minLot = this.config.grid.lotSize;
    const maxLot = parseFloat((this.config.grid.lotSize * 100).toFixed(3));
    return Math.max(minLot, Math.min(maxLot, parseFloat(rawLot.toFixed(3))));
  }

  // ─── RR Filter (Clip 2) ──────────────────────────────────────────────────
  // ตรวจว่า order มี RR >= minRR (default 1.5)
  // RR = |TP - Entry| / |Entry - SL|
  checkRR(entryPrice, slPrice, tpPrice) {
    const minRR = this.config.risk.minRR ?? 1.5;
    if (!slPrice || slPrice <= 0) return true;   // ไม่มี SL → ไม่ filter
    if (!tpPrice || tpPrice <= 0) return true;   // ไม่มี TP → ไม่ filter

    const risk   = Math.abs(entryPrice - slPrice);
    const reward = Math.abs(tpPrice - entryPrice);
    if (risk <= 0) return true;

    const rr = reward / risk;
    if (rr < minRR) {
      logger.debug(`RR filter: ${rr.toFixed(2)} < ${minRR} @ ${entryPrice.toFixed(2)} → skip`);
      return false;
    }
    return true;
  }

  // คำนวณ TP ให้ได้ RR ตามที่ต้องการ
  calcTPForRR(entryPrice, slPrice, direction, minRR = null) {
    const rr      = minRR ?? this.config.risk.minRR ?? 1.5;
    const slDist  = Math.abs(entryPrice - slPrice);
    const tpDist  = slDist * rr;
    return direction === 'buy'
      ? parseFloat((entryPrice + tpDist).toFixed(2))
      : parseFloat((entryPrice - tpDist).toFixed(2));
  }

  // ─── Spread check ─────────────────────────────────────────────────────────
  checkSpread(spreadPoints) {
    const maxSpread = this.config.risk.maxSpread ?? 50;
    if (spreadPoints > maxSpread) {
      logger.warn(`Spread ${spreadPoints} > max ${maxSpread} — skipping`);
      return false;
    }
    return true;
  }

  // ─── Structure SL ─────────────────────────────────────────────────────────
  calcStructureSL(entryPrice, direction, atrValue) {
    if (!this.config.risk.useStructureSL) return 0;
    const mult   = this.config.risk.structureSLMultiplier ?? 3.0;
    const slDist = atrValue * mult;
    return direction === 'buy'
      ? parseFloat((entryPrice - slDist).toFixed(2))
      : parseFloat((entryPrice + slDist).toFixed(2));
  }

  // ─── Time Stop ────────────────────────────────────────────────────────────
  getExpiredPositions(positions) {
    if (!this.config.risk.useTimeStop) return [];
    const maxHours = this.config.risk.timeStopHours ?? 48;
    const now      = Date.now();
    return positions.filter(p => {
      const openTime = new Date(p.openTime || p.time).getTime();
      return (now - openTime) / 3600000 >= maxHours;
    });
  }

  // ─── Basket TP ────────────────────────────────────────────────────────────
  checkBasketTP(positions, currentPrice, accountBalance) {
    if (!this.config.basket?.enabled || positions.length === 0) return false;

    const totalUnrealized = positions.reduce((sum, p) => {
      const diff = p.type === 'buy' || p.type === 'POSITION_TYPE_BUY'
        ? currentPrice - p.openPrice
        : p.openPrice - currentPrice;
      return sum + diff * p.lots * this._contractSize();
    }, 0);

    if (this.config.basket.usePercent) {
      return totalUnrealized >= accountBalance * ((this.config.basket.tpPercent ?? 1) / 100);
    }
    return totalUnrealized >= (this.config.basket.tpDollar ?? 20);
  }

  // ─── Stats ────────────────────────────────────────────────────────────────
  getStats(accountInfo) {
    const drawdown  = ((this.initialBalance - accountInfo.equity) / this.initialBalance) * 100;
    const dailyLoss = ((this.dailyStartBalance - accountInfo.equity) / this.dailyStartBalance) * 100;
    return {
      initialBalance: this.initialBalance,
      currentBalance: accountInfo.balance,
      currentEquity:  accountInfo.equity,
      drawdown:       parseFloat(drawdown.toFixed(2)),
      dailyLoss:      parseFloat(dailyLoss.toFixed(2)),
      isHalted:       this.isHalted,
      haltReason:     this.haltReason
    };
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────
  _isWithinTradingHours() {
    const { tradingHoursStart, tradingHoursEnd } = this.config.risk;
    const now = new Date();
    const t   = `${String(now.getUTCHours()).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}`;
    return t >= tradingHoursStart && t <= tradingHoursEnd;
  }

  _halt(reason) {
    this.isHalted   = true;
    this.haltReason = reason;
    logger.error(`RISK HALT: ${reason}`);
  }

  reset() {
    this.isHalted   = false;
    this.haltReason = '';
  }
}

module.exports = RiskManager;
