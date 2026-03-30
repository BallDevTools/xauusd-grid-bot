const { EMA, SMA, RSI, ATR, BollingerBands, MACD } = require('technicalindicators');
const logger = require('../utils/logger');

// Market mode constants
const MODE = { TREND_UP: 'TREND_UP', TREND_DOWN: 'TREND_DOWN', SIDEWAY: 'SIDEWAY', NO_TRADE: 'NO_TRADE' };

class EAEngine {
  constructor(config) {
    this.config = config;
    this.signals = {
      mode:        MODE.NO_TRADE,
      trend:       'neutral',
      momentum:    'neutral',
      volatility:  'normal',
      allowBuy:    false,
      allowSell:   false,
      gridSpacing: config.grid.spacing,
      atrValue:    0,
      rsiValue:    50,
      macdHist:    0,
      bbUpper:     0,
      bbLower:     0,
      bbMid:       0,
      strength:    0
    };
  }

  // Main analysis — call once per candle close
  analyze(candles) {
    if (!candles || candles.length < 100) {
      logger.warn('Not enough candles for EA analysis');
      return this.signals;
    }

    const closes = candles.map(c => c.close);
    const highs  = candles.map(c => c.high);
    const lows   = candles.map(c => c.low);

    this._calcATR(highs, lows, closes);
    this._calcTrend(closes);
    this._calcMACD(closes);
    this._calcRSI(closes);
    this._calcBB(closes);
    this._detectMode();
    this._setGridParams();

    logger.info(
      `EA | mode:${this.signals.mode} trend:${this.signals.trend} ` +
      `rsi:${this.signals.rsiValue?.toFixed(1)} macd:${this.signals.macdHist?.toFixed(2)} ` +
      `atr:${this.signals.atrValue?.toFixed(2)} spacing:${this.signals.gridSpacing.toFixed(2)} ` +
      `buy:${this.signals.allowBuy} sell:${this.signals.allowSell}`
    );

    return { ...this.signals };
  }

  // ─── Private Calculations ────────────────────────────────────────────────

  _calcATR(highs, lows, closes) {
    const { atrPeriod, atrMultiplier, dynamicSpacing } = this.config.ea;
    const vals = ATR.calculate({ period: atrPeriod, high: highs, low: lows, close: closes });
    const atr  = vals[vals.length - 1];
    this.signals.atrValue = atr;

    if (dynamicSpacing) {
      // Grid spacing = 1.5–2.5x ATR (document recommendation)
      this.signals.gridSpacing = Math.max(
        this.config.grid.spacing,
        atr * atrMultiplier
      );
    }
  }

  _calcTrend(closes) {
    const { trendMaPeriod, trendMaType } = this.config.ea;
    const maFn  = trendMaType === 'SMA' ? SMA : EMA;
    const vals  = maFn.calculate({ period: trendMaPeriod, values: closes });
    const ma    = vals[vals.length - 1];
    const maPrev = vals[vals.length - 3]; // 3 bars ago for slope
    const price = closes[closes.length - 1];

    const maSlope = (ma - maPrev) / maPrev;

    if (price > ma && maSlope > 0) {
      this.signals.trend    = 'up';
      this.signals.strength = Math.min(Math.abs(maSlope) * 10000, 100);
    } else if (price < ma && maSlope < 0) {
      this.signals.trend    = 'down';
      this.signals.strength = Math.min(Math.abs(maSlope) * 10000, 100);
    } else {
      this.signals.trend    = 'neutral';
      this.signals.strength = 0;
    }
    this.signals.maValue = ma;
  }

  _calcMACD(closes) {
    const { macdFastPeriod, macdSlowPeriod, macdSignalPeriod } = this.config.ea;
    const vals = MACD.calculate({
      values:          closes,
      fastPeriod:      macdFastPeriod,
      slowPeriod:      macdSlowPeriod,
      signalPeriod:    macdSignalPeriod,
      SimpleMAOscillator: false,
      SimpleMASignal:     false
    });
    const last = vals[vals.length - 1];
    this.signals.macdHist   = last?.histogram ?? 0;
    this.signals.macdSignal = last?.signal    ?? 0;
    this.signals.macdLine   = last?.MACD      ?? 0;
  }

