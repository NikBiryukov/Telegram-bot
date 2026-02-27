const mysql = require('mysql2/promise');
const cfg = require('./config');
const log = require('./logger');

let pool = null;
const warned = new Set();

// простые кэши (в этой БД данные меняются редко)
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = {
  roles: { ts: 0, map: null }, // name -> label
  rolesMeta: { ts: 0, map: null }, // name -> {label,id_pos}
  stmodPos: { ts: 0, val: null },
  playerPos: { ts: 0, val: null },
  servers: { ts: 0, map: null }, // id -> {id,name}
};
const schemaCache = {
  ts: 0,
  tables: null,          // Set<string>
  cols: new Map(),       // table -> Set<string>
  resolved: new Map(),   // key -> table
};

async function init() {
  pool = mysql.createPool({
    host: cfg.SITE_MYSQL_HOST,
    port: cfg.SITE_MYSQL_PORT,
    user: cfg.SITE_MYSQL_USER,
    password: cfg.SITE_MYSQL_PASSWORD,
    database: cfg.SITE_MYSQL_DATABASE,
    waitForConnections: true,
    connectionLimit: 5,
    charset: 'utf8mb4',
    dateStrings: true,
  });

  await pool.query('SELECT 1');
  log.info('SITE DB connected', `${cfg.SITE_MYSQL_HOST}:${cfg.SITE_MYSQL_PORT}/${cfg.SITE_MYSQL_DATABASE}`);
}

function isReady() {
  return !!pool;
}

function mustInit() {
  if (!pool) throw new Error('SITE DB not initialized. Call init() first.');
}

function isNoSuchTableErr(e) {
  const s = String(e?.message || '');
  return e?.code === 'ER_NO_SUCH_TABLE' || /doesn't exist/i.test(s);
}

function isUnknownColumnErr(e) {
  const s = String(e?.message || '');
  return e?.code === 'ER_BAD_FIELD_ERROR' || /Unknown column/i.test(s);
}

function warnOnce(key, msg) {
  if (warned.has(key)) return;
  warned.add(key);
  log.warn(msg);
}

