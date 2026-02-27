// fsm.js
// Хранение состояния пользователя в таблице user_fsm

const db = require('./db');

function safeJsonParse(s) {
  try { return s ? JSON.parse(s) : {}; } catch { return {}; }
}

async function get(userId) {
  const row = await db.fetchOne(
    'SELECT state, data_json FROM user_fsm WHERE user_id=? LIMIT 1',
    [userId]
  );
  if (!row) return { state: null, data: {} };
  return { state: row.state || null, data: safeJsonParse(row.data_json) };
}

async function set(userId, state, data = {}) {
  if (!state) throw new Error('fsm.set: state is empty');

  await db.exec(
    'INSERT INTO user_fsm (user_id, state, data_json, updated_at) VALUES (?, ?, ?, NOW()) ' +
    'ON DUPLICATE KEY UPDATE state=VALUES(state), data_json=VALUES(data_json), updated_at=NOW()',
    [userId, state, JSON.stringify(data)]
  );
}

async function clear(userId) {
  await db.exec(
    'INSERT INTO user_fsm (user_id, state, data_json, updated_at) VALUES (?, NULL, NULL, NOW()) ' +
    'ON DUPLICATE KEY UPDATE state=NULL, data_json=NULL, updated_at=NOW()',
    [userId]
  );
}

module.exports = { get, set, clear };
