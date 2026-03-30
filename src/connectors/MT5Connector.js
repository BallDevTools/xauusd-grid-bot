const MetaApi = require('metaapi.cloud-sdk').default;
const logger  = require('../utils/logger');

class MT5Connector {
  constructor(token, accountId) {
    this.token       = token;
    this.accountId   = accountId;
    this.api         = null;
    this.account     = null;
    this.connection  = null;
    this.isConnected = false;
  }

  // ─── Connection ───────────────────────────────────────────────────────────
  async connect() {
    try {
      this.api     = new MetaApi(this.token);
      this.account = await this.api.metatraderAccountApi.getAccount(this.accountId);

      if (this.account.state !== 'DEPLOYED') {
        logger.info('Deploying MT5 account...');
        await this.account.deploy();
      }

      logger.info('Connecting to MT5...');
      await this.account.waitConnected();

      this.connection = this.account.getRPCConnection();
      await this.connection.connect();
      await this.connection.waitSynchronized();

      this.isConnected = true;
      logger.info('MT5 connected and synchronized');
      return true;
    } catch (err) {
      logger.error(`MT5 connection failed: ${err.message}`);
      throw err;
    }
  }

  async disconnect() {
    if (this.connection) {
      await this.connection.close();
      this.isConnected = false;
      logger.info('MT5 disconnected');
    }
  }

