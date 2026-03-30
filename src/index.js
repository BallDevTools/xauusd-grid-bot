require('dotenv').config();
const fs   = require('fs');
const path = require('path');

const logger            = require('./utils/logger');
const MT5Connector      = require('./connectors/MT5Connector');
const PaperConnector    = require('./connectors/PaperConnector');
const SignalConnector   = require('./connectors/SignalConnector');
const XAUUSDGrid        = require('./strategies/XAUUSDGrid');
const BacktestEngine    = require('./backtest/BacktestEngine');
const DashboardServer   = require('./dashboard/server');
const DailyReporter     = require('./utils/DailyReporter');

// Parse CLI args
const args       = process.argv.slice(2);
const modeArg    = args.find(a => a.startsWith('--mode='));
const configArg  = args.find(a => a.startsWith('--config='));
const MODE       = modeArg
  ? modeArg.split('=')[1]
  : (process.env.BOT_MODE || 'backtest');

async function loadConfig() {
  const configFile = configArg
    ? configArg.split('=')[1]
    : 'settings.json';
  const configPath = path.join(__dirname, 'config', configFile);
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

// ─── BACKTEST ────────────────────────────────────────────────────────────────
async function runBacktest(config) {
  logger.info('=== MODE: BACKTEST ===');

  const dashboard = new DashboardServer(process.env.DASHBOARD_PORT || 9000);
  dashboard.start();

  // Run initial backtest
  const engine = new BacktestEngine(config);
  const results = await engine.run();
  dashboard.setLastBacktest(results);
  dashboard.broadcast('backtestResult', { success: true, results });

  logger.info('Dashboard ready — open http://localhost:' + (process.env.DASHBOARD_PORT || 9000));
  logger.info('Press Ctrl+C to exit');
  // Keep process alive so dashboard stays up
}

// ─── LIVE TRADING ─────────────────────────────────────────────────────────────
async function runLive(config) {
  logger.info('=== MODE: LIVE TRADING ===');

  const token     = process.env.META_API_TOKEN;
  const accountId = process.env.MT5_ACCOUNT_ID;

  if (!token || !accountId) {
    logger.error('META_API_TOKEN and MT5_ACCOUNT_ID must be set in .env');
    process.exit(1);
  }

  const connector = new MT5Connector(token, accountId);
  await connector.connect();

  const strategy  = new XAUUSDGrid(config, connector);
  const dashboard = new DashboardServer(process.env.DASHBOARD_PORT || 3000);
  dashboard.setBot(strategy);
  dashboard.start();

  await strategy.start();

  // Daily Report
  const reporter = new DailyReporter(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_CHAT_ID);
  reporter.start(() => ({ ...strategy.getStats(), mode: 'live' }));

  const INTERVAL = 15000;
  const timer = setInterval(async () => {
    try {
      const price   = await connector.getSymbolPrice(config.symbol);
      const candles = await connector.getCandles(config.symbol, config.timeframe, 200);

      await strategy.onTick(price.bid);
      await strategy.onCandleClose(candles);

      const stats = strategy.getStats();
      dashboard.broadcast('stats', stats);
    } catch (err) {
      logger.error(`Main loop error: ${err.message}`);

      // Auto-reconnect on connection errors
      if (err.message?.toLowerCase().includes('connect') ||
          err.message?.toLowerCase().includes('not connect')) {
        logger.warn('Attempting reconnect...');
        try {
          await connector.reconnect();
          logger.info('Reconnected successfully');
        } catch (reconnErr) {
          logger.error(`Reconnect failed: ${reconnErr.message}`);
        }
      }
    }
  }, INTERVAL);

  // Graceful shutdown
  process.on('SIGINT', async () => {
    logger.info('Shutting down live bot...');
    clearInterval(timer);
    reporter.stop();
    await strategy.stop();
    await connector.disconnect();
    process.exit(0);
  });
}

// ─── PAPER TRADING ───────────────────────────────────────────────────────────
async function runPaper(config) {
  logger.info('=== MODE: PAPER TRADING ===');
  logger.info('Connects to MT5 for real prices. Orders are simulated — no real trades sent.');

  const token     = process.env.META_API_TOKEN;
  const accountId = process.env.MT5_ACCOUNT_ID;

  if (!token || !accountId) {
    logger.error('META_API_TOKEN and MT5_ACCOUNT_ID must be set in .env');
    process.exit(1);
  }

  const realConnector = new MT5Connector(token, accountId);
  await realConnector.connect();

  const initialBalance = config.backtest?.initialBalance || 10000;
  const paper          = new PaperConnector(realConnector, initialBalance);

  const strategy  = new XAUUSDGrid(config, paper);
  const dashboard = new DashboardServer(process.env.DASHBOARD_PORT || 3000);
  dashboard.setBot(strategy);
  dashboard.start();

  await strategy.start();

  // Daily Report
  const reporter = new DailyReporter(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_CHAT_ID);
  reporter.start(() => ({ ...paper.getPaperStats(), mode: 'paper' }));

  const INTERVAL = 15000;
  const timer = setInterval(async () => {
    try {
      const priceData = await realConnector.getSymbolPrice(config.symbol);
      const bid       = priceData.bid;
      const ask       = priceData.ask;

      // Simulate limit order fills against real price
      paper.simulateFills(bid, ask, config.symbol);

      const candles = await realConnector.getCandles(config.symbol, config.timeframe, 200);

      await strategy.onTick(bid);
      await strategy.onCandleClose(candles);

      const stats      = strategy.getStats();
      const paperStats = paper.getPaperStats();

      dashboard.broadcast('stats', { ...stats, paper: paperStats });

      logger.info(
        `[PAPER] ${config.symbol} bid=${bid} | ` +
        `Balance: $${paperStats.virtualBalance.toFixed(2)} | ` +
        `Equity: $${paperStats.virtualEquity.toFixed(2)} | ` +
        `Positions: ${paperStats.openPositions}`
      );
    } catch (err) {
      logger.error(`Paper loop error: ${err.message}`);

      if (err.message?.toLowerCase().includes('connect')) {
        try { await realConnector.reconnect(); } catch { /* ignore */ }
      }
    }
  }, INTERVAL);

  process.on('SIGINT', async () => {
    logger.info('Paper trading stopped');
    clearInterval(timer);
    reporter.stop();
    const ps = paper.getPaperStats();
    logger.info(`Final paper stats: Balance $${ps.virtualBalance.toFixed(2)} | Trades ${ps.totalTrades} | PnL $${ps.totalPnl.toFixed(2)}`);
    await strategy.stop();
    await realConnector.disconnect();
    process.exit(0);
  });
}

// ─── SIGNAL MODE ─────────────────────────────────────────────────────────────
async function runSignal(config) {
  logger.info('=== MODE: SIGNAL (Telegram Alerts) ===');
  logger.info('Real prices from MT5. Signals sent to Telegram. No real orders placed.');

  const token     = process.env.META_API_TOKEN;
  const accountId = process.env.MT5_ACCOUNT_ID;
  const tgToken   = process.env.TELEGRAM_BOT_TOKEN;
  const tgChat    = process.env.TELEGRAM_CHAT_ID;

  if (!token || !accountId) {
    logger.error('META_API_TOKEN and MT5_ACCOUNT_ID must be set in .env');
    process.exit(1);
  }
  if (!tgToken || !tgChat) {
    logger.error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set in .env');
    process.exit(1);
  }

  const realConnector = new MT5Connector(token, accountId);
  await realConnector.connect();

  const initialBalance = config.backtest?.initialBalance || 10000;
  const tgConfig       = { botToken: tgToken, chatId: tgChat };
  const signal         = new SignalConnector(realConnector, initialBalance, tgConfig);

  // ให้ config บอกว่า notifications เปิด เพื่อให้ XAUUSDGrid ส่ง Telegram ด้วย
  config.notifications = {
    enabled:  true,
    telegram: { enabled: true, botToken: tgToken, chatId: tgChat }
  };

  const strategy  = new XAUUSDGrid(config, signal);
  const dashboard = new DashboardServer(process.env.DASHBOARD_PORT || 3000);
  dashboard.setBot(strategy);
  dashboard.start();

  await strategy.start();

  // Daily Report
  const reporter = new DailyReporter(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_CHAT_ID);
  reporter.start(() => ({ ...signal.getPaperStats(), mode: 'signal' }));

  const INTERVAL = 15000;
  const timer = setInterval(async () => {
    try {
      const priceData = await realConnector.getSymbolPrice(config.symbol);
      const bid       = priceData.bid;
      const ask       = priceData.ask;

      signal.simulateFills(bid, ask, config.symbol);

      const candles = await realConnector.getCandles(config.symbol, config.timeframe, 200);
      await strategy.onTick(bid);
      await strategy.onCandleClose(candles);

      const stats = strategy.getStats();
      dashboard.broadcast('stats', { ...stats, paper: signal.getPaperStats() });

      logger.info(
        `[SIGNAL] ${config.symbol} bid=${bid} | ` +
        `VirtualBalance: $${signal.virtualBalance.toFixed(2)} | ` +
        `Positions: ${signal.positions.length} | Orders: ${signal.orders.length}`
      );
    } catch (err) {
      logger.error(`Signal loop error: ${err.message}`);
      if (err.message?.toLowerCase().includes('connect')) {
        try { await realConnector.reconnect(); } catch { /* ignore */ }
      }
    }
  }, INTERVAL);

  process.on('SIGINT', async () => {
    logger.info('Signal bot stopped');
    clearInterval(timer);
    reporter.stop();
    const ps = signal.getPaperStats();
    logger.info(`Session: Trades ${ps.totalTrades} | PnL $${ps.totalPnl.toFixed(2)}`);
    await strategy.stop();
    await realConnector.disconnect();
    process.exit(0);
  });
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
(async () => {
  try {
    const config = await loadConfig();
    logger.info(`XAUUSD Grid+EA+SMC Bot | Mode: ${MODE.toUpperCase()}`);

    if (MODE === 'backtest') {
      await runBacktest(config);
    } else if (MODE === 'live') {
      await runLive(config);
    } else if (MODE === 'paper') {
      await runPaper(config);
    } else if (MODE === 'signal') {
      await runSignal(config);
    } else {
      logger.error(`Unknown mode: ${MODE}. Use: backtest | live | paper | signal`);
      process.exit(1);
    }
  } catch (err) {
    logger.error(`Fatal error: ${err.message}`);
    logger.error(err.stack);
    process.exit(1);
  }
})();
