// config.js
// Минимальная конфигурация через переменные окружения.

function parseIntList(csv) {
  if (!csv) return [];
  return String(csv)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((x) => Number(x))
    .filter((n) => Number.isFinite(n));
}

const ADMINS_SET = new Set(parseIntList(process.env.ADMINS || ''));

module.exports = {
  BOT_TOKEN: (process.env.BOT_TOKEN || '').trim(),

  // "1,2,3" -> Set([1,2,3])
  ADMINS_SET,

  // Админ-чат для уведомлений (0/пусто = отключено)
  ADMIN_CHAT_ID: Number(process.env.ADMIN_CHAT_ID || 0),
  ADMIN_THREAD_ID: Number(process.env.ADMIN_THREAD_ID || 0),


  // Профиль / сайт (позже подключим)
  SITE_API_BASE: (process.env.SITE_API_BASE || '').trim(),
  SITE_API_TOKEN: (process.env.SITE_API_TOKEN || '').trim(),

  // MySQL (БД бота)
  MYSQL_HOST: (process.env.MYSQL_HOST || 'localhost').trim(),
  MYSQL_PORT: Number(process.env.MYSQL_PORT || 3306),
  MYSQL_USER: (process.env.MYSQL_USER || '').trim(),
  MYSQL_PASSWORD: (process.env.MYSQL_PASSWORD || '').trim(),
  MYSQL_DATABASE: (process.env.MYSQL_DATABASE || '').trim(),

  // Site MySQL (БД сайта)
  SITE_MYSQL_HOST: (process.env.SITE_MYSQL_HOST || '').trim(),
  SITE_MYSQL_PORT: Number(process.env.SITE_MYSQL_PORT || 3306),
  SITE_MYSQL_USER: (process.env.SITE_MYSQL_USER || '').trim(),
  SITE_MYSQL_PASSWORD: (process.env.SITE_MYSQL_PASSWORD || '').trim(),
  SITE_MYSQL_DATABASE: (process.env.SITE_MYSQL_DATABASE || '').trim(),
};