  // ─── Reconnect with exponential backoff ──────────────────────────────────
  async reconnect(maxAttempts = 5) {
    this.isConnected = false;
    logger.warn('Attempting to reconnect to MT5...');

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await this.connect();
        logger.info(`MT5 reconnected (attempt ${attempt})`);
        return true;
      } catch (err) {
        const delay = Math.min(5000 * attempt, 30000);
        logger.warn(`Reconnect attempt ${attempt}/${maxAttempts} failed — retrying in ${delay / 1000}s`);
        if (attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, delay));
        }
      }
    }

    throw new Error('MT5 reconnect failed after all attempts');
  }

  // ─── Generic retry wrapper ────────────────────────────────────────────────
  async _withRetry(fn, label = 'API call') {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (!this.isConnected) await this.reconnect();
        return await fn();
      } catch (err) {
        if (attempt === 3) throw err;
        logger.warn(`${label} failed (attempt ${attempt}): ${err.message}`);
        await new Promise(r => setTimeout(r, 1000 * attempt));
      }
    }
  }

  // ─── Account ──────────────────────────────────────────────────────────────
  async getAccountInfo() {
    return this._withRetry(
      () => this.connection.getAccountInformation(),
      'getAccountInfo'
    );
  }

  // ─── Market Data ──────────────────────────────────────────────────────────
  async getSymbolPrice(symbol) {
    return this._withRetry(
      () => this.connection.getSymbolPrice(symbol, false),
      'getSymbolPrice'
    );
  }

  async getSymbolSpecification(symbol) {
    return this._withRetry(
      () => this.connection.getSymbolSpecification(symbol),
      'getSymbolSpecification'
    );
  }

  _toApiTimeframe(tf) {
    const map = { M1:'1m', M2:'2m', M3:'3m', M4:'4m', M5:'5m', M6:'6m', M10:'10m', M12:'12m', M15:'15m', M20:'20m', M30:'30m', H1:'1h', H2:'2h', H3:'3h', H4:'4h', H6:'6h', H8:'8h', H12:'12h', D1:'1d', W1:'1w', MN:'1mn' };
    return map[tf] || tf;
  }

  async getCandles(symbol, timeframe, count = 500) {
    const key = `${symbol}_${timeframe}`;

    // Init buffer จาก CSV ครั้งแรก
    if (!this._candleBuffers) this._candleBuffers = {};
    if (!this._candleBuffers[key]) {
      this._candleBuffers[key] = this._getCandlesFromCSV(symbol, timeframe, count);
      logger.info(`Candle buffer initialized: ${this._candleBuffers[key].length} bars from CSV`);
    }

    // ดึงแท่งปัจจุบันจาก MT5 จริง แล้ว append เข้า buffer
    try {
      const live = await this.connection.getCandle(symbol, this._toApiTimeframe(timeframe), true);
      if (live && live.time) {
        const buf  = this._candleBuffers[key];
        const last = buf[buf.length - 1];
        const liveTime = new Date(live.time).getTime();
        const lastTime = last ? new Date(last.time).getTime() : 0;

        if (liveTime > lastTime) {
          // แท่งใหม่ — append
          buf.push({ time: new Date(live.time), open: live.open, high: live.high, low: live.low, close: live.close, volume: live.tickVolume || 0 });
          logger.debug(`New candle appended: ${symbol} ${timeframe} @ ${live.time}`);
        } else if (liveTime === lastTime) {
          // อัปเดตแท่งปัจจุบัน
          buf[buf.length - 1] = { time: new Date(live.time), open: live.open, high: live.high, low: live.low, close: live.close, volume: live.tickVolume || 0 };
        }

        // Keep rolling window
        if (buf.length > count + 50) this._candleBuffers[key] = buf.slice(-count);
      }
    } catch (err) {
      logger.warn(`getCandle live failed: ${err.message} — using buffer`);
    }

    return this._candleBuffers[key].slice(-count);
  }

  _getCandlesFromCSV(symbol, timeframe, count) {
    const fs   = require('fs');
    const path = require('path');
    const { parse } = require('csv-parse/sync');

    // หาไฟล์ CSV ตาม symbol
    const sym  = symbol.replace(/m$/, '').toUpperCase(); // BTCUSDm → BTCUSD
    const file = path.join(__dirname, '../../data/historical', `${sym}_${timeframe}.csv`);

    if (!fs.existsSync(file)) {
      logger.warn(`CSV not found: ${file} — returning empty candles`);
      return [];
    }

    const content   = fs.readFileSync(file, 'utf8');
    const delimiter = content.includes('\t') ? '\t' : ',';
    const records   = parse(content, { columns: true, skip_empty_lines: true, trim: true, delimiter });

    const candles = records.map(row => {
      const dateStr = row['<DATE>'] || row.date || row.Date || '';
      const timeStr = row['<TIME>'] || '';
      let time;
      if (row['<DATE>']) {
        time = new Date(`${dateStr.replace(/\./g, '-')}T${timeStr || '00:00:00'}`);
      } else {
        time = new Date(dateStr);
      }
      return {
        time,
        open:   parseFloat(row['<OPEN>']  || row.open  || row.Open),
        high:   parseFloat(row['<HIGH>']  || row.high  || row.High),
        low:    parseFloat(row['<LOW>']   || row.low   || row.Low),
        close:  parseFloat(row['<CLOSE>'] || row.close || row.Close),
        volume: parseFloat(row['<TICKVOL>'] || row.volume || 0)
      };
    }).filter(c => !isNaN(c.open) && !isNaN(c.time.getTime()));

    return candles.slice(-count);
  }

  // ─── Positions & Orders ───────────────────────────────────────────────────
  async getPositions() {
    const info = await this._withRetry(
      () => this.connection.getPositions(),
      'getPositions'
    );
    return info || [];
  }

  async getOrders() {
    const orders = await this._withRetry(
      () => this.connection.getOrders(),
      'getOrders'
    );
    return orders || [];
  }

  // ─── Order Placement ──────────────────────────────────────────────────────
  async placeMarketOrder(symbol, type, lots, sl = 0, tp = 0, comment = '') {
    return this._withRetry(async () => {
      const slOpt = sl > 0 ? sl : undefined;
      const tpOpt = tp > 0 ? tp : undefined;
      const opts  = { comment };
      const result = type === 'buy'
        ? await this.connection.createMarketBuyOrder(symbol, lots, slOpt, tpOpt, opts)
        : await this.connection.createMarketSellOrder(symbol, lots, slOpt, tpOpt, opts);
      logger.info(`Market ${type} order placed: ${lots} lots @ market, ticket=${result.orderId}`);
      return result;
    }, 'placeMarketOrder');
  }

  async placeLimitOrder(symbol, type, lots, price, sl = 0, tp = 0, comment = '') {
    return this._withRetry(async () => {
      const slOpt = sl > 0 ? sl : undefined;
      const tpOpt = tp > 0 ? tp : undefined;
      const opts  = { comment };
      const result = type === 'buy'
        ? await this.connection.createLimitBuyOrder(symbol, lots, price, slOpt, tpOpt, opts)
        : await this.connection.createLimitSellOrder(symbol, lots, price, slOpt, tpOpt, opts);
      logger.info(`Limit ${type} order placed: ${lots} lots @ ${price}, ticket=${result.orderId}`);
      return result;
    }, 'placeLimitOrder');
  }

  // ─── Position Management ──────────────────────────────────────────────────
  async closePosition(positionId) {
    return this._withRetry(async () => {
      const result = await this.connection.closePosition(positionId, {});
      logger.info(`Position ${positionId} closed`);
      return result;
    }, 'closePosition');
  }

  async closeAllPositions(symbol) {
    const positions       = await this.getPositions();
    const symbolPositions = positions.filter(p => p.symbol === symbol);
    for (const pos of symbolPositions) {
      await this.closePosition(pos.id);
    }
    logger.info(`Closed ${symbolPositions.length} positions for ${symbol}`);
  }

  // ─── Order Management ────────────────────────────────────────────────────
  async cancelOrder(orderId) {
    return this._withRetry(
      () => this.connection.cancelOrder(orderId),
      'cancelOrder'
    );
  }

  async cancelAllOrders(symbol) {
    const orders       = await this.getOrders();
    const symbolOrders = orders.filter(o => o.symbol === symbol);
    for (const order of symbolOrders) {
      await this.cancelOrder(order.id);
    }
    logger.info(`Cancelled ${symbolOrders.length} pending orders for ${symbol}`);
  }

  // ─── History ──────────────────────────────────────────────────────────────
  async getHistoricalTrades(symbol, startDate, endDate) {
    return this._withRetry(
      () => this.account.getDealsByTimeRange(startDate, endDate),
      'getHistoricalTrades'
    );
  }

  _checkConnection() {
    if (!this.isConnected) throw new Error('MT5 not connected. Call connect() first.');
  }
}

module.exports = MT5Connector;
