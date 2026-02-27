// logger.js
// Логи без библиотек: пишем в ./logs/YYYY-MM-DD.log и в stdout.

const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, 'logs');

function ensureDir() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  } catch (_) {
    // ignore
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function dayStamp(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function ts(d = new Date()) {
  return `${dayStamp(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function logLine(level, msg, extra) {
  ensureDir();
  const line = `[${ts()}] [${level}] ${msg}${extra ? ' ' + extra : ''}`;

  // stdout
  try {
    // eslint-disable-next-line no-console
    console.log(line);
  } catch (_) {}

  // file
  const filePath = path.join(LOG_DIR, `${dayStamp()}.log`);
  try {
    fs.appendFileSync(filePath, line + '\n', { encoding: 'utf8' });
  } catch (_) {}
}

module.exports = {
  info: (msg, extra) => logLine('INFO', msg, extra),
  warn: (msg, extra) => logLine('WARN', msg, extra),
  error: (msg, extra) => logLine('ERROR', msg, extra),
};
