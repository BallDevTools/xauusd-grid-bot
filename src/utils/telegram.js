const axios  = require('axios');
const logger = require('./logger');

/**
 * ส่ง message ผ่าน Telegram Bot API
 * @param {string} token   — Bot token จาก @BotFather
 * @param {string} chatId  — Chat ID ปลายทาง
 * @param {string} text    — ข้อความ (รองรับ HTML)
 */
async function sendMessage(token, chatId, text) {
  if (!token || !chatId) return;
  try {
    await axios.post(
      `https://api.telegram.org/bot${token}/sendMessage`,
      { chat_id: chatId, text, parse_mode: 'HTML' },
      { timeout: 5000 }
    );
  } catch (err) {
    logger.error(`Telegram send failed: ${err.message}`);
  }
}

// ── Formatted message helpers ─────────────────────────────────────────────

function msgBotStarted(mode, symbol) {
  return `🟢 <b>Bot Started</b>\nMode: <code>${mode.toUpperCase()}</code>\nSymbol: <code>${symbol}</code>`;
}

function msgBotStopped() {
  return `🔴 <b>Bot Stopped</b>`;
}

function msgChoCh(dir, price, tf) {
  const arrow = dir === 'bullish' ? '📈' : '📉';
  return `${arrow} <b>ChoCh Detected</b>\nDirection: <code>${dir.toUpperCase()}</code>\nPrice: <code>${price.toFixed(2)}</code>\nTF: <code>${tf}</code>`;
}

function msgOrdersPlaced(count, symbol, price) {
  return `📌 <b>Grid Orders Placed</b>\n${count} orders around <code>${price.toFixed(2)}</code>\nSymbol: <code>${symbol}</code>`;
}

function msgLimitOrderPlaced(type, symbol, price, lots, tp, sl) {
  const icon = type === 'buy' ? '🟦' : '🟥';
  const dir  = type === 'buy' ? 'BUY LIMIT' : 'SELL LIMIT';
  return `${icon} <b>${dir}</b>\n` +
    `Symbol: <code>${symbol}</code>\n` +
    `Price:  <code>$${Number(price).toFixed(2)}</code>\n` +
    `Lots:   <code>${lots}</code>\n` +
    `TP: <code>${tp > 0 ? '$'+Number(tp).toFixed(2) : '-'}</code>  SL: <code>${sl > 0 ? '$'+Number(sl).toFixed(2) : '-'}</code>`;
}

function msgBasketTP(pnl, positions) {
  return `💰 <b>Basket TP Hit!</b>\nTotal PnL: <code>$${pnl.toFixed(2)}</code>\nPositions closed: <code>${positions}</code>`;
}

function msgRiskHalt(reason) {
  return `🚨 <b>RISK HALT</b>\nReason: <code>${reason}</code>\n⚠️ Bot paused — check account immediately`;
}

function msgPositionClosed(type, lots, openPrice, closePrice, pnl, reason) {
  const icon = pnl >= 0 ? '✅' : '❌';
  return (
    `${icon} <b>Position Closed</b>\n` +
    `Type: <code>${type.toUpperCase()}</code>  Lots: <code>${lots}</code>\n` +
    `Open: <code>${openPrice.toFixed(2)}</code>  Close: <code>${closePrice.toFixed(2)}</code>\n` +
    `PnL: <code>$${pnl.toFixed(2)}</code>  Reason: <code>${reason}</code>`
  );
}

// ── Signal Mode messages ──────────────────────────────────────────────────

function msgSignalEntry(type, symbol, price, tp, sl, lots) {
  const icon = type === 'buy' ? '🟢' : '🔴';
  const dir  = type === 'buy' ? 'BUY' : 'SELL';
  return (
    `${icon} <b>SIGNAL: ${dir}</b>\n` +
    `Symbol: <code>${symbol}</code>\n` +
    `Entry:  <code>${price.toFixed(2)}</code>\n` +
    `TP:     <code>${tp > 0 ? tp.toFixed(2) : '-'}</code>\n` +
    `SL:     <code>${sl > 0 ? sl.toFixed(2) : '-'}</code>\n` +
    `Lot:    <code>${lots}</code>`
  );
}

function msgSignalFilled(type, symbol, fillPrice, tp, sl) {
  const icon = type === 'buy' ? '⚡🟢' : '⚡🔴';
  return (
    `${icon} <b>ORDER FILLED</b>\n` +
    `${type.toUpperCase()} <code>${symbol}</code> @ <code>${fillPrice.toFixed(2)}</code>\n` +
    `TP: <code>${tp > 0 ? tp.toFixed(2) : '-'}</code>  SL: <code>${sl > 0 ? sl.toFixed(2) : '-'}</code>`
  );
}

function msgSignalClose(type, symbol, openPrice, closePrice, pnl, reason) {
  const icon   = pnl >= 0 ? '✅' : '❌';
  const rLabel = reason === 'tp' ? '🎯 TP Hit' : reason === 'sl' ? '🛑 SL Hit' : reason;
  return (
    `${icon} <b>${rLabel}</b>\n` +
    `${type.toUpperCase()} <code>${symbol}</code>\n` +
    `Open: <code>${openPrice.toFixed(2)}</code> → Close: <code>${closePrice.toFixed(2)}</code>\n` +
    `PnL:  <code>${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}</code>`
  );
}

function msgSignalCancelled(symbol, count) {
  return `🚫 <b>Signals Cancelled</b>\n${count} pending signals for <code>${symbol}</code> removed`;
}

module.exports = {
  sendMessage,
  msgLimitOrderPlaced,
  msgBotStarted,
  msgBotStopped,
  msgChoCh,
  msgOrdersPlaced,
  msgBasketTP,
  msgRiskHalt,
  msgPositionClosed,
  msgSignalEntry,
  msgSignalFilled,
  msgSignalClose,
  msgSignalCancelled
};
