const cron   = require('node-cron');
const { sendMessage } = require('./telegram');
const logger = require('./logger');

/**
 * DailyReporter — ส่งสรุปผลรายวันผ่าน Telegram
 * รันทุกวันตอน 23:59 (server time)
 */
class DailyReporter {
  constructor(tgToken, tgChatId) {
    this.token  = tgToken;
    this.chatId = tgChatId;
    this.task   = null;

    // snapshot ตอนเริ่มต้นวัน
    this._dayStartBalance = null;
    this._dayTrades       = [];
  }

  start(getStatsFn) {
    if (!this.token || !this.chatId) {
      logger.warn('DailyReporter: Telegram not configured — skip');
      return;
    }

    // Reset snapshot ตอนเที่ยงคืน
    cron.schedule('0 0 * * *', () => {
      const s = getStatsFn();
      this._dayStartBalance = s.balance ?? s.virtualBalance ?? null;
      this._dayTrades       = [];
      logger.info('DailyReporter: new day snapshot taken');
    });

    // ส่ง report ทุกวัน 23:59
    this.task = cron.schedule('59 23 * * *', async () => {
      try {
        const s   = getStatsFn();
        const msg = this._buildMessage(s);
        await sendMessage(this.token, this.chatId, msg);
        logger.info('DailyReporter: report sent');
      } catch (err) {
        logger.error(`DailyReporter: ${err.message}`);
      }
    });

    logger.info('DailyReporter: scheduled daily report at 23:59');
  }

  stop() {
    if (this.task) this.task.stop();
  }

  _buildMessage(s) {
    const now      = new Date();
    const dateStr  = now.toLocaleDateString('th-TH', { year: 'numeric', month: 'long', day: 'numeric' });
    const balance  = s.balance ?? s.virtualBalance ?? 0;
    const equity   = s.equity  ?? s.virtualEquity  ?? balance;
    const dayStart = this._dayStartBalance ?? balance;
    const dayPnl   = balance - dayStart;
    const dayPct   = dayStart > 0 ? ((dayPnl / dayStart) * 100).toFixed(2) : '0.00';
    const pnlIcon  = dayPnl >= 0 ? '🟢' : '🔴';
    const pnlSign  = dayPnl >= 0 ? '+' : '';

    const totalTrades  = s.totalTrades  ?? 0;
    const wins         = s.wins         ?? 0;
    const losses       = s.losses       ?? 0;
    const winRate      = totalTrades > 0 ? ((wins / totalTrades) * 100).toFixed(1) : '0.0';
    const totalPnl     = s.totalPnl     ?? 0;
    const maxDrawdown  = s.maxDrawdown  ?? 0;
    const openPos      = s.openPositions ?? 0;
    const symbol       = s.symbol       ?? 'N/A';
    const mode         = s.mode         ?? 'live';

    return (
      `📊 <b>Daily Report</b>\n` +
      `📅 ${dateStr}\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `💰 <b>Balance:</b>   <code>$${balance.toFixed(2)}</code>\n` +
      `📈 <b>Equity:</b>    <code>$${equity.toFixed(2)}</code>\n` +
      `${pnlIcon} <b>Today PnL:</b> <code>${pnlSign}$${dayPnl.toFixed(2)} (${pnlSign}${dayPct}%)</code>\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `🎯 <b>Win Rate:</b>   <code>${winRate}%</code>\n` +
      `📌 <b>Trades:</b>     <code>${totalTrades} (W:${wins} / L:${losses})</code>\n` +
      `💵 <b>Total PnL:</b>  <code>$${totalPnl.toFixed(2)}</code>\n` +
      `📉 <b>Max DD:</b>     <code>${maxDrawdown.toFixed(2)}%</code>\n` +
      `🔓 <b>Open Pos:</b>   <code>${openPos}</code>\n` +
      `━━━━━━━━━━━━━━━━\n` +
      `🤖 <code>${symbol} | ${mode.toUpperCase()}</code>`
    );
  }
}

module.exports = DailyReporter;