  _calcRSI(closes) {
    const vals = RSI.calculate({ period: this.config.ea.rsiPeriod, values: closes });
    this.signals.rsiValue = vals[vals.length - 1];
  }

  _calcBB(closes) {
    const { bbPeriod, bbStdDev } = this.config.ea;
    const vals = BollingerBands.calculate({ period: bbPeriod, values: closes, stdDev: bbStdDev });
    const last = vals[vals.length - 1];
    this.signals.bbUpper = last?.upper ?? 0;
    this.signals.bbLower = last?.lower ?? 0;
    this.signals.bbMid   = last?.middle ?? 0;
    // BB width as % of mid price — narrow = sideway
    this.signals.bbWidth = last ? (last.upper - last.lower) / last.middle : 0;
  }

  // ─── Market Mode Detection ───────────────────────────────────────────────

  _detectMode() {
    const { volatilityFilter, volatilityMinAtr, volatilityMaxAtr, sidewaySensitivity } = this.config.ea;
    const { atrValue, trend, macdHist, bbWidth } = this.signals;

    // Kill switch: extreme volatility
    if (volatilityFilter) {
      if (atrValue < volatilityMinAtr) { this.signals.mode = MODE.NO_TRADE; return; }
      if (atrValue > volatilityMaxAtr) { this.signals.mode = MODE.NO_TRADE; return; }
    }

    // Sideway detection: BB narrow + MACD histogram weak + trend neutral
    const isMacdWeak  = Math.abs(macdHist) < atrValue * 0.05;
    const isBbNarrow  = bbWidth < sidewaySensitivity;
    const isTrendWeak = trend === 'neutral';

    if (isBbNarrow && isMacdWeak && isTrendWeak) {
      this.signals.mode = MODE.SIDEWAY;
      return;
    }

    // Trend mode
    if (trend === 'up'   && macdHist > 0) { this.signals.mode = MODE.TREND_UP;   return; }
    if (trend === 'down' && macdHist < 0) { this.signals.mode = MODE.TREND_DOWN; return; }

    // Ambiguous — safer to not trade
    this.signals.mode = MODE.NO_TRADE;
  }

  // ─── Grid Direction per Mode ─────────────────────────────────────────────

  _setGridParams() {
    const { mode, rsiValue, bbUpper, bbLower } = this.signals;
    const { rsiOverbought, rsiOversold } = this.config.ea;
    const currentPrice = this.signals.bbMid; // proxy for current price in backtest

    this.signals.allowBuy  = false;
    this.signals.allowSell = false;

    if (mode === MODE.NO_TRADE) return;

    if (mode === MODE.TREND_UP) {
      // Only buy side — wait for RSI pullback (rsi < 60)
      this.signals.allowBuy  = rsiValue <= rsiOverbought;
      this.signals.allowSell = false;
    }

    if (mode === MODE.TREND_DOWN) {
      // Only sell side — wait for RSI bounce (rsi > 40)
      this.signals.allowBuy  = false;
      this.signals.allowSell = rsiValue >= rsiOversold;
    }

    if (mode === MODE.SIDEWAY) {
      // Both sides — enter near BB bands
      this.signals.allowBuy  = rsiValue <= rsiOversold;  // near BB lower
      this.signals.allowSell = rsiValue >= rsiOverbought; // near BB upper
    }
  }

  getSignals()  { return { ...this.signals }; }
  getMode()     { return this.signals.mode; }
  isNoTrade()   { return this.signals.mode === MODE.NO_TRADE; }
}

module.exports = EAEngine;
module.exports.MODE = MODE;