function qid(name) {
  return '`' + String(name || '').replace(/`/g, '') + '`';
}

async function getTables(force = false) {
  const now = Date.now();
  if (!force && schemaCache.tables && now - schemaCache.ts < CACHE_TTL_MS) return schemaCache.tables;
  const rows = await fetchAll('SHOW TABLES');
  const key = Object.keys(rows?.[0] || {})[0];
  const set = new Set((rows || []).map((r) => String(r[key])));
  schemaCache.tables = set;
  schemaCache.ts = now;
  schemaCache.cols.clear();
  schemaCache.resolved.clear();
  return set;
}

async function tableExists(name) {
  const t = await getTables();
  return t.has(String(name));
}

async function resolveTable(aliasKey, candidates) {
  if (schemaCache.resolved.has(aliasKey)) return schemaCache.resolved.get(aliasKey);
  for (const t of candidates || []) {
    if (await tableExists(t)) {
      schemaCache.resolved.set(aliasKey, t);
      return t;
    }
  }
  return null;
}

async function getCols(tableName) {
  const t = String(tableName || '');
  if (!t) return new Set();
  if (schemaCache.cols.has(t)) return schemaCache.cols.get(t);
  const rows = await fetchAll(`SHOW COLUMNS FROM ${qid(t)}`);
  const s = new Set((rows || []).map((r) => String(r.Field)));
  schemaCache.cols.set(t, s);
  return s;
}

function pickCol(colsSet, variants, fallback = null) {
  for (const v of variants || []) if (colsSet.has(v)) return v;
  return fallback;
}

async function fetchAll(sql, params = []) {
  mustInit();
  const [rows] = await pool.query(sql, params);
  return rows || [];
}

async function fetchOne(sql, params = []) {
  const rows = await fetchAll(sql, params);
  return rows.length ? rows[0] : null;
}

async function getUserByTgUsername(tgUsername) {
  if (!tgUsername) return null;
  const raw = String(tgUsername).trim().replace(/^@+/, '');
  const tgNick = '@' + raw;

  try {
    return await fetchOne(
      `SELECT id, username, role, real_name, telegram AS tg_nick,
              NULL AS ticket_count, NULL AS forum_count, balance, NULL AS calculatedbalance,
              server_ids, server_roles
       FROM users
       WHERE LOWER(telegram) = LOWER(?)
       LIMIT 1`,
      [tgNick]
    );
  } catch (e) {
    if (!isUnknownColumnErr(e)) throw e;
    warnOnce('users.display_name', 'SITE DB: users.display_name missing, using fallback query');
    return fetchOne(
      `SELECT id, username, role, real_name, telegram AS tg_nick,
              NULL AS ticket_count, NULL AS forum_count, balance, NULL AS calculatedbalance,
              server_ids, server_roles
       FROM users
       WHERE LOWER(telegram) = LOWER(?)
       LIMIT 1`,
      [tgNick]
    );
  }
}

async function getRoleLabelMap(force = false) {
  const now = Date.now();
  if (!force && cache.roles.map && now - cache.roles.ts < CACHE_TTL_MS) return cache.roles.map;

  const rows = await fetchAll('SELECT role_key AS name, title AS label FROM roles');
  const m = {};
  for (const r of rows) {
    if (!r?.name) continue;
    m[String(r.name)] = String(r.label || r.name);
  }

  cache.roles = { ts: now, map: m };
  return m;
}


async function getRoleMetaMap(force = false) {
  const now = Date.now();
  if (!force && cache.rolesMeta.map && now - cache.rolesMeta.ts < CACHE_TTL_MS) return cache.rolesMeta.map;

  const rows = await fetchAll('SELECT role_key AS name, title AS label, priority AS id_pos FROM roles');
  const m = {};
  for (const r of rows) {
    if (!r?.name) continue;
    m[String(r.name)] = {
      label: String(r.label || r.name),
      id_pos: Number(r.id_pos || 0) || 0,
    };
  }
  cache.rolesMeta = { ts: now, map: m };
  // также закэшируем пороги
  cache.stmodPos = { ts: now, val: Number(m?.stmod?.id_pos || 0) || 0 };
  cache.playerPos = { ts: now, val: Number(m?.player?.id_pos || 0) || 0 };
  return m;
}

async function getRolePos(roleName) {
  const m = await getRoleMetaMap();
  const key = String(roleName || '').trim();
  return Number(m?.[key]?.id_pos || 0) || 0;
}
async function getServerMap(force = false) {
  const now = Date.now();
  if (!force && cache.servers.map && now - cache.servers.ts < CACHE_TTL_MS) return cache.servers.map;

  const table = await resolveTable('servers', ['servers', 'server_list']);
  if (!table) {
    warnOnce('missing.servers', 'SITE DB: servers/server_list table not found');
    cache.servers = { ts: now, map: {} };
    return {};
  }
  const cols = await getCols(table);
  const idCol = table === 'server_list'
    ? pickCol(cols, ['server_id', 'id'])
    : pickCol(cols, ['id', 'server_id']);
  const nameCol = pickCol(cols, ['name', 'title', 'server_name']);
  if (!idCol || !nameCol) {
    warnOnce('servers.bad_cols', `SITE DB: table ${table} has unexpected columns for servers`);
    cache.servers = { ts: now, map: {} };
    return {};
  }
  const rows = await fetchAll(`SELECT ${qid(idCol)} AS id, ${qid(nameCol)} AS name FROM ${qid(table)}`);
  const m = {};
  for (const r of rows) {
    const id = Number(r?.id);
    if (!Number.isFinite(id)) continue;
    m[id] = { id, name: String(r.name || '') };
  }

  cache.servers = { ts: now, map: m };
  return m;
}

async function getServersByIds(ids) {
  const map = await getServerMap();
  const out = [];
  for (const id of ids || []) {
    const n = Number(id);
    if (!Number.isFinite(n)) continue;
    if (map[n]) out.push(map[n]);
  }
  return out;
}

async function getUserBalances(username) {
  if (!username) return {};
  const rows = await fetchAll(
    `SELECT b.server_id, b.balance
     FROM user_balances b
     JOIN users u ON u.id = b.user_id
     WHERE u.username=?`,
    [String(username)]
  );
  const m = {};
  for (const r of rows) {
    const sid = Number(r?.server_id);
    if (!Number.isFinite(sid)) continue;
    m[sid] = r.balance;
  }
  return m;
}


async function getTransactions(username, serverId, limit = 10, offset = 0) {
  if (!username) return [];
  const sid = Number(serverId);
  const lim = Math.max(1, Math.min(50, Number(limit) || 10));
  const off = Math.max(0, Number(offset) || 0);

  if (!Number.isFinite(sid)) return [];

  return fetchAll(
    `SELECT id, player_nick, amount, type, issued_by, description, date, server_id
     FROM transactions
     WHERE player_nick=? AND server_id=?
     ORDER BY id DESC
     LIMIT ? OFFSET ?`,
    [String(username), sid, lim, off]
  );
}

async function countTransactions(username, serverId) {
  if (!username) return 0;
  const sid = Number(serverId);
  if (!Number.isFinite(sid)) return 0;
  const r = await fetchOne(
    `SELECT COUNT(*) AS cnt FROM transactions WHERE player_nick=? AND server_id=?`,
    [String(username), sid]
  );
  return Number(r?.cnt || 0);
}

// -------------------------
// Shop
// -------------------------

async function countShopItems(filterType = 'all', maxPrice = null) {
  // filterType: 'all' | 'roles' | 'cases' | 'item' | 'other' | 'skill' | 'emo'
  const ft = String(filterType || 'all').trim();
  const params = [];
  const where = [];
  if (ft && ft !== 'all') {
    where.push('type=?');
    params.push(ft);
  }
  if (maxPrice !== null && maxPrice !== undefined) {
    const mp = Number(maxPrice);
    if (Number.isFinite(mp)) {
      where.push('price<=?');
      params.push(mp);
    }
  }
  const w = where.length ? (' WHERE ' + where.join(' AND ')) : '';
  const r = await fetchOne(`SELECT COUNT(*) AS cnt FROM shop${w}`, params);
  return Number(r?.cnt || 0);
}

async function getShopItems(limit = 10, offset = 0, filterType = 'all', maxPrice = null) {
  const lim = Math.max(1, Math.min(50, Number(limit) || 10));
  const off = Math.max(0, Number(offset) || 0);
  const ft = String(filterType || 'all').trim();
  const params = [];
  const where = [];
  if (ft && ft !== 'all') {
    where.push('type=?');
    params.push(ft);
  }
  if (maxPrice !== null && maxPrice !== undefined) {
    const mp = Number(maxPrice);
    if (Number.isFinite(mp)) {
      where.push('price<=?');
      params.push(mp);
    }
  }
  const w = where.length ? (' WHERE ' + where.join(' AND ')) : '';
  return fetchAll(
    `SELECT id, name, type, price, privilege_prices, minecraft_id
     FROM shop${w}
     ORDER BY price ASC, id ASC
     LIMIT ? OFFSET ?`,
    [...params, lim, off]
  );
}


async function getShopItemById(id) {
  const sid = String(id || '').trim();
  if (!sid) return null;
  return fetchOne(
    `SELECT id, name, type, price, privilege_prices, minecraft_id
     FROM shop
     WHERE id=?
     LIMIT 1`,
    [sid]
  );
}

async function createTransaction(playerNick, serverId, amount, type, issuedBy, description) {
  mustInit();
  const sid = Number(serverId);
  if (!Number.isFinite(sid)) throw new Error('bad_server_id');
  const nick = String(playerNick || '').trim();
  if (!nick) throw new Error('bad_player');
  const amt = Number(amount);
  if (!Number.isFinite(amt)) throw new Error('bad_amount');
  const tp = String(type || '').trim() || 'shop';
  const ib = String(issuedBy || '').trim() || 'telegram';
  const desc = String(description || '').trim();

  const [res] = await pool.query(
    `INSERT INTO transactions (player_nick, amount, type, issued_by, description, date, server_id)
     VALUES (?, ?, ?, ?, ?, NOW(), ?)`,
    [nick, amt, tp, ib, desc, sid]
  );
  return res;
}

// Покупка в магазине: списываем баллы через transactions (amount = -price).
// Это безопаснее, чем править calculatedbalance напрямую.
async function purchaseShopItemByTgUsername(tgUsername, serverId, shopItemId, opts = {}) {
  // opts: { term?: 'month'|'year'|'forever', customPrice?: number, meta?: string }
  mustInit();
  // Принимаем и "nick" и "@nick" — нормализуем
  const uname = String(tgUsername || '').trim().replace(/^@+/, '');
  const sid = Number(serverId);
  const iid = String(shopItemId || '').trim();
  const term = String(opts?.term || '').trim(); // for roles
  const customPrice = opts?.customPrice;
  const meta = String(opts?.meta || '').trim();

  if (!uname) return { ok: false, reason: 'no_tg_username' };
  if (!Number.isFinite(sid)) return { ok: false, reason: 'bad_server_id' };
  if (!iid) return { ok: false, reason: 'bad_item_id' };

  const u = await getUserByTgUsername(uname);
  if (!u) return { ok: false, reason: 'user_not_found' };

  const item = await getShopItemById(iid);
  if (!item) return { ok: false, reason: 'item_not_found' };

  // Цена
  let price = Number(item.price || 0);
  const type = String(item.type || '').trim();

  // Для roles: берём из privilege_prices по term (month/year/forever), если передано
  if (type === 'roles') {
    let pp = item.privilege_prices;
    try {
      if (typeof pp === 'string' && pp.trim()) pp = JSON.parse(pp);
    } catch (_) {}
    if (pp && term && (term === 'month' || term === 'year' || term === 'forever')) {
      const p2 = Number(pp?.[term] || 0);
      if (Number.isFinite(p2) && p2 > 0) price = p2;
      else return { ok: false, reason: 'bad_term_price', term };
    }
  }

  if (customPrice !== null && customPrice !== undefined) {
    const p3 = Number(customPrice);
    if (Number.isFinite(p3) && p3 > 0) price = p3;
  }

  if (!Number.isFinite(price) || price <= 0) return { ok: false, reason: 'bad_price' };

  // Описание транзакции
  let desc = `Shop: ${item.name}`;
  if (type === 'roles' && term) desc += ` (${term})`;
  if (meta) desc += ` | ${meta}`;

  // Списание делаем атомарно по user_balances (баланс отдельно для каждого сервера).
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const tgNick = '@' + uname;

    // 0) Лочим пользователя (только чтобы гарантировать существование и username)
    const [uRows] = await conn.query(
      `SELECT id, username
       FROM users
       WHERE LOWER(telegram)=LOWER(?)
       LIMIT 1
       FOR UPDATE`,
      [tgNick]
    );
    const uLocked = uRows?.[0];
    if (!uLocked?.username) {
      await conn.rollback();
      return { ok: false, reason: 'user_not_found' };
    }
    const uid = Number(uLocked.id);
    if (!Number.isFinite(uid)) {
      await conn.rollback();
      return { ok: false, reason: 'user_not_found' };
    }
    const mcUsername = String(uLocked.username);

    // 1) Лочим баланс по серверу
    let [bRows] = await conn.query(
      `SELECT balance
       FROM user_balances
       WHERE user_id=? AND server_id=?
       LIMIT 1
       FOR UPDATE`,
      [uid, sid]
    );

    // если записи нет — создаём (0)
    if (!bRows || !bRows.length) {
      await conn.query(
        `INSERT INTO user_balances (user_id, server_id, balance)
         VALUES (?, ?, 0)`,
        [uid, sid]
      );
      [bRows] = await conn.query(
        `SELECT balance
         FROM user_balances
         WHERE user_id=? AND server_id=?
         LIMIT 1
         FOR UPDATE`,
        [uid, sid]
      );
    }

    const bal = Number(bRows?.[0]?.balance ?? 0);
    if (!Number.isFinite(bal)) {
      await conn.rollback();
      return { ok: false, reason: 'bad_balance' };
    }
    if (bal < price) {
      await conn.rollback();
      return { ok: false, reason: 'not_enough_balance', balance: bal, price };
    }

    // 2) транзакция (минус)
    const [txRes] = await conn.query(
      `INSERT INTO transactions (player_nick, amount, type, issued_by, description, date, server_id)
       VALUES (?, ?, ?, ?, ?, NOW(), ?)`,
      [mcUsername, -price, 'shop', 'telegram', desc, sid]
    );

    // 3) реальное списание баланса по серверу
    await conn.query(
      `UPDATE user_balances
       SET balance = balance - ?
       WHERE user_id=? AND server_id=?
       LIMIT 1`,
      [price, uid, sid]
    );

    await conn.commit();

    const u2 = await getUserByTgUsername(uname);
    return { ok: true, user: u2 || u, item, price, term, tx_id: txRes?.insertId, server_id: sid };
  } catch (e) {
    try { await conn.rollback(); } catch (_) {}
    throw e;
  } finally {
    try { conn.release(); } catch (_) {}
  }
}



