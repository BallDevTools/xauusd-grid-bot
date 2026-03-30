const logger = require('../utils/logger');

/**
 * ZoneEngine — Supply/Demand Zones, FVG, Order Block, Zone4Run
 * วิเคราะห์โซนเข้าเทรดจาก H1 candles
 *
 * Zone4Run (จากคลิป 2):
 *   FVG ที่อยู่ใน 50–61.8% retracement ของ impulse ที่สร้าง FVG นั้น
 *   = convergence ของ FVG + Fibonacci discount zone → จุดเข้าที่มี RR สูง
 */
class ZoneEngine {
  constructor(config) {
    this.cfg        = config.zones || {};
    this.minImpulse = this.cfg.minImpulseSize    || 8.0;
    this.maxAge     = this.cfg.maxZoneAgeBars    || 100;
    this.buffer     = this.cfg.zoneBufferPips    || 2.0;
    this.fvgMinGap  = this.cfg.fvgMinGap         || 2.0;
    this.useOB      = this.cfg.useOrderBlock     !== false;
    this.useFVG     = this.cfg.useFVG            !== false;
    this.z4rCfg     = this.cfg.zone4Run          || {};

    this.demands     = [];
    this.supplies    = [];
    this.fvgs        = [];   // { key, top, bottom, type, barIdx, filled, zone4Run, impulseHigh, impulseLow }
    this.orderBlocks = [];
  }

  // ─── Main entry ──────────────────────────────────────────────────────────
  analyze(candles) {
    if (!candles || candles.length < 20) return this.getZones();

    this._scanDemandSupply(candles);
    if (this.useFVG)  this._scanFVG(candles);
    if (this.useOB)   this._scanOrderBlocks(candles);
    this._invalidate(candles);

    return this.getZones();
  }

  // ─── Demand / Supply Zone Detection ──────────────────────────────────────
  _scanDemandSupply(candles) {
    const lookFwd = 5;
    const start   = Math.max(1, candles.length - 60);

    for (let i = start; i < candles.length - lookFwd; i++) {
      const base = candles[i];
      let maxBull = 0, maxBear = 0;

      for (let j = i + 1; j <= i + lookFwd && j < candles.length; j++) {
        const move = candles[j].close - base.close;
        if (move > maxBull) maxBull = move;
        if (move < maxBear) maxBear = move;
      }

      if (maxBull >= this.minImpulse) {
        const key = `demand_${i}`;
        if (!this.demands.some(z => z.key === key)) {
          this.demands.push({ key, top: base.high, bottom: base.low, strength: maxBull, barIdx: i, valid: true, type: 'demand' });
        }
      }

      if (Math.abs(maxBear) >= this.minImpulse) {
        const key = `supply_${i}`;
        if (!this.supplies.some(z => z.key === key)) {
          this.supplies.push({ key, top: base.high, bottom: base.low, strength: Math.abs(maxBear), barIdx: i, valid: true, type: 'supply' });
        }
      }
    }
  }

