const logger = require('../utils/logger');

class GridEngine {
  constructor(config) {
    this.config   = config;
    this.levels   = [];
    this.upperBound = 0;
    this.lowerBound = 0;
    this.isActive   = false;
  }

  buildGrid(currentPrice, atr = null) {
    const { gridLevels, spacing, autoRange, autoRangeMultiplier, autoRangePeriod } = this.config.grid;
    const effectiveSpacing = atr ? Math.max(spacing, atr) : spacing;

    if (autoRange) {
      const halfRange = (gridLevels / 2) * effectiveSpacing;
      this.upperBound = currentPrice + halfRange;
      this.lowerBound = currentPrice - halfRange;
    } else {
      this.upperBound = this.config.grid.upperBound || currentPrice + (gridLevels / 2) * effectiveSpacing;
      this.lowerBound = this.config.grid.lowerBound || currentPrice - (gridLevels / 2) * effectiveSpacing;
    }

    this.levels = [];
    let price = this.lowerBound;
    while (price <= this.upperBound + 0.001) {
      this.levels.push(parseFloat(price.toFixed(2)));
      price += effectiveSpacing;
    }

    this.isActive = true;
    logger.info(
      `Grid built: ${this.levels.length} levels [${this.lowerBound.toFixed(2)} - ${this.upperBound.toFixed(2)}] ` +
      `spacing=${effectiveSpacing.toFixed(2)}`
    );
    return this.levels;
  }

  getOrdersToPlace(currentPrice, existingOrders, existingPositions, signals) {
    const ordersToPlace = [];
    const { takeProfit, stopLoss, lotSize, lotMultiplier } = this.config.grid;

    const pendingPrices = new Set(existingOrders.map(o => parseFloat((o.price ?? o.openPrice)?.toFixed(2))));
    const openPrices    = new Set(existingPositions.map(p => parseFloat(p.openPrice?.toFixed(2))));

    this.levels.forEach((level, idx) => {
      if (pendingPrices.has(level) || openPrices.has(level)) return;

      const isBuyZone  = level < currentPrice;
      const isSellZone = level > currentPrice;

      if (isBuyZone && signals.allowBuy) {
        const tp = takeProfit > 0 ? level + takeProfit : 0;
        const sl = stopLoss  > 0 ? level - stopLoss  : 0;
        const lot = parseFloat((lotSize * Math.pow(lotMultiplier, idx % 3)).toFixed(2));
        ordersToPlace.push({
          type: 'buy_limit',
          price: level,
          lots: lot,
          tp,
          sl,
          comment: `GRID_BUY_${idx}`
        });
      }

      if (isSellZone && signals.allowSell) {
        const tp = takeProfit > 0 ? level - takeProfit : 0;
        const sl = stopLoss  > 0 ? level + stopLoss  : 0;
        const lot = parseFloat((lotSize * Math.pow(lotMultiplier, idx % 3)).toFixed(2));
        ordersToPlace.push({
          type: 'sell_limit',
          price: level,
          lots: lot,
          tp,
          sl,
          comment: `GRID_SELL_${idx}`
        });
      }
    });

    return ordersToPlace;
  }

  shouldRebuildGrid(currentPrice) {
    if (!this.isActive) return true;
    const outOfBounds = currentPrice > this.upperBound || currentPrice < this.lowerBound;
    // nearEdge: price is within 1 grid spacing of the boundary
    const spacing = this.levels.length > 1
      ? Math.abs(this.levels[1] - this.levels[0])
      : (this.config.grid.spacing || 5);
    const nearEdge = currentPrice > this.upperBound - spacing || currentPrice < this.lowerBound + spacing;
    return outOfBounds || nearEdge;
  }

  getGridStats(positions) {
    const buyPositions  = positions.filter(p => p.type === 'POSITION_TYPE_BUY');
    const sellPositions = positions.filter(p => p.type === 'POSITION_TYPE_SELL');
    const totalPnl      = positions.reduce((sum, p) => sum + (p.unrealizedProfit || 0), 0);

    return {
      levels:      this.levels.length,
      upperBound:  this.upperBound,
      lowerBound:  this.lowerBound,
      buyCount:    buyPositions.length,
      sellCount:   sellPositions.length,
      totalPnl:    parseFloat(totalPnl.toFixed(2))
    };
  }

  reset() {
    this.levels     = [];
    this.isActive   = false;
    this.upperBound = 0;
    this.lowerBound = 0;
  }
}

module.exports = GridEngine;
