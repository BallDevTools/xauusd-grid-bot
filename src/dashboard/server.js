const express  = require('express');
const http     = require('http');
const socketIo = require('socket.io');
const path     = require('path');
const fs       = require('fs');
const multer   = require('multer');
const logger   = require('../utils/logger');

const upload = multer({
  dest: path.join(__dirname, '../../data/upload/'),
  fileFilter: (req, file, cb) => {
    cb(null, file.originalname.endsWith('.csv'));
  },
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB max
});

class DashboardServer {
  constructor(port = 3000) {
    this.port   = port;
    this.app    = express();
    this.server = http.createServer(this.app);
    this.io     = socketIo(this.server);
    this.bot    = null;

    this._setupMiddleware();
    this._setupRoutes();
    this._setupSocket();
  }

  setBot(bot) { this.bot = bot; }
  setLastBacktest(results) { this._lastBacktest = results; }

  start() {
    this.server.listen(this.port, () => {
      logger.info(`Dashboard running at http://localhost:${this.port}`);
    });
  }

  // ─── Middleware ───────────────────────────────────────────────────────────
  _setupMiddleware() {
    this.app.use(express.json());
    this.app.use(express.static(path.join(__dirname, 'public')));
  }

  // ─── Auth middleware — ตรวจ Bearer token สำหรับ write routes ──────────────
  _authMiddleware(req, res, next) {
    const secret = process.env.DASHBOARD_SECRET;
    if (!secret) return next();  // ถ้าไม่ set = ไม่ต้อง auth

    const auth = req.headers.authorization;
    if (!auth || auth !== `Bearer ${secret}`) {
      return res.status(401).json({ error: 'Unauthorized — set Authorization: Bearer <DASHBOARD_SECRET>' });
    }
    next();
  }