  // ─── FVG Detection + Zone4Run tagging ────────────────────────────────────
  // Bull FVG: candle[i].low > candle[i-2].high → ช่องว่างขาขึ้น
  // Bear FVG: candle[i].high < candle[i-2].low → ช่องว่างขาลง
  //
  // Zone4Run: FVG ที่อยู่ใน 50–61.8% retracement ของ impulse ที่สร้างมัน
  // → คือจุด "ตำหนิ" ที่อยู่ในโซน discount/premium ที่ดีที่สุด
  _scanFVG(candles) {
    const fib50  = this.z4rCfg.fib50  ?? 0.5;
    const fib618 = this.z4rCfg.fib618 ?? 0.618;
    const start  = Math.max(2, candles.length - 60);

    for (let i = start; i < candles.length; i++) {
      const c0 = candles[i - 2];
      const c2 = candles[i];

      // ── Bull FVG ──
      if (c2.low > c0.high && (c2.low - c0.high) >= this.fvgMinGap) {
        const key = `fvg_bull_${i}`;
        if (!this.fvgs.some(f => f.key === key)) {
          // impulse = c0.open (low before impulse) → c2.high (top of impulse)
          const impulseHigh = c2.high;
          const impulseLow  = c0.low;
          const impulseSize = impulseHigh - impulseLow;

          // Zone4Run: FVG อยู่ใน 50–61.8% retracement (วัดจาก impulseHigh ลงมา)
          // 50%  retracement = impulseHigh - impulseSize * 0.5
          // 61.8% retracement = impulseHigh - impulseSize * 0.618
          const ret50  = impulseHigh - impulseSize * fib50;
          const ret618 = impulseHigh - impulseSize * fib618;
          const z4rLow = Math.min(ret50, ret618);
          const z4rHi  = Math.max(ret50, ret618);

          // FVG (bottom=c0.high, top=c2.low) overlaps with retracement zone
          const zone4Run = this.z4rCfg.enabled !== false
            && c0.high <= z4rHi + this.buffer
            && c2.low  >= z4rLow - this.buffer;

          this.fvgs.push({
            key, top: c2.low, bottom: c0.high, type: 'bull', barIdx: i, filled: false,
            zone4Run, impulseHigh, impulseLow, ret50, ret618
          });
        }
      }

      // ── Bear FVG ──
      if (c2.high < c0.low && (c0.low - c2.high) >= this.fvgMinGap) {
        const key = `fvg_bear_${i}`;
        if (!this.fvgs.some(f => f.key === key)) {
          const impulseLow  = c2.low;
          const impulseHigh = c0.high;
          const impulseSize = impulseHigh - impulseLow;

          // Zone4Run for bear: 50–61.8% retracement (วัดจาก impulseLow ขึ้นมา)
          const ret50  = impulseLow + impulseSize * fib50;
          const ret618 = impulseLow + impulseSize * fib618;
          const z4rLow = Math.min(ret50, ret618);
          const z4rHi  = Math.max(ret50, ret618);

          const zone4Run = this.z4rCfg.enabled !== false
            && c0.low  >= z4rLow - this.buffer
            && c2.high <= z4rHi  + this.buffer;

          this.fvgs.push({
            key, top: c0.low, bottom: c2.high, type: 'bear', barIdx: i, filled: false,
            zone4Run, impulseHigh, impulseLow, ret50, ret618
          });
        }
      }
    }
  }

  // ─── Order Block Detection ────────────────────────────────────────────────
  _scanOrderBlocks(candles) {
    const start = Math.max(1, candles.length - 60);

    for (let i = start; i < candles.length - 1; i++) {
      const c    = candles[i];
      const next = candles[i + 1];
      const impulse = Math.abs(next.close - next.open);
      if (impulse < this.minImpulse * 0.4) continue;

      if (next.close > next.open && c.close < c.open) {
        const key = `ob_bull_${i}`;
        if (!this.orderBlocks.some(o => o.key === key)) {
          this.orderBlocks.push({ key, top: c.high, bottom: c.low, type: 'bull', barIdx: i, valid: true });
        }
      }

      if (next.close < next.open && c.close > c.open) {
        const key = `ob_bear_${i}`;
        if (!this.orderBlocks.some(o => o.key === key)) {
          this.orderBlocks.push({ key, top: c.high, bottom: c.low, type: 'bear', barIdx: i, valid: true });
        }
      }
    }
  }

  // ─── Zone Invalidation ───────────────────────────────────────────────────
  _invalidate(candles) {
    const last       = candles[candles.length - 1];
    const currentIdx = candles.length - 1;

    for (const z of this.demands)  { if (last.close < z.bottom || currentIdx - z.barIdx > this.maxAge) z.valid = false; }
    for (const z of this.supplies) { if (last.close > z.top    || currentIdx - z.barIdx > this.maxAge) z.valid = false; }

    for (const f of this.fvgs) {
      if (f.type === 'bull' && last.low  <= f.bottom) f.filled = true;
      if (f.type === 'bear' && last.high >= f.top)    f.filled = true;
      if (currentIdx - f.barIdx > this.maxAge)         f.filled = true;
    }

    for (const o of this.orderBlocks) {
      if (o.type === 'bull' && last.close < o.bottom) o.valid = false;
      if (o.type === 'bear' && last.close > o.top)    o.valid = false;
      if (currentIdx - o.barIdx > this.maxAge)         o.valid = false;
    }

    this.demands     = this.demands.filter(z => z.valid);
    this.supplies    = this.supplies.filter(z => z.valid);
    this.fvgs        = this.fvgs.filter(f => !f.filled);
    this.orderBlocks = this.orderBlocks.filter(o => o.valid);
  }

