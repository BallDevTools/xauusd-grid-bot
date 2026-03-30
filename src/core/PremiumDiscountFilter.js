/**
 * PremiumDiscountFilter — Fibonacci Premium / Discount
 *
 * Clip 1: Fib 50% แบ่ง premium/discount
 * Clip 2: Zone4Run = ราคาอยู่ใน 50–61.8% retracement band (โซนสีแดง)
 *          → จุดเข้าที่มี RR สูงสุด เพราะ discount + FVG ซ้อนกัน
 */
class PremiumDiscountFilter {
  constructor(config) {
    this.cfg         = config.premiumDiscount || {};
    this.rangeHigh   = 0;
    this.rangeLow    = 0;
    this.fibLevels   = {};
    this.initialized = false;
  }

  // เซต range จาก SMCEngine.bosHigh / bosLow
  setRange(high, low) {
    if (!high || !low || high <= low) return;
    this.rangeHigh = high;
    this.rangeLow  = low;
    const range    = high - low;

    this.fibLevels = {
      0.0:   low,
      0.236: parseFloat((low + range * 0.236).toFixed(2)),
      0.382: parseFloat((low + range * 0.382).toFixed(2)),
      0.5:   parseFloat((low + range * 0.5).toFixed(2)),
      0.618: parseFloat((low + range * 0.618).toFixed(2)),
      0.786: parseFloat((low + range * 0.786).toFixed(2)),
      1.0:   high
    };

    this.initialized = true;
  }

  // ── ตรวจสอบโซน ────────────────────────────────────────────────────────
  isPremium(price) {
    if (!this.initialized) return true;
    return price > this.fibLevels[0.5];
  }

  isDiscount(price) {
    if (!this.initialized) return true;
    return price < this.fibLevels[0.5];
  }

  // ── Zone4Run: ราคาอยู่ใน 50–61.8% retracement band ─────────────────────
  // Buy  Zone4Run: retracement ลงมาที่ 50–61.8% จาก BOS high → price ใน [fib38.2, fib50]
  // Sell Zone4Run: retracement ขึ้นมาที่ 50–61.8% จาก BOS low  → price ใน [fib50, fib61.8]
  isZone4RunBuy(price) {
    if (!this.initialized) return false;
    const lower = this.fibLevels[0.382];  // 61.8% retracement from high = fib 38.2% from low
    const upper = this.fibLevels[0.5];    // 50% retracement
    return price >= lower && price <= upper;
  }

  isZone4RunSell(price) {
    if (!this.initialized) return false;
    const lower = this.fibLevels[0.5];   // 50% retracement from low
    const upper = this.fibLevels[0.618]; // 61.8% retracement = 38.2% from high
    return price >= lower && price <= upper;
  }

  // ดึง price ที่ Fib level
  getFibPrice(ratio) {
    if (!this.initialized) return 0;
    return this.fibLevels[ratio]
      ?? parseFloat((this.rangeLow + (this.rangeHigh - this.rangeLow) * ratio).toFixed(2));
  }

  // ข้อมูลครบสำหรับ logging / dashboard
  getInfo(price) {
    if (!this.initialized) {
      return {
        initialized: false, isPremium: true, isDiscount: true,
        isZone4RunBuy: false, isZone4RunSell: false, fibPct: 50
      };
    }

    const range  = this.rangeHigh - this.rangeLow;
    const fibPct = range > 0
      ? parseFloat(((price - this.rangeLow) / range * 100).toFixed(1))
      : 50;

    return {
      initialized:    true,
      isPremium:      price > this.fibLevels[0.5],
      isDiscount:     price < this.fibLevels[0.5],
      isZone4RunBuy:  this.isZone4RunBuy(price),
      isZone4RunSell: this.isZone4RunSell(price),
      fibPct,
      rangeHigh:  this.rangeHigh,
      rangeLow:   this.rangeLow,
      midpoint:   this.fibLevels[0.5],
      fib382:     this.fibLevels[0.382],
      fib618:     this.fibLevels[0.618]
    };
  }

  reset() {
    this.rangeHigh = 0; this.rangeLow = 0; this.fibLevels = {}; this.initialized = false;
  }
}

module.exports = PremiumDiscountFilter;