async function getTasksMine(username, limit = 10, offset = 0) {
  if (!username) return [];
  const lim = Math.max(1, Math.min(50, Number(limit) || 10));
  const off = Math.max(0, Number(offset) || 0);
  const tt = await resolveTable('crm_task', ['crm_task', 'crm_tasks']);
  if (!tt) return [];
  const cols = await getCols(tt);
  const idCol = pickCol(cols, ['id']);
  const asTypeCol = pickCol(cols, ['assignee_type']);
  const asValCol = pickCol(cols, ['assignee_value']);
  const stCol = pickCol(cols, ['status']);
  const statusIdCol = pickCol(cols, ['status_id']);
  const prCol = pickCol(cols, ['priority']);
  const priorityIdCol = pickCol(cols, ['priority_id']);
  const dlCol = pickCol(cols, ['deadline', 'due_date']);
  const contentCol = pickCol(cols, ['content']);
  const tgCol = pickCol(cols, ['team_group', 'comp_group_id']);
  const titleCol = pickCol(cols, ['title']);
  const serverIdCol = pickCol(cols, ['server_id']);
  const caCol = pickCol(cols, ['created_at']);
  const uaCol = pickCol(cols, ['updated_at']);
  if (!idCol) return [];

  // Old schema: assignee_* + status text.
  if (asTypeCol && asValCol && stCol) {
    return fetchAll(
      `SELECT ${qid(idCol)} AS id,
              ${serverIdCol ? `${qid(serverIdCol)} AS server_id` : `NULL AS server_id`},
              ${titleCol ? `${qid(titleCol)} AS title` : `NULL AS title`},
              ${qid(asTypeCol)} AS assignee_type,
              ${qid(asValCol)} AS assignee_value,
              ${qid(stCol)} AS status,
              ${prCol ? `${qid(prCol)} AS priority` : `NULL AS priority`},
              ${dlCol ? `${qid(dlCol)} AS deadline` : `NULL AS deadline`},
              ${contentCol ? `${qid(contentCol)} AS content` : `NULL AS content`},
              ${tgCol ? `${qid(tgCol)} AS team_group` : `NULL AS team_group`},
              ${caCol ? `${qid(caCol)} AS created_at` : `NULL AS created_at`},
              ${uaCol ? `${qid(uaCol)} AS updated_at` : `NULL AS updated_at`}
       FROM ${qid(tt)}
       WHERE ${qid(asTypeCol)}='user'
         AND ${qid(asValCol)}=?
         AND ${qid(stCol)} IN ('todo','in_progress')
       ORDER BY 
         CASE ${qid(stCol)} WHEN 'in_progress' THEN 0 ELSE 1 END,
         ${prCol ? `CASE ${qid(prCol)} WHEN 'highest' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,` : ''}
         ${dlCol ? `COALESCE(${qid(dlCol)}, '9999-12-31') ASC,` : ''}
         ${qid(idCol)} DESC
       LIMIT ? OFFSET ?`,
      [String(username), lim, off]
    );
  }

  // New schema: assignments in crm_task_assignees + status_id.
  if (statusIdCol) {
    return fetchAll(
      `SELECT t.${qid(idCol)} AS id,
              ${serverIdCol ? `t.${qid(serverIdCol)} AS server_id` : `NULL AS server_id`},
              ${titleCol ? `t.${qid(titleCol)} AS title` : `NULL AS title`},
              'user' AS assignee_type,
              u.username AS assignee_value,
              t.${qid(statusIdCol)} AS status,
              ${priorityIdCol ? `t.${qid(priorityIdCol)} AS priority` : `NULL AS priority`},
              ${dlCol ? `t.${qid(dlCol)} AS deadline` : `NULL AS deadline`},
              ${contentCol ? `t.${qid(contentCol)} AS content` : `NULL AS content`},
              ${tgCol ? `t.${qid(tgCol)} AS team_group` : `NULL AS team_group`},
              ${caCol ? `t.${qid(caCol)} AS created_at` : `NULL AS created_at`},
              ${uaCol ? `t.${qid(uaCol)} AS updated_at` : `NULL AS updated_at`}
       FROM ${qid(tt)} t
       JOIN crm_task_assignees a ON a.task_id = t.${qid(idCol)}
       JOIN users u ON u.id = a.user_id
       LEFT JOIN crm_statuses cs ON cs.id = t.${qid(statusIdCol)} ${serverIdCol ? `AND cs.server_id = t.${qid(serverIdCol)}` : ''}
       WHERE u.username=?
         AND (
           cs.name IS NULL OR (
             LOWER(cs.name) NOT LIKE '%выполн%'
             AND LOWER(cs.name) NOT LIKE '%закрыт%'
             AND LOWER(cs.name) NOT LIKE '%отмен%'
             AND LOWER(cs.name) NOT LIKE '%done%'
             AND LOWER(cs.name) NOT LIKE '%closed%'
             AND LOWER(cs.name) NOT LIKE '%cancel%'
           )
         )
       ORDER BY ${dlCol ? `COALESCE(t.${qid(dlCol)}, '9999-12-31') ASC,` : ''} t.${qid(idCol)} DESC
       LIMIT ? OFFSET ?`,
      [String(username), lim, off]
    );
  }
  return [];
}

async function countTasksMine(username) {
  if (!username) return 0;
  const tt = await resolveTable('crm_task', ['crm_task', 'crm_tasks']);
  if (!tt) return 0;
  const cols = await getCols(tt);
  const asTypeCol = pickCol(cols, ['assignee_type']);
  const asValCol = pickCol(cols, ['assignee_value']);
  const stCol = pickCol(cols, ['status']);
  const idCol = pickCol(cols, ['id']);
  const statusIdCol = pickCol(cols, ['status_id']);
  const serverIdCol = pickCol(cols, ['server_id']);

  if (asTypeCol && asValCol && stCol) {
    const r = await fetchOne(
      `SELECT COUNT(*) AS cnt
       FROM ${qid(tt)}
       WHERE ${qid(asTypeCol)}='user'
         AND ${qid(asValCol)}=?
         AND ${qid(stCol)} IN ('todo','in_progress')`,
      [String(username)]
    );
    return Number(r?.cnt || 0);
  }

  if (idCol && statusIdCol) {
    const r = await fetchOne(
      `SELECT COUNT(*) AS cnt
       FROM ${qid(tt)} t
       JOIN crm_task_assignees a ON a.task_id = t.${qid(idCol)}
       JOIN users u ON u.id = a.user_id
       LEFT JOIN crm_statuses cs ON cs.id = t.${qid(statusIdCol)} ${serverIdCol ? `AND cs.server_id = t.${qid(serverIdCol)}` : ''}
       WHERE u.username=?
         AND (
           cs.name IS NULL OR (
             LOWER(cs.name) NOT LIKE '%выполн%'
             AND LOWER(cs.name) NOT LIKE '%закрыт%'
             AND LOWER(cs.name) NOT LIKE '%отмен%'
             AND LOWER(cs.name) NOT LIKE '%done%'
             AND LOWER(cs.name) NOT LIKE '%closed%'
             AND LOWER(cs.name) NOT LIKE '%cancel%'
           )
         )`,
      [String(username)]
    );
    return Number(r?.cnt || 0);
  }
  return 0;
}