  // ─── Routes ───────────────────────────────────────────────────────────────
  _setupRoutes() {
    const auth = this._authMiddleware.bind(this);

    // ── Public endpoints ──
    this.app.get('/api/stats', (req, res) => {
      if (this.bot) {
        res.json(this.bot.getStats());
      } else {
        res.json({ status: 'Bot not running' });
      }
    });

    this.app.get('/api/settings', (req, res) => {
      const file = req.query.config || 'settings.json';
      const settingsPath = path.join(__dirname, '../config', file);
      res.json(JSON.parse(fs.readFileSync(settingsPath, 'utf8')));
    });

    this.app.get('/api/configs', (req, res) => {
      const configDir = path.join(__dirname, '../config');
      const files = fs.readdirSync(configDir)
        .filter(f => f.startsWith('settings') && f.endsWith('.json'))
        .map(f => ({ file: f, label: f.replace('settings_', '').replace('settings', 'XAUUSD').replace('.json', '').toUpperCase() }));
      res.json(files);
    });

    this.app.get('/api/datafiles', (req, res) => {
      const dirs = ['data/historical', 'data/backtest'];
      const files = [];
      for (const dir of dirs) {
        const abs = path.join(__dirname, '../../', dir);
        if (!fs.existsSync(abs)) continue;
        fs.readdirSync(abs)
          .filter(f => f.endsWith('.csv'))
          .forEach(f => files.push({ file: `${dir}/${f}`, label: f.replace('.csv', '') }));
      }
      res.json(files);
    });

    // ── CSV Upload + Backtest ──────────────────────────────────────────
    this.app.post('/api/upload-backtest', upload.single('csv'), async (req, res) => {
      if (!req.file) return res.status(400).json({ success: false, error: 'No CSV file uploaded' });

      const filename = req.file.originalname.toLowerCase();
      const uploadedPath = req.file.path;

      // Rename to original filename for clarity
      const destPath = path.join(__dirname, '../../data/upload/', req.file.originalname);
      fs.renameSync(uploadedPath, destPath);

      // Auto-detect symbol from filename
      let configFile = 'settings.json';
      if (filename.includes('btc')) configFile = 'settings_btc.json';

      // Load config
      const configPath = path.join(__dirname, '../config', configFile);
      if (!fs.existsSync(configPath)) {
        return res.status(400).json({ success: false, error: `Config not found: ${configFile}` });
      }
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

      // Override csvPath and balance if provided
      config.backtest = {
        ...config.backtest,
        csvPath: `data/upload/${req.file.originalname}`,
        dataSource: 'csv'
      };
      const balance = parseFloat(req.body.balance);
      if (!isNaN(balance) && balance > 0) config.backtest.initialBalance = balance;

      try {
        const BacktestEngine = require('../backtest/BacktestEngine');
        const engine = new BacktestEngine(config);
        logger.info(`Running backtest: ${req.file.originalname} (${configFile})`);
        const results = await engine.run();
        this.setLastBacktest(results);
        this.broadcast('backtestResult', { success: true, results });
        const equityCurve = results.equityCurve;
        delete results.equityCurve;
        res.json({ success: true, results, symbol: config.symbol, configFile, equityCurveLength: equityCurve?.length ?? 0 });
      } catch (err) {
        logger.error(`Upload backtest error: ${err.message}`);
        res.status(500).json({ success: false, error: err.message });
      }
    });

    // ── Protected endpoints (require auth if DASHBOARD_SECRET is set) ──
    this.app.post('/api/settings', auth, (req, res) => {
      const settingsPath = path.join(__dirname, '../config/settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify(req.body, null, 2));
      logger.info('Settings saved via dashboard');
      res.json({ success: true, message: 'Settings saved. Restart bot to apply.' });
    });

    this.app.post('/api/backtest', auth, async (req, res) => {
      try {
        const { configFile, ...overrides } = req.body || {};
        const file = configFile || 'settings.json';
        const filePath = path.join(__dirname, '../config', file);
        if (!fs.existsSync(filePath)) {
          return res.status(400).json({ success: false, error: `Config file not found: ${file}` });
        }
        const baseConfig = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        let config = baseConfig;
        if (Object.keys(overrides).length > 0) {
          config = { ...baseConfig };
          for (const [k, v] of Object.entries(overrides)) {
            if (v && typeof v === 'object' && !Array.isArray(v) && config[k]) {
              config[k] = { ...config[k], ...v };
            } else {
              config[k] = v;
            }
          }
        }

        const BacktestEngine = require('../backtest/BacktestEngine');
        const engine = new BacktestEngine(config);

        logger.info('Running backtest via API...');
        const results = await engine.run();

        // Remove large equity curve from inline response
        const equityCurve = results.equityCurve;
        delete results.equityCurve;

        res.json({ success: true, results, equityCurveLength: equityCurve.length });
      } catch (err) {
        logger.error(`Backtest API error: ${err.message}`);
        res.status(500).json({ success: false, error: err.message });
      }
    });

    this.app.post('/api/bot/:action', auth, async (req, res) => {
      const { action } = req.params;
      if (!this.bot) return res.status(400).json({ error: 'Bot not initialized' });

      if (action === 'stop') {
        await this.bot.stop();
        res.json({ success: true, message: 'Bot stopped' });
      } else {
        res.status(400).json({ error: `Unknown action: ${action}` });
      }
    });

    // ── Health check ──
    this.app.get('/api/health', (req, res) => {
      res.json({ status: 'ok', uptime: process.uptime() });
    });
  }

  // ─── WebSocket ────────────────────────────────────────────────────────────
  _setupSocket() {
    this.io.on('connection', (socket) => {
      logger.info('Dashboard client connected');

      // Send current stats immediately on connect
      if (this.bot) {
        socket.emit('stats', this.bot.getStats());
      }
      // Replay last backtest result for late-joining clients
      if (this._lastBacktest) {
        socket.emit('backtestResult', { success: true, results: this._lastBacktest });
      }

      socket.on('disconnect', () => {
        logger.info('Dashboard client disconnected');
      });
    });
  }

  broadcast(event, data) {
    this.io.emit(event, data);
  }
}

module.exports = DashboardServer;

// Run standalone
if (require.main === module) {
  const server = new DashboardServer(process.env.DASHBOARD_PORT || 3000);
  server.start();
}
