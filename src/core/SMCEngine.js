const logger = require('../utils/logger');

/**
 * SMCEngine — Smart Money Concepts
 * วิเคราะห์โครงสร้างราคา: BOS, ChoCh, IDM, EQH/EQL, Major Swing
 */
class SMCEngine {
  constructor(config) {
    this.cfg           = config.smc || {};
    this.swingLookback = this.cfg.swingLookback    || 5;
    this.eqTolerance   = this.cfg.eqHLTolerance    || 1.0;   // tolerance สำหรับ Equal H/L (points)
    this.majorLookback = this.cfg.majorSwingLookback || 50;   // bars สำหรับ major swing

    this.signals = {
      trend:          'neutral',   // 'bullish' | 'bearish' | 'neutral'
      bos:            false,
      choch:          false,
      chochDir:       null,        // 'bullish' | 'bearish'
      idmLevel:       null,
      idmSwept:       false,
      lastHigh:       null,
      lastLow:        null,
      bosHigh:        null,
      bosLow:         null,
      // New in clip-2
      eqHighs:        [],          // Equal Highs (liquidity pools)
      eqLows:         [],          // Equal Lows (liquidity pools)
      majorSwingHigh: null,        // สวิงสูงสุดใน lookback window ("ซ้ายมือสุด")
      majorSwingLow:  null,        // สวิงต่ำสุดใน lookback window
      inefficiency:   false,       // มี Price Inefficiency (FVG) ในแท่งล่าสุด
    };
  }

  // ─── Main entry ──────────────────────────────────────────────────────────
  analyze(candles) {
    if (!candles || candles.length < this.swingLookback * 2 + 5) {
      return { ...this.signals };
    }

    const swings    = this._findSwings(candles);
    const structure = this._analyzeStructure(swings, candles);
    const idm       = this._findIDM(swings, candles, structure.trend);
    const eqhl      = this._findEqualHL(swings);
    const major     = this._findMajorSwing(swings);
    const ineff     = this._detectInefficiency(candles);

    this.signals = { ...this.signals, ...structure, ...idm, ...eqhl, ...major, inefficiency: ineff };

    if (this.signals.bos || this.signals.choch) {
      logger.info(
        `SMC | trend:${this.signals.trend} ` +
        `${this.signals.bos ? 'BOS ' : ''}` +
        `${this.signals.choch ? `ChoCh(${this.signals.chochDir}) ` : ''}` +
        `idm:${this.signals.idmLevel?.toFixed(2) ?? '-'} ` +
        `eqH:${this.signals.eqHighs.length} eqL:${this.signals.eqLows.length}`
      );
    }

    return { ...this.signals };
  }

  // ─── Swing High / Low Detection ──────────────────────────────────────────
  _findSwings(candles) {
    const lb     = this.swingLookback;
    const swings = [];

    for (let i = lb; i < candles.length - lb; i++) {
      const c = candles[i];

      let isHigh = true;
      for (let j = i - lb; j <= i + lb; j++) {
        if (j !== i && candles[j].high >= c.high) { isHigh = false; break; }
      }
      if (isHigh) swings.push({ type: 'high', price: c.high, idx: i, time: c.time });

      let isLow = true;
      for (let j = i - lb; j <= i + lb; j++) {
        if (j !== i && candles[j].low <= c.low) { isLow = false; break; }
      }
      if (isLow) swings.push({ type: 'low', price: c.low, idx: i, time: c.time });
    }

    return swings.sort((a, b) => a.idx - b.idx);
  }

  // ─── BOS / ChoCh ─────────────────────────────────────────────────────────
  _analyzeStructure(swings, candles) {
    const highs = swings.filter(s => s.type === 'high').slice(-4);
    const lows  = swings.filter(s => s.type === 'low').slice(-4);

    if (highs.length < 2 || lows.length < 2) {
      return { trend: 'neutral', bos: false, choch: false, chochDir: null, lastHigh: null, lastLow: null };
    }

    const lastHigh = highs[highs.length - 1];
    const prevHigh = highs[highs.length - 2];
    const lastLow  = lows[lows.length - 1];
    const prevLow  = lows[lows.length - 2];

    const currentClose = candles[candles.length - 1].close;
    const prevTrend    = this.signals.trend;

    let trend  = 'neutral';
    const isHH = lastHigh.price > prevHigh.price;
    const isHL = lastLow.price  > prevLow.price;
    const isLL = lastLow.price  < prevLow.price;
    const isLH = lastHigh.price < prevHigh.price;

    if (isHH && isHL) trend = 'bullish';
    else if (isLL && isLH) trend = 'bearish';

    const bos   = (trend === 'bullish' && currentClose > lastHigh.price) ||
                  (trend === 'bearish' && currentClose < lastLow.price);

    const choch = (prevTrend === 'bullish' && currentClose < lastLow.price) ||
                  (prevTrend === 'bearish' && currentClose > lastHigh.price);

    const chochDir = choch
      ? (prevTrend === 'bullish' ? 'bearish' : 'bullish')
      : null;

    let bosHigh = this.signals.bosHigh;
    let bosLow  = this.signals.bosLow;
    if (bos || choch) {
      bosHigh = lastHigh.price;
      bosLow  = lastLow.price;
    }

    return { trend, bos, choch, chochDir, lastHigh, lastLow, bosHigh, bosLow };
  }