// Все задачи: показываем ВСЕ записи из crm_task (без фильтра статуса/групп).
// Ограничения доступа (кто видит пункт "Все задачи") решаются на уровне index.js.
async function getTasksAll(_teamGroupsIgnored, limit = 10, offset = 0) {
  const lim = Math.max(1, Math.min(50, Number(limit) || 10));
  const off = Math.max(0, Number(offset) || 0);
  const tt = await resolveTable('crm_task', ['crm_task', 'crm_tasks']);
  if (!tt) return [];
  const cols = await getCols(tt);
  const idCol = pickCol(cols, ['id']);
  if (!idCol) return [];
  const s = (name, variants) => {
    const c = pickCol(cols, variants);
    return c ? `${qid(c)} AS ${qid(name)}` : `NULL AS ${qid(name)}`;
  };

  return fetchAll(
    `SELECT ${s('id', ['id'])},
            ${s('title', ['title'])},
            ${s('assignee_type', ['assignee_type'])},
            ${s('assignee_value', ['assignee_value'])},
            ${s('status', ['status', 'status_id'])},
            ${s('priority', ['priority', 'priority_id'])},
            ${s('deadline', ['deadline', 'due_date'])},
            ${s('content', ['content'])},
            ${s('team_group', ['team_group', 'comp_group_id'])},
            ${s('created_at', ['created_at'])},
            ${s('updated_at', ['updated_at'])}
     FROM ${qid(tt)}
     ORDER BY ${qid(idCol)} DESC
     LIMIT ? OFFSET ?`,
    [lim, off]
  );
}

async function countTasksAll(_teamGroupsIgnored) {
  const tt = await resolveTable('crm_task', ['crm_task', 'crm_tasks']);
  if (!tt) return 0;
  const r = await fetchOne(
    `SELECT COUNT(*) AS cnt
     FROM ${qid(tt)}`,
    []
  );
  return Number(r?.cnt || 0);
}


async function getTaskById(id) {
  const tid = Number(id);
  if (!Number.isFinite(tid)) return null;
  const tt = await resolveTable('crm_task', ['crm_task', 'crm_tasks']);
  if (!tt) return null;
  const cols = await getCols(tt);
  const idCol = pickCol(cols, ['id']);
  if (!idCol) return null;
  const s = (name, variants) => {
    const c = pickCol(cols, variants);
    return c ? `${qid(c)} AS ${qid(name)}` : `NULL AS ${qid(name)}`;
  };
  return fetchOne(
    `SELECT ${s('id', ['id'])},
            ${s('server_id', ['server_id'])},
            ${s('title', ['title'])},
            ${s('assignee_type', ['assignee_type'])},
            ${s('assignee_value', ['assignee_value'])},
            ${s('status', ['status', 'status_id'])},
            ${s('priority', ['priority', 'priority_id'])},
            ${s('deadline', ['deadline', 'due_date'])},
            ${s('content', ['content'])},
            ${s('team_group', ['team_group', 'comp_group_id'])},
            ${s('created_at', ['created_at'])},
            ${s('updated_at', ['updated_at'])}
     FROM ${qid(tt)}
     WHERE ${qid(idCol)}=?
     LIMIT 1`,
    [tid]
  );
}

async function getCrmCompGroupLabel(serverId, groupId) {
  const sid = Number(serverId || 0);
  const gid = Number(groupId || 0);
  if (!Number.isFinite(gid) || gid <= 0) return String(groupId || '');
  try {
    const row = await fetchOne(
      `SELECT name
       FROM crm_comp_groups
       WHERE id=? AND (server_id=? OR ?=0)
       LIMIT 1`,
      [gid, sid, sid]
    );
    return row?.name ? String(row.name) : String(groupId);
  } catch (_) {
    return String(groupId);
  }
}

async function getCrmStatusLabel(serverId, status) {
  const sid = Number(serverId || 0);
  const raw = String(status ?? '').trim();
  if (!raw) return '';
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  try {
    const row = await fetchOne(
      `SELECT name
       FROM crm_statuses
       WHERE id=? AND (server_id=? OR ?=0)
       LIMIT 1`,
      [n, sid, sid]
    );
    return row?.name ? String(row.name) : raw;
  } catch (_) {
    return raw;
  }
}

async function getCrmPriorityLabel(serverId, priority) {
  const sid = Number(serverId || 0);
  const raw = String(priority ?? '').trim();
  if (!raw) return '';
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  try {
    const row = await fetchOne(
      `SELECT name
       FROM crm_priorities
       WHERE id=? AND (server_id=? OR ?=0)
       LIMIT 1`,
      [n, sid, sid]
    );
    return row?.name ? String(row.name) : raw;
  } catch (_) {
    return raw;
  }
}

async function getTaskAssigneeLabel(taskId, assigneeType = null, assigneeValue = null) {
  const tid = Number(taskId || 0);
  if (!Number.isFinite(tid) || tid <= 0) return '-';

  // Старый формат: assignee_type/assignee_value лежат прямо в задаче.
  if (String(assigneeType || '') === 'user' && String(assigneeValue || '').trim()) {
    const raw = String(assigneeValue).trim();
    const n = Number(raw);
    let row = null;
    if (Number.isFinite(n)) {
      row = await fetchOne(`SELECT username, real_name, telegram FROM users WHERE id=? LIMIT 1`, [n]);
    }
    if (!row) {
      row = await fetchOne(`SELECT username, real_name, telegram FROM users WHERE username=? LIMIT 1`, [raw]);
    }
    if (row) return String(row.username || row.real_name || row.telegram || raw);
    return raw;
  }

  // Новый формат: исполнитель в таблице связей crm_task_assignees.
  try {
    const row = await fetchOne(
      `SELECT u.username, u.real_name, u.telegram
       FROM crm_task_assignees a
       JOIN users u ON u.id = a.user_id
       WHERE a.task_id=?
       ORDER BY a.user_id ASC
       LIMIT 1`,
      [tid]
    );
    if (row) return String(row.username || row.real_name || row.telegram || '-');
  } catch (_) {}

  return '-';
}


async function setTaskStatus(id, status) {
  mustInit();
  const tid = Number(id);
  if (!Number.isFinite(tid)) return { ok: false, reason: "bad_id" };
  const st = String(status || "").trim();
  if (!st) return { ok: false, reason: "bad_status" };
  const tt = await resolveTable('crm_task', ['crm_task', 'crm_tasks']);
  if (!tt) return { ok: false, reason: "no_tasks_table" };
  const cols = await getCols(tt);
  const idCol = pickCol(cols, ['id']);
  const stCol = pickCol(cols, ['status']);
  const upCol = pickCol(cols, ['updated_at']);
  if (!idCol || !stCol) return { ok: false, reason: "no_tasks_table" };

  const [res] = await pool.query(
    `UPDATE ${qid(tt)} SET ${qid(stCol)}=?${upCol ? `, ${qid(upCol)}=NOW()` : ''} WHERE ${qid(idCol)}=?`,
    [st, tid]
  );
  return { ok: true, affected: res?.affectedRows || 0 };
}


// -------------------------
// Requests (таблица сайта requests)
// -------------------------

async function insertRequest(req) {
  const rt = await resolveTable('requests', ['requests', 'tickets_requests']);
  if (!rt) {
    warnOnce('missing.requests', 'SITE DB: requests/tickets_requests table not found');
    return { id: 0 };
  }
  const cols = await getCols(rt);
  const c = {
    title: pickCol(cols, ['title', 'subject', 'name']),
    author: pickCol(cols, ['author', 'author_username', 'created_by_username', 'created_by']),
    request_type: pickCol(cols, ['request_type', 'type', 'kind']),
    text: pickCol(cols, ['text', 'content', 'description']),
    payload_json: pickCol(cols, ['payload_json']),
    status: pickCol(cols, ['status', 'state']),
    ticket_number: pickCol(cols, ['ticket_number', 'ticket_id', 'ticket']),
    ticket_screenshot: pickCol(cols, ['ticket_screenshot', 'screenshot', 'image']),
    forum_link: pickCol(cols, ['forum_link', 'link', 'url']),
    server_id: pickCol(cols, ['server_id']),
    created_at: pickCol(cols, ['created_at']),
    updated_at: pickCol(cols, ['updated_at']),
  };

  const fields = [];
  const values = [];
  const push = (col, val) => { if (col) { fields.push(qid(col)); values.push(val); } };
  const now = new Date();
  push(c.title, String(req?.title || '').trim());
  push(c.author, String(req?.author || '').trim());
  push(c.request_type, String(req?.request_type || '').trim());
  push(c.text, String(req?.text || '').trim());
  if (c.payload_json) {
    push(c.payload_json, JSON.stringify({
      text: req?.text ?? null,
      ticket_number: req?.ticket_number ?? null,
      ticket_screenshot: req?.ticket_screenshot ?? null,
      forum_link: req?.forum_link ?? null,
      request_type: req?.request_type ?? null,
    }));
  }
  push(c.status, String(req?.status || 'pending').trim());
  push(c.ticket_number, req?.ticket_number ?? null);
  push(c.ticket_screenshot, req?.ticket_screenshot ?? null);
  push(c.forum_link, req?.forum_link ?? null);
  push(c.server_id, Number(req?.server_id || 0) || null);
  push(c.created_at, now);
  push(c.updated_at, now);
  if (!fields.length) return { id: 0 };

  try {
    const [res] = await pool.query(
      `INSERT INTO ${qid(rt)}(${fields.join(',')})
       VALUES(${fields.map(() => '?').join(',')})`,
      values
    );
    return { id: res.insertId };
  } catch (e) {
    if (!isNoSuchTableErr(e) && !isUnknownColumnErr(e)) throw e;
    warnOnce('missing.requests', 'SITE DB: requests schema mismatch, requests module disabled');
    return { id: 0 };
  }
}

