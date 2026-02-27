// db.js
// MySQL Ð¿ÑÐ» + ÑÐµÐ»Ð¿ÐµÑÑ + Ð°Ð²ÑÐ¾ÑÐ¾Ð·Ð´Ð°Ð½Ð¸Ðµ ÑÐ°Ð±Ð»Ð¸Ñ Ð¿Ð¾Ð´ ÑÑÐ½ÐºÑÐ¸Ð¾Ð½Ð°Ð» Ð±Ð¾ÑÐ°.

const mysql = require('mysql2/promise');
const cfg = require('./config');
const log = require('./logger');

let pool = null;

async function init() {
  pool = mysql.createPool({
    host: cfg.MYSQL_HOST,
    port: cfg.MYSQL_PORT,
    user: cfg.MYSQL_USER,
    password: cfg.MYSQL_PASSWORD,
    database: cfg.MYSQL_DATABASE,
    waitForConnections: true,
    connectionLimit: Number(process.env.MYSQL_CONNECTION_LIMIT || 10) || 10,
    charset: 'utf8mb4',
    dateStrings: true,
  });

  await pool.query('SELECT 1');
  log.info('DB connected', `${cfg.MYSQL_HOST}:${cfg.MYSQL_PORT}/${cfg.MYSQL_DATABASE}`);

  await ensureSchema();
}

async function ensureSchema() {
  const q = async (sql) => pool.query(sql);

  await q(`
    CREATE TABLE IF NOT EXISTS chat_ui (
      chat_id BIGINT PRIMARY KEY,
      menu_message_id BIGINT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await q(`
    CREATE TABLE IF NOT EXISTS kb (
      id INT AUTO_INCREMENT PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      tags VARCHAR(255) NOT NULL,
      body MEDIUMTEXT NOT NULL,
      slug VARCHAR(255) DEFAULT NULL,
      UNIQUE KEY uq_kb_slug (slug)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await q(`
    CREATE TABLE IF NOT EXISTS reports (
      id INT AUTO_INCREMENT PRIMARY KEY,
      kind VARCHAR(20) NOT NULL,
      title VARCHAR(255) NOT NULL,
      status VARCHAR(20) NOT NULL,
      ticket_number VARCHAR(100) DEFAULT NULL,
      topic_url VARCHAR(500) DEFAULT NULL,
      screenshot_file_id VARCHAR(255) DEFAULT NULL,
      screenshot_kind VARCHAR(20) DEFAULT NULL,
      admin_comment TEXT DEFAULT NULL,
      created_by BIGINT NOT NULL,
      created_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await q(`
    CREATE TABLE IF NOT EXISTS leaves (
      id INT AUTO_INCREMENT PRIMARY KEY,
      kind VARCHAR(20) NOT NULL,
      date_from DATE NOT NULL,
      date_to DATE NOT NULL,
      days INT NOT NULL,
      reason TEXT NOT NULL,
      created_by BIGINT NOT NULL,
      created_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
  
    // добавим автора (username/name) — если колонок нет, просто проигнорим ошибку
  try { await q("ALTER TABLE leaves ADD COLUMN created_by_username VARCHAR(64) DEFAULT NULL"); } catch (_) {}
  try { await q("ALTER TABLE leaves ADD COLUMN created_by_name VARCHAR(128) DEFAULT NULL"); } catch (_) {}

  await q(`
    CREATE TABLE IF NOT EXISTS users_started (
      user_id BIGINT PRIMARY KEY
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await q(`
    CREATE TABLE IF NOT EXISTS user_fsm (
      user_id BIGINT PRIMARY KEY,
      state VARCHAR(100) DEFAULT NULL,
      data_json MEDIUMTEXT DEFAULT NULL,
      updated_at DATETIME NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await q(`
    CREATE TABLE IF NOT EXISTS mod_actions (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      actor_user_id BIGINT DEFAULT NULL,
      actor_username VARCHAR(64) DEFAULT NULL,
      action VARCHAR(64) NOT NULL,
      entity VARCHAR(64) NOT NULL,
      entity_id BIGINT DEFAULT NULL,
      details_json MEDIUMTEXT DEFAULT NULL,
      KEY idx_mod_actions_created (created_at),
      KEY idx_mod_actions_actor (actor_user_id, actor_username),
      KEY idx_mod_actions_action (action)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await q(`
    CREATE TABLE IF NOT EXISTS bot_settings (
      s_key VARCHAR(100) PRIMARY KEY,
      s_value MEDIUMTEXT DEFAULT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await q(`
    CREATE TABLE IF NOT EXISTS reminder_state (
      s_key VARCHAR(100) PRIMARY KEY,
      last_sent_at DATETIME DEFAULT NULL,
      last_payload_hash VARCHAR(128) DEFAULT NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await q(`
    CREATE TABLE IF NOT EXISTS spark_checks (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_by BIGINT DEFAULT NULL,
      created_by_username VARCHAR(64) DEFAULT NULL,
      spark_url VARCHAR(700) NOT NULL,
      spark_code VARCHAR(120) DEFAULT NULL,
      server_label VARCHAR(255) DEFAULT NULL,
      tps_value DECIMAL(8,3) DEFAULT NULL,
      mspt_value DECIMAL(10,3) DEFAULT NULL,
      verdict VARCHAR(20) NOT NULL,
      summary_text MEDIUMTEXT DEFAULT NULL,
      details_json MEDIUMTEXT DEFAULT NULL,
      KEY idx_spark_checks_created (created_at),
      KEY idx_spark_checks_verdict (verdict)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
}

function mustInit() {
  if (!pool) throw new Error('DB not initialized. Call init() first.');
}

async function fetchOne(sql, params = []) {
  mustInit();
  const [rows] = await pool.execute(sql, params);
  return rows && rows.length ? rows[0] : null;
}

async function fetchAll(sql, params = []) {
  mustInit();
  const [rows] = await pool.execute(sql, params);
  return rows || [];
}

async function exec(sql, params = []) {
  mustInit();
  const [res] = await pool.execute(sql, params);
  return res;
}

async function query(sql, params = []) {
  // pool должен уже существовать в db.js
  const [rows] = await pool.execute(sql, params);
  return rows;
}

module.exports = {
  query,
  init,
  fetchOne,
  fetchAll,
  exec,
  getPool: () => pool,
};