  // ─── IDM Detection ───────────────────────────────────────────────────────
  _findIDM(swings, candles, trend) {
    const last = candles[candles.length - 1];

    if (trend === 'bullish') {
      const lows  = swings.filter(s => s.type === 'low');
      const idm   = lows[lows.length - 1];
      if (!idm) return { idmLevel: null, idmSwept: false };
      const swept = last.low <= idm.price && last.close > idm.price;
      return { idmLevel: idm.price, idmSwept: swept };
    }

    if (trend === 'bearish') {
      const highs = swings.filter(s => s.type === 'high');
      const idm   = highs[highs.length - 1];
      if (!idm) return { idmLevel: null, idmSwept: false };
      const swept = last.high >= idm.price && last.close < idm.price;
      return { idmLevel: idm.price, idmSwept: swept };
    }

    return { idmLevel: null, idmSwept: false };
  }

  // ─── Equal High / Low (Liquidity Pools) ──────────────────────────────────
  // EQH: swing highs ≥ 2 ที่ราคาใกล้กัน → liquidity pool เหนือตลาด
  // EQL: swing lows ≥ 2 ที่ราคาใกล้กัน → liquidity pool ใต้ตลาด
  _findEqualHL(swings) {
    const tol   = this.eqTolerance;
    const highs = swings.filter(s => s.type === 'high').slice(-10);
    const lows  = swings.filter(s => s.type === 'low').slice(-10);

    const eqHighs = [];
    for (let i = 0; i < highs.length - 1; i++) {
      for (let j = i + 1; j < highs.length; j++) {
        if (Math.abs(highs[i].price - highs[j].price) <= tol) {
          const avgPrice = (highs[i].price + highs[j].price) / 2;
          // ไม่เพิ่ม duplicate
          if (!eqHighs.some(e => Math.abs(e.price - avgPrice) <= tol)) {
            eqHighs.push({ price: avgPrice, idxA: highs[i].idx, idxB: highs[j].idx });
          }
        }
      }
    }

    const eqLows = [];
    for (let i = 0; i < lows.length - 1; i++) {
      for (let j = i + 1; j < lows.length; j++) {
        if (Math.abs(lows[i].price - lows[j].price) <= tol) {
          const avgPrice = (lows[i].price + lows[j].price) / 2;
          if (!eqLows.some(e => Math.abs(e.price - avgPrice) <= tol)) {
            eqLows.push({ price: avgPrice, idxA: lows[i].idx, idxB: lows[j].idx });
          }
        }
      }
    }

    return { eqHighs, eqLows };
  }

  // ─── Major Swing ("สวิงที่อยู่ซ้ายมือสุด") ──────────────────────────────
  // Major swing = จุด High/Low สูงสุด/ต่ำสุดในช่วง majorLookback bars
  // ใช้เป็น reference หลักของ trend
  _findMajorSwing(swings) {
    const lb = this.majorLookback;
    const recent = swings.filter(s => s.idx >= swings[swings.length - 1]?.idx - lb);

    if (!recent.length) return { majorSwingHigh: null, majorSwingLow: null };

    const highs = recent.filter(s => s.type === 'high');
    const lows  = recent.filter(s => s.type === 'low');

    const majorSwingHigh = highs.reduce((max, s) => (!max || s.price > max.price) ? s : max, null);
    const majorSwingLow  = lows.reduce((min, s) => (!min || s.price < min.price) ? s : min, null);

    return { majorSwingHigh, majorSwingLow };
  }

  // ─── Price Inefficiency Detection (FVG ในแท่งล่าสุด) ────────────────────
  // "ตำหนิ" = แท่งปัจจุบันไม่คลุมแท่งก่อนหน้า → มี gap → bullish หรือ bearish FVG
  _detectInefficiency(candles) {
    if (candles.length < 3) return false;
    const c0 = candles[candles.length - 3];
    const c2 = candles[candles.length - 1];
    // Bull inefficiency: c2.low > c0.high
    if (c2.low > c0.high) return true;
    // Bear inefficiency: c2.high < c0.low
    if (c2.high < c0.low) return true;
    return false;
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  // ตรวจว่าราคาใกล้ EQH (liquidity pool เหนือ) → prone to sweep
  nearEQH(price, buffer = 2.0) {
    return this.signals.eqHighs.some(e => Math.abs(price - e.price) <= buffer);
  }

  // ตรวจว่าราคาใกล้ EQL (liquidity pool ใต้) → prone to sweep
  nearEQL(price, buffer = 2.0) {
    return this.signals.eqLows.some(e => Math.abs(price - e.price) <= buffer);
  }

  getSignals() { return { ...this.signals }; }

  reset() {
    this.signals = {
      trend: 'neutral', bos: false, choch: false, chochDir: null,
      idmLevel: null, idmSwept: false, lastHigh: null, lastLow: null,
      bosHigh: null, bosLow: null,
      eqHighs: [], eqLows: [], majorSwingHigh: null, majorSwingLow: null, inefficiency: false
    };
  }
}

module.exports = SMCEngine;