function normalizeRequestRow(row) {
  if (!row) return row;
  let p = row.payload_json;
  try {
    if (typeof p === 'string' && p.trim()) p = JSON.parse(p);
  } catch (_) {}
  if (p && typeof p === 'object') {
    if (!row.ticket_number && p.ticket_number != null) row.ticket_number = String(p.ticket_number);
    if (!row.forum_link && p.forum_link != null) row.forum_link = String(p.forum_link);
    if (!row.text && p.text != null) row.text = String(p.text);
  }
  return row;
}

function calcDaysInclusive(fromRaw, toRaw) {
  const from = String(fromRaw || '').slice(0, 10);
  const to = String(toRaw || '').slice(0, 10);
  if (!from || !to) return 0;
  const a = new Date(from + 'T00:00:00Z');
  const b = new Date(to + 'T00:00:00Z');
  if (!Number.isFinite(a.getTime()) || !Number.isFinite(b.getTime())) return 0;
  const diff = Math.floor((b.getTime() - a.getTime()) / 86400000) + 1;
  return diff > 0 ? diff : 0;
}

function normalizeVacationStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return 'pending';
  if (s === 'pending' || s.includes('рассмотр')) return 'pending';
  if (s === 'approved' || s.includes('одобр') || s.includes('accept')) return 'approved';
  if (s === 'rejected' || s.includes('отказ') || s.includes('declin') || s.includes('refus') || s.includes('deny')) return 'rejected';
  if (s === 'cancelled' || s.includes('отмен') || s.includes('cancel')) return 'cancelled';
  return s;
}

async function normalizeVacationRow(row) {
  if (!row) return row;
  const authorRaw = String(row.author ?? '').trim();
  const authorId = Number(authorRaw);
  if (authorRaw && Number.isFinite(authorId) && authorId > 0) {
    try {
      const u = await fetchOne(`SELECT username FROM users WHERE id=? LIMIT 1`, [authorId]);
      if (u?.username) row.author = String(u.username);
    } catch (_) {}
  }
  const d = Number(row.days_count || 0);
  if (!Number.isFinite(d) || d <= 0) {
    const calc = calcDaysInclusive(row.start_date, row.end_date);
    if (calc > 0) row.days_count = calc;
  }
  row.status = normalizeVacationStatus(row.status);
  return row;
}

async function getRequestById(id) {
  const rid = Number(id);
  if (!Number.isFinite(rid)) return null;
  const rt = await resolveTable('requests', ['requests', 'tickets_requests']);
  if (!rt) return null;
  const cols = await getCols(rt);
  const idCol = pickCol(cols, ['id']);
  if (!idCol) return null;
  const col = (variants) => pickCol(cols, variants);
  const s = (name, variants) => {
    const c = col(variants);
    return c ? `${qid(c)} AS ${qid(name)}` : `NULL AS ${qid(name)}`;
  };
  try {
    const row = await fetchOne(
      `SELECT ${s('id', ['id'])},
              ${s('title', ['title', 'subject', 'name'])},
              ${s('author', ['author', 'author_username', 'created_by_username', 'created_by'])},
              ${s('request_type', ['request_type', 'type', 'kind'])},
              ${s('text', ['text', 'content', 'description'])},
              ${s('payload_json', ['payload_json'])},
              ${s('status', ['status', 'state'])},
              ${s('ticket_number', ['ticket_number', 'ticket_id', 'ticket'])},
              ${s('ticket_screenshot', ['ticket_screenshot', 'screenshot', 'image'])},
              ${s('forum_link', ['forum_link', 'link', 'url'])},
              ${s('server_id', ['server_id'])},
              ${s('processed_by', ['processed_by', 'handled_by'])},
              ${s('admin_comment', ['admin_comment'])},
              ${s('admin_comment_author', ['admin_comment_author'])},
              ${s('admin_comment_updated_at', ['admin_comment_updated_at'])},
              ${s('created_at', ['created_at'])},
              ${s('updated_at', ['updated_at'])}
       FROM ${qid(rt)}
       WHERE ${qid(idCol)}=?
       LIMIT 1`,
      [rid]
    );
    return normalizeRequestRow(row);
  } catch (e) {
    if (!isNoSuchTableErr(e) && !isUnknownColumnErr(e)) throw e;
    warnOnce('missing.requests', 'SITE DB: table requests missing, requests module disabled');
    return null;
  }
}

async function updateRequestStatus(id, status, processedBy = null) {
  const rid = Number(id);
  if (!Number.isFinite(rid)) return { ok: false, reason: 'bad_id' };
  const st = String(status || '').trim();
  if (!st) return { ok: false, reason: 'bad_status' };
  const pb = (processedBy === null || processedBy === undefined) ? null : String(processedBy);
  const rt = await resolveTable('requests', ['requests', 'tickets_requests']);
  if (!rt) return { ok: false, reason: 'no_requests_table' };
  const cols = await getCols(rt);
  const idCol = pickCol(cols, ['id']);
  const stCol = pickCol(cols, ['status', 'state']);
  const pbCol = pickCol(cols, ['processed_by', 'handled_by']);
  const updCol = pickCol(cols, ['updated_at']);
  if (!idCol || !stCol) return { ok: false, reason: 'no_requests_table' };

  const sets = [`${qid(stCol)}=?`];
  const params = [st];
  if (pbCol) {
    sets.push(`${qid(pbCol)}=?`);
    params.push(pb);
  }
  if (updCol) sets.push(`${qid(updCol)}=NOW()`);
  params.push(rid);

  try {
    const [res] = await pool.query(
      `UPDATE ${qid(rt)} SET ${sets.join(', ')} WHERE ${qid(idCol)}=?`,
      params
    );
    return { ok: true, affected: res?.affectedRows || 0 };
  } catch (e) {
    if (isNoSuchTableErr(e) || isUnknownColumnErr(e)) {
      warnOnce('missing.requests', 'SITE DB: table requests missing, requests module disabled');
      return { ok: false, reason: 'no_requests_table' };
    }
    throw e;
  }
}

async function listRequests(limit = 20, offset = 0, status = null, types = null) {
  const lim = Math.max(1, Math.min(50, Number(limit) || 20));
  const off = Math.max(0, Number(offset) || 0);
  const rt = await resolveTable('requests', ['requests', 'tickets_requests']);
  if (!rt) return [];
  const cols = await getCols(rt);
  const idCol = pickCol(cols, ['id']);
  if (!idCol) return [];
  const typeCol = pickCol(cols, ['request_type', 'type', 'kind']);
  const stCol = pickCol(cols, ['status', 'state']);
  const s = (name, variants) => {
    const c = pickCol(cols, variants);
    return c ? `${qid(c)} AS ${qid(name)}` : `NULL AS ${qid(name)}`;
  };

  const where = [];
  const params = [];
  if (status && stCol) { where.push(`${qid(stCol)}=?`); params.push(String(status)); }
  if (Array.isArray(types) && types.length && typeCol) {
    where.push(`${qid(typeCol)} IN (${types.map(()=>'?').join(',')})`);
    params.push(...types.map(String));
  }
  const w = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  try {
    const rows = await fetchAll(
      `SELECT ${s('id', ['id'])},
              ${s('title', ['title', 'subject', 'name'])},
              ${s('author', ['author', 'author_username', 'created_by_username', 'created_by'])},
              ${s('request_type', ['request_type', 'type', 'kind'])},
              ${s('payload_json', ['payload_json'])},
              ${s('status', ['status', 'state'])},
              ${s('ticket_number', ['ticket_number', 'ticket_id', 'ticket'])},
              ${s('forum_link', ['forum_link', 'link', 'url'])},
              ${s('server_id', ['server_id'])},
              ${s('created_at', ['created_at'])},
              ${s('updated_at', ['updated_at'])}
       FROM ${qid(rt)}
       ${w}
       ORDER BY ${qid(idCol)} DESC
       LIMIT ? OFFSET ?`,
      [...params, lim, off]
    );
    return (rows || []).map(normalizeRequestRow);
  } catch (e) {
    if (!isNoSuchTableErr(e) && !isUnknownColumnErr(e)) throw e;
    warnOnce('missing.requests', 'SITE DB: table requests missing, requests module disabled');
    return [];
  }
}