  // ─── Proximity Checks ────────────────────────────────────────────────────
  nearDemand(price)  { return this.demands.some(z => z.valid && price >= z.bottom - this.buffer && price <= z.top + this.buffer); }
  nearSupply(price)  { return this.supplies.some(z => z.valid && price >= z.bottom - this.buffer && price <= z.top + this.buffer); }
  nearBullFVG(price) { return this.fvgs.some(f => !f.filled && f.type === 'bull' && price >= f.bottom && price <= f.top + this.buffer); }
  nearBearFVG(price) { return this.fvgs.some(f => !f.filled && f.type === 'bear' && price >= f.bottom - this.buffer && price <= f.top); }
  nearBullOB(price)  { return this.orderBlocks.some(o => o.valid && o.type === 'bull' && price >= o.bottom - this.buffer && price <= o.top + this.buffer); }
  nearBearOB(price)  { return this.orderBlocks.some(o => o.valid && o.type === 'bear' && price >= o.bottom - this.buffer && price <= o.top + this.buffer); }

  // ─── Zone4Run Check ───────────────────────────────────────────────────────
  // ราคาอยู่ใน Zone4Run = FVG ที่อยู่ใน 50–61.8% ของ impulse
  // → นี่คือจุดเข้าที่ดีที่สุดตาม EBOOK คลิป 2
  nearBullZone4Run(price) {
    return this.fvgs.some(f =>
      !f.filled && f.type === 'bull' && f.zone4Run &&
      price >= f.bottom - this.buffer && price <= f.top + this.buffer
    );
  }

  nearBearZone4Run(price) {
    return this.fvgs.some(f =>
      !f.filled && f.type === 'bear' && f.zone4Run &&
      price >= f.bottom - this.buffer && price <= f.top + this.buffer
    );
  }

  // ดึง Zone4Run entry ที่ดีที่สุด (nearest)
  getBestZone4RunBull(price) {
    const z4rs = this.fvgs.filter(f => !f.filled && f.type === 'bull' && f.zone4Run);
    if (!z4rs.length) return null;
    return z4rs.reduce((best, f) => {
      const dist = Math.abs((f.top + f.bottom) / 2 - price);
      const bestDist = Math.abs((best.top + best.bottom) / 2 - price);
      return dist < bestDist ? f : best;
    });
  }

  getBestZone4RunBear(price) {
    const z4rs = this.fvgs.filter(f => !f.filled && f.type === 'bear' && f.zone4Run);
    if (!z4rs.length) return null;
    return z4rs.reduce((best, f) => {
      const dist = Math.abs((f.top + f.bottom) / 2 - price);
      const bestDist = Math.abs((best.top + best.bottom) / 2 - price);
      return dist < bestDist ? f : best;
    });
  }

  // ─── Get Zones ────────────────────────────────────────────────────────────
  getZones() {
    return {
      demands:     this.demands.filter(z => z.valid),
      supplies:    this.supplies.filter(z => z.valid),
      fvgs:        this.fvgs.filter(f => !f.filled),
      orderBlocks: this.orderBlocks.filter(o => o.valid),
      zone4Runs:   this.fvgs.filter(f => !f.filled && f.zone4Run),
      nearDemand:       (p) => this.nearDemand(p),
      nearSupply:       (p) => this.nearSupply(p),
      nearBullFVG:      (p) => this.nearBullFVG(p),
      nearBearFVG:      (p) => this.nearBearFVG(p),
      nearBullOB:       (p) => this.nearBullOB(p),
      nearBearOB:       (p) => this.nearBearOB(p),
      nearBullZone4Run: (p) => this.nearBullZone4Run(p),
      nearBearZone4Run: (p) => this.nearBearZone4Run(p),
      getBestZone4RunBull: (p) => this.getBestZone4RunBull(p),
      getBestZone4RunBear: (p) => this.getBestZone4RunBear(p)
    };
  }

  getStats() {
    return {
      demandCount:     this.demands.filter(z => z.valid).length,
      supplyCount:     this.supplies.filter(z => z.valid).length,
      fvgCount:        this.fvgs.filter(f => !f.filled).length,
      orderBlockCount: this.orderBlocks.filter(o => o.valid).length,
      zone4RunCount:   this.fvgs.filter(f => !f.filled && f.zone4Run).length
    };
  }

  reset() {
    this.demands = []; this.supplies = []; this.fvgs = []; this.orderBlocks = [];
  }
}

module.exports = ZoneEngine;