// -------------------------
// Vacations (таблица сайта vacations)
// -------------------------

async function insertVacation(v) {
  // v: {author, type, start_date, end_date, days_count, reason, status, server_id}
  const author = String(v?.author || '').trim();
  const rawType = String(v?.type || '').trim().toLowerCase();
  const type = (rawType === 'dayoff' || rawType === 'day_off' || rawType === 'отгул') ? 'dayoff' : 'vacation';
  const start_date = String(v?.start_date || '').trim();
  const end_date = String(v?.end_date || '').trim();
  const days_count = Number(v?.days_count || 0) || 0;
  const reason = String(v?.reason || '').trim();
  const status = String(v?.status || 'pending').trim();
  const server_id = Number(v?.server_id || 0) || 0;
  const vt = await resolveTable('vacations', ['vacations_requests', 'vacations', 'leaves']);
  if (!vt) {
    warnOnce('missing.vacations', 'SITE DB: vacations/leaves table not found');
    return { id: 0 };
  }
  const cols = await getCols(vt);
  const c = {
    author: pickCol(cols, ['author', 'created_by_username', 'created_by', 'user_id']),
    type: pickCol(cols, ['type', 'kind']),
    start_date: pickCol(cols, ['start_date', 'date_from']),
    end_date: pickCol(cols, ['end_date', 'date_to']),
    days_count: pickCol(cols, ['days_count', 'days']),
    reason: pickCol(cols, ['reason', 'reason_user', 'text']),
    status: pickCol(cols, ['status', 'state']),
    server_id: pickCol(cols, ['server_id']),
    created_at: pickCol(cols, ['created_at']),
    updated_at: pickCol(cols, ['updated_at']),
  };
  const fields = [];
  const vals = [];
  const push = (col, val) => { if (col) { fields.push(qid(col)); vals.push(val); } };
  const now = new Date();
  let authorVal = author;
  if (c.author === 'user_id') {
    const u = await fetchOne('SELECT id FROM users WHERE username=? LIMIT 1', [author]);
    const uid = Number(u?.id);
    if (!Number.isFinite(uid)) return { id: 0 };
    authorVal = uid;
  }
  push(c.author, authorVal);
  push(c.type, type);
  push(c.start_date, start_date);
  push(c.end_date, end_date);
  push(c.days_count, days_count);
  push(c.reason, reason);
  push(c.status, status);
  push(c.server_id, server_id || null);
  push(c.created_at, now);
  push(c.updated_at, now);
  if (!fields.length) return { id: 0 };
  try {
    const [res] = await pool.query(
      `INSERT INTO ${qid(vt)}(${fields.join(',')}) VALUES(${fields.map(() => '?').join(',')})`,
      vals
    );
    return { id: res.insertId };
  } catch (e) {
    if (!isNoSuchTableErr(e) && !isUnknownColumnErr(e)) throw e;
    warnOnce('missing.vacations', 'SITE DB: vacations schema mismatch, vacations module disabled');
    return { id: 0 };
  }
}

async function getVacationById(id) {
  const vid = Number(id);
  if (!Number.isFinite(vid)) return null;
  const vt = await resolveTable('vacations', ['vacations_requests', 'vacations', 'leaves']);
  if (!vt) return null;
  const cols = await getCols(vt);
  const idCol = pickCol(cols, ['id']);
  if (!idCol) return null;
  const s = (name, variants) => {
    const c = pickCol(cols, variants);
    return c ? `${qid(c)} AS ${qid(name)}` : `NULL AS ${qid(name)}`;
  };
  try {
    const row = await fetchOne(
      `SELECT ${s('id', ['id'])},
              ${s('author', ['author', 'created_by_username', 'created_by', 'user_id'])},
              ${s('type', ['type', 'kind'])},
              ${s('start_date', ['start_date', 'date_from'])},
              ${s('end_date', ['end_date', 'date_to'])},
              ${s('days_count', ['days_count', 'days'])},
              ${s('reason', ['reason', 'reason_user', 'text'])},
              ${s('status', ['status', 'state'])},
              ${s('server_id', ['server_id'])},
              ${s('admin_comment', ['admin_comment', 'comment_admin'])},
              ${s('admin_comment_author', ['admin_comment_author', 'decided_by'])},
              ${s('admin_comment_updated_at', ['admin_comment_updated_at', 'decided_at'])},
              ${s('created_at', ['created_at'])},
              ${s('updated_at', ['updated_at'])}
       FROM ${qid(vt)}
       WHERE ${qid(idCol)}=?
       LIMIT 1`,
      [vid]
    );
    return normalizeVacationRow(row);
  } catch (e) {
    if (!isNoSuchTableErr(e) && !isUnknownColumnErr(e)) throw e;
    warnOnce('missing.vacations', 'SITE DB: table vacations missing, vacations module disabled');
    return null;
  }
}

async function updateVacationStatus(id, status, adminComment = null, adminAuthor = null) {
  const vid = Number(id);
  if (!Number.isFinite(vid)) return { ok: false, reason: 'bad_id' };
  const st = String(status || '').trim();
  if (!st) return { ok: false, reason: 'bad_status' };
  const vt = await resolveTable('vacations', ['vacations_requests', 'vacations', 'leaves']);
  if (!vt) return { ok: false, reason: 'no_vacations_table' };

  // попробуем обновить с admin_comment/_author если есть такие колонки
  const cols = await getCols(vt);
  const idCol = pickCol(cols, ['id']);
  const stCol = pickCol(cols, ['status', 'state']);
  const cmCol = pickCol(cols, ['admin_comment', 'comment_admin']);
  const caCol = pickCol(cols, ['admin_comment_author', 'decided_by']);
  const cuCol = pickCol(cols, ['admin_comment_updated_at', 'decided_at']);
  const upCol = pickCol(cols, ['updated_at']);
  if (!idCol) return { ok: false, reason: 'no_vacations_table' };
  const sets = [];
  const params = [];
  if (stCol) { sets.push(`${qid(stCol)}=?`); params.push(st); }
  if (cmCol) { sets.push(`${qid(cmCol)}=?`); params.push(adminComment); }
  if (caCol) {
    let decidedVal = adminAuthor;
    if (String(caCol) === 'decided_by') {
      const n = Number(adminAuthor);
      decidedVal = Number.isFinite(n) ? n : null;
    }
    sets.push(`${qid(caCol)}=?`);
    params.push(decidedVal);
  }
  if (cuCol) sets.push(`${qid(cuCol)}=NOW()`);
  if (upCol) sets.push(`${qid(upCol)}=NOW()`);
  if (!sets.length) return { ok: false, reason: 'no_vacations_table' };
  params.push(vid);
  try {
    const [res] = await pool.query(
      `UPDATE ${qid(vt)} SET ${sets.join(', ')} WHERE ${qid(idCol)}=?`,
      params
    );
    return { ok: true, affected: res?.affectedRows || 0 };
  } catch (e) {
    if (isNoSuchTableErr(e) || isUnknownColumnErr(e)) {
      warnOnce('missing.vacations', 'SITE DB: table vacations missing, vacations module disabled');
      return { ok: false, reason: 'no_vacations_table' };
    }
    throw e;
  }
}

async function listVacations(limit = 20, offset = 0, status = null) {
  const lim = Math.max(1, Math.min(50, Number(limit) || 20));
  const off = Math.max(0, Number(offset) || 0);
  const vt = await resolveTable('vacations', ['vacations_requests', 'vacations', 'leaves']);
  if (!vt) return [];
  const cols = await getCols(vt);
  const idCol = pickCol(cols, ['id']);
  if (!idCol) return [];
  const stCol = pickCol(cols, ['status', 'state']);
  const s = (name, variants) => {
    const c = pickCol(cols, variants);
    return c ? `${qid(c)} AS ${qid(name)}` : `NULL AS ${qid(name)}`;
  };
  const where = [];
  const params = [];
  if (status && stCol) { where.push(`${qid(stCol)}=?`); params.push(String(status)); }
  const w = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  try {
    const rows = await fetchAll(
      `SELECT ${s('id', ['id'])},
              ${s('author', ['author', 'created_by_username', 'created_by', 'user_id'])},
              ${s('type', ['type', 'kind'])},
              ${s('start_date', ['start_date', 'date_from'])},
              ${s('end_date', ['end_date', 'date_to'])},
              ${s('days_count', ['days_count', 'days'])},
              ${s('reason', ['reason', 'reason_user', 'text'])},
              ${s('status', ['status', 'state'])},
              ${s('server_id', ['server_id'])},
              ${s('created_at', ['created_at'])},
              ${s('updated_at', ['updated_at'])}
       FROM ${qid(vt)}
       ${w}
       ORDER BY ${qid(idCol)} DESC
       LIMIT ? OFFSET ?`,
      [...params, lim, off]
    );
    return Promise.all((rows || []).map((r) => normalizeVacationRow(r)));
  } catch (e) {
    if (!isNoSuchTableErr(e) && !isUnknownColumnErr(e)) throw e;
    warnOnce('missing.vacations', 'SITE DB: table vacations missing, vacations module disabled');
    return [];
  }
}


async function countRequests(status = null, types = null) {
  const rt = await resolveTable('requests', ['requests', 'tickets_requests']);
  if (!rt) return 0;
  const cols = await getCols(rt);
  const typeCol = pickCol(cols, ['request_type', 'type', 'kind']);
  const stCol = pickCol(cols, ['status', 'state']);
  const where = [];
  const params = [];
  if (status && stCol) { where.push(`${qid(stCol)}=?`); params.push(String(status)); }
  if (Array.isArray(types) && types.length && typeCol) {
    where.push(`${qid(typeCol)} IN (${types.map(()=>'?').join(',')})`);
    params.push(...types.map(String));
  }
  const w = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  try {
    const r = await fetchOne(`SELECT COUNT(*) AS cnt FROM ${qid(rt)} ${w}`, params);
    return Number(r?.cnt || 0);
  } catch (e) {
    if (!isNoSuchTableErr(e) && !isUnknownColumnErr(e)) throw e;
    warnOnce('missing.requests', 'SITE DB: table requests missing, requests module disabled');
    return 0;
  }
}

async function countVacations(status = null) {
  const vt = await resolveTable('vacations', ['vacations_requests', 'vacations', 'leaves']);
  if (!vt) return 0;
  const cols = await getCols(vt);
  const stCol = pickCol(cols, ['status', 'state']);
  const where = [];
  const params = [];
  if (status && stCol) { where.push(`${qid(stCol)}=?`); params.push(String(status)); }
  const w = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  try {
    const r = await fetchOne(`SELECT COUNT(*) AS cnt FROM ${qid(vt)} ${w}`, params);
    return Number(r?.cnt || 0);
  } catch (e) {
    if (!isNoSuchTableErr(e) && !isUnknownColumnErr(e)) throw e;
    warnOnce('missing.vacations', 'SITE DB: table vacations missing, vacations module disabled');
    return 0;
  }
}

async function listVacationsActive(limit = 20, offset = 0) {
  const lim = Math.max(1, Math.min(50, Number(limit) || 20));
  const off = Math.max(0, Number(offset) || 0);
  const vt = await resolveTable('vacations', ['vacations_requests', 'vacations', 'leaves']);
  if (!vt) return [];
  const cols = await getCols(vt);
  const idCol = pickCol(cols, ['id']);
  const endCol = pickCol(cols, ['end_date', 'date_to']);
  if (!idCol) return [];
  const s = (name, variants) => {
    const c = pickCol(cols, variants);
    return c ? `${qid(c)} AS ${qid(name)}` : `NULL AS ${qid(name)}`;
  };
  if (!endCol) {
    const rows = await listVacations(lim, off, null);
    return rows.filter((r) => {
      const st = normalizeVacationStatus(r?.status);
      return st !== 'rejected' && st !== 'cancelled';
    });
  }
  try {
    const stCol = pickCol(cols, ['status', 'state']);
    const stSel = stCol ? `${qid(stCol)} AS status` : `NULL AS status`;
    const rows = await fetchAll(
      `SELECT ${s('id', ['id'])},
              ${s('author', ['author', 'created_by_username', 'created_by'])},
              ${s('type', ['type', 'kind'])},
              ${s('start_date', ['start_date', 'date_from'])},
              ${s('end_date', ['end_date', 'date_to'])},
              ${s('days_count', ['days_count', 'days'])},
              ${s('reason', ['reason', 'text'])},
              ${stSel},
              ${s('server_id', ['server_id'])},
              ${s('created_at', ['created_at'])},
              ${s('updated_at', ['updated_at'])}
       FROM ${qid(vt)}
       WHERE ${qid(endCol)} >= CURDATE()
       ORDER BY ${qid(idCol)} DESC
       LIMIT ? OFFSET ?`,
      [lim, off]
    );
    const normalized = await Promise.all((rows || []).map((r) => normalizeVacationRow(r)));
    return normalized.filter((r) => r?.status !== 'rejected' && r?.status !== 'cancelled');
  } catch (e) {
    if (!isNoSuchTableErr(e) && !isUnknownColumnErr(e)) throw e;
    warnOnce('missing.vacations', 'SITE DB: table vacations missing, vacations module disabled');
    return [];
  }
}

async function countVacationsActive() {
  const vt = await resolveTable('vacations', ['vacations_requests', 'vacations', 'leaves']);
  if (!vt) return 0;
  const cols = await getCols(vt);
  const endCol = pickCol(cols, ['end_date', 'date_to']);
  if (!endCol) return 0;
  try {
    const stCol = pickCol(cols, ['status', 'state']);
    const stSel = stCol ? `${qid(stCol)} AS status` : `NULL AS status`;
    const rows = await fetchAll(
      `SELECT ${stSel}
       FROM ${qid(vt)}
       WHERE ${qid(endCol)} >= CURDATE()`
    );
    return (rows || []).filter((r) => {
      const st = normalizeVacationStatus(r?.status);
      return st !== 'rejected' && st !== 'cancelled';
    }).length;
  } catch (e) {
    if (!isNoSuchTableErr(e) && !isUnknownColumnErr(e)) throw e;
    warnOnce('missing.vacations', 'SITE DB: table vacations missing, vacations module disabled');
    return 0;
  }
}

async function listOpenTasksByDeadline(limit = 20) {
  const lim = Math.max(1, Math.min(100, Number(limit) || 20));
  const tt = await resolveTable('crm_task', ['crm_task', 'crm_tasks']);
  if (!tt) return [];
  const cols = await getCols(tt);
  const idCol = pickCol(cols, ['id']) || 'id';
  const stCol = pickCol(cols, ['status']);
  const prCol = pickCol(cols, ['priority']);
  const dlCol = pickCol(cols, ['deadline']);
  const s = (name, variants) => {
    const c = pickCol(cols, variants);
    return c ? `${qid(c)} AS ${qid(name)}` : `NULL AS ${qid(name)}`;
  };
  const where = stCol ? `WHERE ${qid(stCol)} IN ('todo','in_progress')` : '';
  const order = [
    dlCol ? `CASE WHEN ${qid(dlCol)} IS NULL THEN 1 ELSE 0 END ASC` : null,
    dlCol ? `${qid(dlCol)} ASC` : null,
    prCol ? `CASE ${qid(prCol)} WHEN 'highest' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END` : null,
    `${qid(idCol)} ASC`,
  ].filter(Boolean).join(', ');
  return fetchAll(
    `SELECT ${s('id', ['id'])},
            ${s('title', ['title'])},
            ${s('assignee_type', ['assignee_type'])},
            ${s('assignee_value', ['assignee_value'])},
            ${s('status', ['status'])},
            ${s('priority', ['priority'])},
            ${s('deadline', ['deadline'])},
            ${s('updated_at', ['updated_at', 'created_at'])}
     FROM ${qid(tt)}
     ${where}
     ORDER BY ${order}
     LIMIT ?`,
    [lim]
  );
}

async function countOpenTasksOverdue() {
  const tt = await resolveTable('crm_task', ['crm_task', 'crm_tasks']);
  if (!tt) return 0;
  const cols = await getCols(tt);
  const stCol = pickCol(cols, ['status']);
  const dlCol = pickCol(cols, ['deadline']);
  if (!stCol || !dlCol) return 0;
  const r = await fetchOne(
    `SELECT COUNT(*) AS cnt
     FROM ${qid(tt)}
     WHERE ${qid(stCol)} IN ('todo','in_progress')
       AND ${qid(dlCol)} IS NOT NULL
       AND ${qid(dlCol)} < CURDATE()`
  );
  return Number(r?.cnt || 0);
}

async function countOpenTasksDueSoon(days = 2) {
  const d = Math.max(1, Math.min(30, Number(days) || 2));
  const until = new Date(Date.now() + d * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const tt = await resolveTable('crm_task', ['crm_task', 'crm_tasks']);
  if (!tt) return 0;
  const cols = await getCols(tt);
  const stCol = pickCol(cols, ['status']);
  const dlCol = pickCol(cols, ['deadline']);
  if (!stCol || !dlCol) return 0;
  const r = await fetchOne(
    `SELECT COUNT(*) AS cnt
     FROM ${qid(tt)}
     WHERE ${qid(stCol)} IN ('todo','in_progress')
       AND ${qid(dlCol)} IS NOT NULL
       AND ${qid(dlCol)} >= CURDATE()
       AND ${qid(dlCol)} <= ?`,
    [until]
  );
  return Number(r?.cnt || 0);
}

async function findRecentDuplicateRequest(author, req) {
  const a = String(author || "").trim();
  const typ = String(req?.request_type || "").trim();
  if (!a || !typ) return null;
  const rt = await resolveTable('requests', ['requests', 'tickets_requests']);
  if (!rt) return null;
  const cols = await getCols(rt);
  const idCol = pickCol(cols, ['id']);
  const authorCol = pickCol(cols, ['author', 'author_username', 'created_by_username', 'created_by']);
  const typeCol = pickCol(cols, ['request_type', 'type', 'kind']);
  const createdCol = pickCol(cols, ['created_at']);
  const stCol = pickCol(cols, ['status', 'state']);
  const ticketCol = pickCol(cols, ['ticket_number', 'ticket_id', 'ticket']);
  const linkCol = pickCol(cols, ['forum_link', 'link', 'url']);
  const titleCol = pickCol(cols, ['title', 'subject', 'name']);
  if (!idCol || !authorCol || !createdCol) return null;

  const hours = Math.max(1, Math.min(168, Number(req?.windowHours || 24) || 24));
  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
  const title = String(req?.title || "").trim();
  const ticket = String(req?.ticket_number || "").trim();
  const link = String(req?.forum_link || "").trim();
  const stSel = stCol ? `${qid(stCol)} AS status` : `NULL AS status`;
  const baseWhere = [`${qid(authorCol)}=?`, `${qid(createdCol)}>=?`];
  const baseParams = [a, cutoff];
  if (typeCol) {
    baseWhere.push(`${qid(typeCol)}=?`);
    baseParams.push(typ);
  }

  if (typ === "ticket" && ticket && ticketCol) {
    const r = await fetchOne(
      `SELECT ${qid(idCol)} AS id, ${qid(createdCol)} AS created_at, ${stSel}
       FROM ${qid(rt)}
       WHERE ${baseWhere.join(' AND ')}
         AND ${qid(ticketCol)}=?
       ORDER BY ${qid(idCol)} DESC
       LIMIT 1`,
      [...baseParams, ticket]
    );
    if (r) return r;
  }

  if (typ === "forum" && link && linkCol) {
    const r = await fetchOne(
      `SELECT ${qid(idCol)} AS id, ${qid(createdCol)} AS created_at, ${stSel}
       FROM ${qid(rt)}
       WHERE ${baseWhere.join(' AND ')}
         AND ${qid(linkCol)}=?
       ORDER BY ${qid(idCol)} DESC
       LIMIT 1`,
      [...baseParams, link]
    );
    if (r) return r;
  }

  if (!titleCol) return null;
  return fetchOne(
    `SELECT ${qid(idCol)} AS id, ${qid(createdCol)} AS created_at, ${stSel}
     FROM ${qid(rt)}
     WHERE ${baseWhere.join(' AND ')}
       AND ${qid(titleCol)}=?
     ORDER BY ${qid(idCol)} DESC
     LIMIT 1`,
    [...baseParams, title]
  );
}

async function findRecentDuplicateVacation(author, vacation) {
  const a = String(author || "").trim();
  if (!a) return null;
  const vt = await resolveTable('vacations', ['vacations_requests', 'vacations', 'leaves']);
  if (!vt) return null;
  const cols = await getCols(vt);
  const idCol = pickCol(cols, ['id']);
  const authorCol = pickCol(cols, ['author', 'created_by_username', 'created_by', 'user_id']);
  const typeCol = pickCol(cols, ['type', 'kind']);
  const fromCol = pickCol(cols, ['start_date', 'date_from']);
  const toCol = pickCol(cols, ['end_date', 'date_to']);
  const reasonCol = pickCol(cols, ['reason', 'reason_user', 'text']);
  const serverCol = pickCol(cols, ['server_id']);
  const createdCol = pickCol(cols, ['created_at']);
  const stCol = pickCol(cols, ['status', 'state']);
  if (!idCol || !authorCol || !createdCol) return null;

  const hours = Math.max(1, Math.min(168, Number(vacation?.windowHours || 24) || 24));
  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString().slice(0, 19).replace("T", " ");
  const type = String(vacation?.type || "").trim();
  const df = String(vacation?.start_date || "").trim();
  const dt = String(vacation?.end_date || "").trim();
  const reason = String(vacation?.reason || "").trim();
  const sid = Number(vacation?.server_id || 0) || null;

  const where = [`${qid(authorCol)}=?`, `${qid(createdCol)}>=?`];
  const params = [a, cutoff];
  if (typeCol) { where.push(`${qid(typeCol)}=?`); params.push(type); }
  if (fromCol) { where.push(`${qid(fromCol)}=?`); params.push(df); }
  if (toCol) { where.push(`${qid(toCol)}=?`); params.push(dt); }
  if (reasonCol) { where.push(`${qid(reasonCol)}=?`); params.push(reason); }
  if (serverCol) { where.push(`COALESCE(${qid(serverCol)}, 0)=COALESCE(?, 0)`); params.push(sid); }
  if (stCol) where.push(`${qid(stCol)} IN ('pending','approved')`);
  const stSel = stCol ? `${qid(stCol)} AS status` : `NULL AS status`;

  return fetchOne(
    `SELECT ${qid(idCol)} AS id, ${qid(createdCol)} AS created_at, ${stSel}
     FROM ${qid(vt)}
     WHERE ${where.join(' AND ')}
     ORDER BY ${qid(idCol)} DESC
     LIMIT 1`,
    params
  );
}

module.exports = {
  init,
  isReady,
  getUserByTgUsername,
  getRoleLabelMap,
  getRoleMetaMap,
  getRolePos,
  getServersByIds,
  getUserBalances,
  getTransactions,
  countTransactions,
  countShopItems,
  getShopItems,
  getShopItemById,
  purchaseShopItemByTgUsername,
  getTasksMine,
  countTasksMine,
  getTasksAll,
  countTasksAll,
  getTaskById,
  setTaskStatus,
  getCrmCompGroupLabel,
  getCrmStatusLabel,
  getCrmPriorityLabel,
  getTaskAssigneeLabel,
  insertRequest,
  getRequestById,
  updateRequestStatus,
  listRequests,
  insertVacation,
  getVacationById,
  updateVacationStatus,
  listVacations,
  countRequests,
  countVacations,
  listVacationsActive,
  countVacationsActive,
  listOpenTasksByDeadline,
  countOpenTasksOverdue,
  countOpenTasksDueSoon,
  findRecentDuplicateRequest,
  findRecentDuplicateVacation
};
