// index.js — основной файл бота (редактируем ОДНО якорное сообщение)
require('dotenv').config();
const TelegramBot = require("node-telegram-bot-api");
const fs = require("fs");
const path = require("path");
let protobuf = null;
try {
  protobuf = require("protobufjs");
} catch (_) {}

const cfg = require("./config");

// Флаг готовности SITE DB (должен быть в модульном скоупе, используется в хелперах ниже)
let siteDbReady = false;

// Админ-топик (Forum Topics). Если задан ADMIN_THREAD_ID в .env — уведомления пойдут в конкретную тему.
const ADMIN_THREAD_ID = Number(process.env.ADMIN_THREAD_ID || 0);
function adminOpts(extra = {}) {
  const o = { parse_mode: "HTML", ...extra };
  if (ADMIN_THREAD_ID) o.message_thread_id = ADMIN_THREAD_ID;
  return o;
}
const log = require("./logger");
const db = require("./db");
const siteDb = require("./site_db");
const ui = require("./ui");
const fsm = require("./fsm");
const kb = require("./keyboards");
const rulesRemote = require("./rules_remote");

const { RULE_CATEGORIES } = require("./rules_catalog");
const { syncKbFromCode } = require("./seed_kb");
// Для кейсов: выбранное количество на пользователя (в памяти процесса)
const caseQtyByKey = new Map();

// Для "Совершенного Обменника": выбранное количество на пользователя (в памяти процесса)
const exchQtyByKey = new Map();

// Скидки на кейсы (пачками)
function caseDiscountPct(qty) {
  const q = Math.max(1, Number(qty) || 1);
  if (q >= 100) return 30;
  if (q >= 50) return 25;
  if (q >= 30) return 20;
  if (q >= 20) return 15;
  if (q >= 10) return 10;
  if (q >= 5) return 5;
  return 0;
}

function calcDiscountedTotal(unitPrice, qty) {
  const up = Number(unitPrice) || 0;
  const q = Math.max(1, Number(qty) || 1);
  const raw = up * q;
  const pct = caseDiscountPct(q);
  const discounted = Math.ceil((raw * (100 - pct)) / 100);
  return { raw, pct, total: discounted };
}



// -------------------------
// helpers
// -------------------------

function isAdmin(userId) {
  return cfg.ADMINS_SET && cfg.ADMINS_SET.has(Number(userId));
}

// -------------------------
// Access control (roles from SITE DB)
// -------------------------

function extractRoleNamesFromUser(u) {
  const out = new Set();
  try {
    const sr = safeJsonParse(u?.server_roles, {});
    for (const sid of Object.keys(sr || {})) {
      const obj = sr[sid] || {};
      for (const k of Object.keys(obj || {})) out.add(String(k));
      for (const v of Object.values(obj || {})) out.add(String(v));
    }
  } catch (_) {}
  if (u?.role) out.add(String(u.role));
  return out;
}

async function getAccess(from) {
  const tgUsername = from?.username;
  try {
    const u = await siteDb.getUserByTgUsername(tgUsername);
    const roleNames = extractRoleNamesFromUser(u || {});
    const meta = await siteDb.getRoleMetaMap();
    let maxPos = 0;
    for (const r of roleNames) {
      const p = Number(meta?.[r]?.id_pos || 0) || 0;
      if (p > maxPos) maxPos = p;
    }
    const stmodPos = Number(meta?.stmod?.id_pos || 0) || 0;
    const playerPos = Number(meta?.player?.id_pos || 0) || 0;
    const isPlayer = maxPos <= playerPos;
    const canApprove = isAdmin(from?.id) || maxPos >= stmodPos;
    return { u, roleNames, maxPos, stmodPos, isPlayer, canApprove };
  } catch (e) {
    // Fallback: SITE DB schema is unavailable/mismatched. Do not crash bot.
    log.warn("getAccess fallback (SITE DB unavailable)", String(e?.message || e));
    return {
      u: null,
      roleNames: new Set(),
      maxPos: 0,
      stmodPos: 0,
      isPlayer: false,
      canApprove: isAdmin(from?.id),
    };
  }
}

function tgIdLink(userId) {
  const id = Number(userId);
  if (!Number.isFinite(id)) return "—";
  return `<a href="tg://user?id=${id}">@id${id}</a>`;
}


function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}


function shortUrl(u, maxLen = 40) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1) + '…';
}

function statusRu(s) {
  if (s === 'in_progress') return 'В работе';
  if (s === 'todo') return 'К выполнению';
  if (s === 'done') return 'Готово';
  return String(s || '');
}

function priorityRu(p) {
  if (p === 'highest') return 'Критично';
  if (p === 'high') return 'Высокий';
  if (p === 'medium') return 'Средний';
  if (p === 'low') return 'Низкий';
  return String(p || '');
}

function leaveKindRu(kind) {
  const s = String(kind || '').trim().toLowerCase();
  if (s === 'vacation' || s.includes('отпуск')) return 'Отпуск';
  return 'Отгул';
}

function leaveStatusRu(status) {
  const s = String(status || '').trim().toLowerCase();
  if (s === 'approved' || s.includes('одобр') || s.includes('accept')) return 'Одобрено';
  if (s === 'rejected' || s.includes('отказ') || s.includes('declin') || s.includes('refus') || s.includes('deny')) return 'Отказано';
  if (s === 'cancelled' || s.includes('отмен') || s.includes('cancel')) return 'Отменено';
  return 'На рассмотрении';
}

function isLeavePending(status) {
  const s = String(status || '').trim().toLowerCase();
  if (!s) return true;
  if (s === 'pending' || s.includes('рассмотр')) return true;
  if (s === 'approved' || s.includes('одобр') || s.includes('accept')) return false;
  if (s === 'rejected' || s.includes('отказ') || s.includes('declin') || s.includes('refus') || s.includes('deny')) return false;
  if (s === 'cancelled' || s.includes('отмен') || s.includes('cancel')) return false;
  return s === 'pending';
}




function shopTypeRu(t) {
  const x = String(t || '').trim();
  const m = { roles: 'Привилегии', cases: 'Кейсы', item: 'Предметы', other: 'Другое', skill: 'Навыки', emo: 'Эмы' };
  return m[x] || x || '—';
}

function roleTermRu(term) {
  if (term === 'month') return 'Месяц';
  if (term === 'year') return 'Год';
  if (term === 'forever') return 'Навсегда';
  return '';
}

function parsePrivilegePrices(pp) {
  let v = pp;
  try {
    if (typeof v === 'string' && v.trim()) v = JSON.parse(v);
  } catch (_) {}
  const out = { month: 0, year: 0, forever: 0 };
  if (v && typeof v === 'object') {
    out.month = Number(v.month || 0) || 0;
    out.year = Number(v.year || 0) || 0;
    out.forever = Number(v.forever || 0) || 0;
  }
  return out;
}

function minPositive(...nums) {
  let best = null;
  for (const n of nums) {
    const x = Number(n);
    if (!Number.isFinite(x) || x <= 0) continue;
    best = best === null ? x : Math.min(best, x);
  }
  return best === null ? 0 : best;
}

function extractEmoCount(item) {
  const t = String(item?.type || '').trim();
  if (t !== 'emo') return 0;
  const mc = item?.minecraft_id;
  const n = Number(mc);
  if (Number.isFinite(n) && n > 0) return n;
  const name = String(item?.name || '');
  const m = name.match(/(\d{1,5})/);
  if (m) {
    const k = Number(m[1]);
    if (Number.isFinite(k) && k > 0) return k;
  }
  return 0;
}

async function sendAdminLog(bot, htmlText, extraOpts = {}) {
  const chatId = Number(cfg.ADMIN_CHAT_ID || 0);
  if (!Number.isFinite(chatId) || chatId === 0) return;
  const opts = { parse_mode: 'HTML', disable_web_page_preview: true, ...(extraOpts || {}) };
  const th = Number(cfg.ADMIN_THREAD_ID || 0);
  if (Number.isFinite(th) && th > 0 && !opts.message_thread_id) opts.message_thread_id = th;
  try {
    await bot.sendMessage(chatId, htmlText, opts);
  } catch (e) {
    log.error('admin log failed', String(e?.message || e));
  }
}

const BOT_SETTINGS_DEFAULTS = {
  reminders_enabled: "1",
  reminders_interval_min: "30",
  sla_due_soon_days: "2",
  duplicate_window_hours: "24",
  profile_precheck_enabled: "1",
};

function parseBool(v, fallback = false) {
  const s = String(v ?? "").trim().toLowerCase();
  if (!s) return fallback;
  return s === "1" || s === "true" || s === "yes" || s === "on";
}

function parseIntClamped(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function parseServerIds(raw) {
  if (Array.isArray(raw)) {
    return Array.from(new Set(raw.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0)));
  }
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? [Math.floor(raw)] : [];
  }
  const s = String(raw ?? "").trim();
  if (!s) return [];
  const j = safeJsonParse(s, null);
  if (Array.isArray(j)) {
    return Array.from(new Set(j.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0)));
  }
  return Array.from(
    new Set(
      s.split(",").map((x) => Number(String(x).trim())).filter((n) => Number.isFinite(n) && n > 0)
    )
  );
}

async function getBotSetting(key) {
  const k = String(key);
  const tries = [
    { sql: "SELECT s_value AS v FROM bot_settings WHERE s_key=? LIMIT 1", params: [k] },
    { sql: "SELECT value AS v FROM bot_settings WHERE `key`=? LIMIT 1", params: [k] },
    { sql: "SELECT setting_value AS v FROM bot_settings WHERE setting_key=? LIMIT 1", params: [k] },
  ];
  for (const t of tries) {
    try {
      const row = await db.fetchOne(t.sql, t.params);
      if (!row) continue;
      return row.v;
    } catch (_) {}
  }
  return BOT_SETTINGS_DEFAULTS[key];
}

async function setBotSetting(key, value) {
  const k = String(key);
  const v = String(value);
  const tries = [
    { sql: "INSERT INTO bot_settings(s_key,s_value) VALUES(?,?) ON DUPLICATE KEY UPDATE s_value=VALUES(s_value)", params: [k, v] },
    { sql: "INSERT INTO bot_settings(`key`,`value`) VALUES(?,?) ON DUPLICATE KEY UPDATE `value`=VALUES(`value`)", params: [k, v] },
    { sql: "INSERT INTO bot_settings(setting_key,setting_value) VALUES(?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)", params: [k, v] },
  ];
  let last = null;
  for (const t of tries) {
    try {
      await db.exec(t.sql, t.params);
      return;
    } catch (e) {
      last = e;
    }
  }
  if (last) throw last;
}

async function isProfilePrecheckEnabled() {
  const raw = await getBotSetting("profile_precheck_enabled");
  return parseBool(raw, true);
}

async function duplicateWindowHours() {
  const raw = await getBotSetting("duplicate_window_hours");
  return parseIntClamped(raw, 24, 1, 168);
}

async function remindersEnabled() {
  const raw = await getBotSetting("reminders_enabled");
  return parseBool(raw, true);
}

async function remindersIntervalMin() {
  const raw = await getBotSetting("reminders_interval_min");
  return parseIntClamped(raw, 30, 5, 240);
}

async function slaDueSoonDays() {
  const raw = await getBotSetting("sla_due_soon_days");
  return parseIntClamped(raw, 2, 1, 7);
}

async function logModAction(actorFrom, action, entity, entityId = null, details = null) {
  try {
    await db.exec(
      `INSERT INTO mod_actions(actor_user_id, actor_username, action, entity, entity_id, details_json)
       VALUES(?,?,?,?,?,?)`,
      [
        Number(actorFrom?.id || 0) || null,
        actorFrom?.username ? String(actorFrom.username) : null,
        String(action || ""),
        String(entity || ""),
        Number(entityId) || null,
        details ? JSON.stringify(details) : null,
      ]
    );
  } catch (e) {
    log.warn("mod action log failed", String(e?.message || e));
  }
}

function mainMenuWithSettings(userId, access) {
  const base = kb.mainMenuInline(isAdmin(userId), access?.isPlayer);
  const rows = Array.isArray(base?.inline_keyboard) ? [...base.inline_keyboard] : [];
  if (access?.canApprove) {
    rows.push([{ text: "🛡 Админка", callback_data: "menu:adminpanel" }]);
  }
  return { inline_keyboard: rows };
}

function tasksMenuInlineExt(canApprove = false) {
  const firstRow = [{ text: "📌 Мои задачи", callback_data: "tasks:mine" }];
  if (canApprove) firstRow.push({ text: "🗂 Все задачи", callback_data: "tasks:all" });
  const rows = [firstRow];
  rows.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);
  return { inline_keyboard: rows };
}

function adminPanelInline() {
  return {
    inline_keyboard: [
      [{ text: "🗂 Админка по серверам", callback_data: "adminpanel:servers" }],
      [{ text: "🌐 Админка на все", callback_data: "adminpanel:global" }],
      [{ text: "🏠 Главная", callback_data: "nav:home" }],
    ],
  };
}

function adminPanelServerPickInline(servers = []) {
  const rows = [];
  for (const s of servers || []) {
    const sid = Number(s?.id || 0);
    if (!Number.isFinite(sid) || sid <= 0) continue;
    rows.push([{ text: String(s?.name || `Сервер #${sid}`), callback_data: `adminpanel:server:${sid}` }]);
  }
  rows.push([{ text: "⬅️ Назад", callback_data: "menu:adminpanel" }]);
  rows.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);
  return { inline_keyboard: rows };
}

function adminPanelServerInline(serverId) {
  const sid = Number(serverId);
  return {
    inline_keyboard: [
      [{ text: "📝 Отчёты (все)", callback_data: "reports:admin" }],
      [{ text: "🧩 Задачи (все)", callback_data: "tasks:all:0" }],
      [{ text: "🗓 Отгулы (все)", callback_data: "leaves:all:0" }],
      [{ text: "⬅️ К серверам", callback_data: "adminpanel:servers" }],
      [{ text: "🏠 Главная", callback_data: "nav:home" }],
    ],
  };
}

async function ensureProfilePrecheck(from, access) {
  if (!(await isProfilePrecheckEnabled())) return { ok: true };
  if (!siteDbReady || !siteDb.isReady()) {
    return { ok: false, text: "⛔️ Нет подключения к БД сайта. Действие временно недоступно." };
  }
  const uname = String(from?.username || "").trim();
  if (!uname) {
    return { ok: false, text: "⛔️ Укажи username в Telegram и попробуй снова." };
  }
  if (!access?.u) {
    return { ok: false, text: `⛔️ Профиль @${escHtml(uname)} не найден в БД сайта.` };
  }
  return { ok: true };
}

function fmtShortDateTime(v) {
  const s = String(v || "");
  return s ? s.slice(0, 16).replace("T", " ") : "—";
}

let sparkProtoRoot = null;
function getSparkProtoRoot() {
  if (!protobuf) return null;
  if (sparkProtoRoot) return sparkProtoRoot;
  try {
    const protoPath = path.join(__dirname, "spark.proto");
    const src = fs.readFileSync(protoPath, "utf8");
    sparkProtoRoot = protobuf.parse(src).root;
    return sparkProtoRoot;
  } catch (_) {
    return null;
  }
}

function decodeSparkBinaryProfile(buf, contentType) {
  const root = getSparkProtoRoot();
  if (!root || !buf) return null;

  const ct = String(contentType || "").toLowerCase();
  const typeNames = ct.includes("sampler")
    ? ["spark.SamplerData", "spark.SamplerDataLite"]
    : ct.includes("health")
      ? ["spark.HealthData", "spark.HealthDataLite"]
      : ct.includes("heap")
        ? ["spark.HeapData", "spark.HeapDataLite"]
        : ["spark.SamplerData", "spark.HealthData", "spark.HeapData"];

  let obj = null;
  for (const tn of typeNames) {
    try {
      const T = root.lookupType(tn);
      const msg = T.decode(buf);
      obj = T.toObject(msg, { longs: Number, enums: String, defaults: false });
      if (obj) break;
    } catch (_) {}
  }
  if (!obj) return null;

  const ps = obj?.metadata?.platformStatistics || {};
  const tps = Number(ps?.tps?.last1m);
  const msptMean = Number(ps?.mspt?.last1m?.mean);
  const msptMedian = Number(ps?.mspt?.last1m?.median);
  const mspt = Number.isFinite(msptMean) ? msptMean : (Number.isFinite(msptMedian) ? msptMedian : null);

  const topWorlds = [];
  const topCauses = [];
  const threads = Array.isArray(obj?.threads) ? obj.threads : [];
  const serverThread = threads.find((t) => /server thread/i.test(String(t?.name || ""))) || threads[0] || null;
  const serverThreadTimes = Array.isArray(serverThread?.times) ? serverThread.times.map((x) => Number(x) || 0) : [];
  let sampleIdx = 0;
  if (serverThreadTimes.length) {
    let best = -1;
    for (let i = 0; i < serverThreadTimes.length; i++) {
      if (serverThreadTimes[i] > best) { best = serverThreadTimes[i]; sampleIdx = i; }
    }
  }
  const totalThreadTime = serverThreadTimes[sampleIdx] || threads.reduce((a, t) => a + (Number(t?.time) || 0), 0) || 0;

  const nodeTime = (n) => {
    if (Array.isArray(n?.times) && n.times.length) {
      const v = Number(n.times[Math.min(sampleIdx, n.times.length - 1)]);
      if (Number.isFinite(v)) return v;
      const mx = Math.max(...n.times.map((x) => Number(x) || 0));
      return Number.isFinite(mx) ? mx : 0;
    }
    return Number(n?.time || 0) || 0;
  };

  const pushNode = (arr, name, time) => {
    if (!name) return;
    const tm = Number(time);
    if (!Number.isFinite(tm) || tm <= 0) return;
    const percent = totalThreadTime > 0 ? (tm / totalThreadTime) * 100 : null;
    arr.push({ name, percent, time: tm });
  };

  function walkNode(n) {
    if (!n || typeof n !== "object") return;
    const cls = String(n.className || "");
    const mtd = String(n.methodName || "");
    const frame = (cls && mtd) ? `${cls}.${mtd}()` : `${cls}${mtd}`;
    const t = nodeTime(n);
    if (/MetaWorld:[^.\s]+.*tick\(\)/i.test(frame)) {
      pushNode(topWorlds, frame, t);
    }
    if (
      /WorldServer\.func_72939_s|World\.func_72939_s|updateEntities|TileEntity.*(updateEntity|func_145845_h)|tickServer|EventBus\.post|MultiWorldManager\.tick/i.test(frame)
      && !/MinecraftServer\.(run|func_71217_p)/i.test(frame)
    ) {
      pushNode(topCauses, frame, t);
    }
    for (const ch of (n.children || [])) walkNode(ch);
  }

  for (const th of threads) {
    for (const ch of (th.children || [])) walkNode(ch);
  }

  const pickTopUnique = (arr, take) => {
    arr.sort((a, b) => Number(b.time || 0) - Number(a.time || 0));
    const uniq = [];
    const seen = new Set();
    for (const w of arr) {
      const key = `${w.name}|${Math.round(Number(w.time || 0) * 1000)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uniq.push({ name: w.name, percent: w.percent, time: w.time });
      if (uniq.length >= take) break;
    }
    return uniq;
  };

  const uniqWorlds = pickTopUnique(topWorlds, 5);
  const uniqCauses = pickTopUnique(topCauses, 25);

  const rootNodes = [];
  const collectNodes = (n) => {
    if (!n || typeof n !== "object") return;
    const idx = rootNodes.length;
    rootNodes.push(n);
    for (const ch of (n.children || [])) collectNodes(ch);
    return idx;
  };
  for (const ch of (serverThread?.children || [])) collectNodes(ch);

  const worldByIdx = new Map();
  for (let i = 0; i < rootNodes.length; i++) {
    const n = rootNodes[i];
    const cls = String(n?.className || "");
    const mtd = String(n?.methodName || "");
    const frame = (cls && mtd) ? `${cls}.${mtd}()` : `${cls}${mtd}`;
    if (/MetaWorld:[^.\s]+.*tick\(\)/i.test(frame)) worldByIdx.set(i, frame);
  }

  const worldPercentByName = new Map(uniqWorlds.map((w) => [String(w.name), Number(w.percent || 0)]));
  const resolveCache = new Map();
  const resolveWorldName = (startIdx) => {
    if (resolveCache.has(startIdx)) return resolveCache.get(startIdx);
    const q = [{ idx: startIdx, depth: 0 }];
    const visited = new Set();
    const found = [];
    while (q.length) {
      const cur = q.shift();
      const key = `${cur.idx}`;
      if (visited.has(key)) continue;
      visited.add(key);
      if (worldByIdx.has(cur.idx)) {
        found.push({ name: worldByIdx.get(cur.idx), depth: cur.depth });
      }
      if (cur.depth >= 40) continue;
      const refs = rootNodes[cur.idx]?.childrenRefs || [];
      for (const r of refs) {
        const nx = Number(r);
        if (!Number.isFinite(nx) || nx < 0 || nx >= rootNodes.length) continue;
        q.push({ idx: nx, depth: cur.depth + 1 });
      }
    }
    if (!found.length) {
      resolveCache.set(startIdx, null);
      return null;
    }
    found.sort((a, b) => {
      if (a.depth !== b.depth) return a.depth - b.depth;
      return (worldPercentByName.get(String(b.name)) || 0) - (worldPercentByName.get(String(a.name)) || 0);
    });
    const resolved = found[0].name;
    resolveCache.set(startIdx, resolved);
    return resolved;
  };

  const perWorld = [];
  const causeRe = /update|tick|TileEntity|Entity|func_72939_s|func_145845_h|extractItems|transferContents|func_70071_h_|func_70636_d|pathfollow/i;
  const genericRe = /cpw\.mods\.fml|ASMEventHandler|EventBus\.post|MultiWorldManager|MinecraftServer\.(run|func_71217_p)|java\.lang\.Thread\.run/i;

  for (const w of uniqWorlds.slice(0, 3)) {
    let worldIdx = -1;
    let bestDepth = 999;
    let bestTime = -1;
    for (let i = 0; i < rootNodes.length; i++) {
      const name = worldByIdx.get(i);
      if (name !== String(w.name)) continue;
      const tm = nodeTime(rootNodes[i]);
      if (tm > bestTime || (tm === bestTime && bestDepth > 0)) {
        bestTime = tm;
        worldIdx = i;
        bestDepth = 0;
      }
    }

    const acc = [];
    if (worldIdx >= 0) {
      const q = [{ idx: worldIdx, depth: 0 }];
      const visited = new Set();
      while (q.length) {
        const cur = q.shift();
        const vk = `${cur.idx}`;
        if (visited.has(vk)) continue;
        visited.add(vk);

        const n = rootNodes[cur.idx];
        if (!n) continue;
        const cls = String(n.className || "");
        const mtd = String(n.methodName || "");
        const frame = (cls && mtd) ? `${cls}.${mtd}()` : `${cls}${mtd}`;
        const tm = nodeTime(n);
        const pct = totalThreadTime > 0 ? (tm / totalThreadTime) * 100 : null;

        if (
          tm > 0 &&
          causeRe.test(frame) &&
          !genericRe.test(frame) &&
          !/MetaWorld:[^.\s]+.*tick\(\)/i.test(frame)
        ) {
          acc.push({ name: frame, time: tm, percent: pct, depth: cur.depth });
        }

        if (cur.depth >= 45) continue;
        for (const r of (n.childrenRefs || [])) {
          const nx = Number(r);
          if (!Number.isFinite(nx) || nx < 0 || nx >= rootNodes.length) continue;
          q.push({ idx: nx, depth: cur.depth + 1 });
        }
      }
    }

    acc.sort((a, b) => {
      if (Number(b.time || 0) !== Number(a.time || 0)) return Number(b.time || 0) - Number(a.time || 0);
      return Number(a.depth || 0) - Number(b.depth || 0);
    });

    const uniq = [];
    const seen = new Set();
    for (const c of acc) {
      const k = String(c.name || "");
      if (!k || seen.has(k)) continue;
      seen.add(k);
      uniq.push({ name: c.name, time: c.time, percent: c.percent });
      if (uniq.length >= 12) break;
    }

    perWorld.push({
      worldName: String(w.name),
      worldPercent: worldPercentByName.get(String(w.name)) || Number(w.percent || 0),
      causes: uniq,
    });
  }

  return {
    serverLabel: String(obj?.metadata?.platform?.name || "").trim() || null,
    tps: Number.isFinite(tps) ? tps : null,
    mspt: Number.isFinite(mspt) ? mspt : null,
    topWorlds: uniqWorlds,
    topCauses: uniqCauses,
    perWorld,
    decodedType: ct.includes("sampler") ? "sampler" : (ct.includes("health") ? "health" : "heap"),
  };
}

function sparkMimeByFilename(name) {
  const n = String(name || "").toLowerCase();
  if (n.endsWith(".sparkprofile")) return "application/x-spark-sampler";
  if (n.endsWith(".sparkhealth")) return "application/x-spark-health";
  if (n.endsWith(".sparkheap")) return "application/x-spark-heap";
  return "";
}

async function fetchSparkFromTelegramFile(bot, fileId, filename = "") {
  const link = await bot.getFileLink(String(fileId));
  const res = await fetch(link, { headers: { "user-agent": "Mozilla/5.0 (compatible; mcbot/1.0)" } });
  if (!res.ok) throw new Error(`telegram file download failed: HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  const ct = sparkMimeByFilename(filename) || String(res.headers.get("content-type") || "").toLowerCase();
  const decoded = decodeSparkBinaryProfile(Buffer.from(ab), ct || "application/x-spark-sampler");
  if (decoded) {
    return {
      __sparkBinaryDecoded: true,
      ...decoded,
      contentType: ct,
      byteLength: Number(ab.byteLength || 0),
      sourceUrl: "telegram:file",
    };
  }
  return {
    __sparkBinary: true,
    contentType: ct || "application/octet-stream",
    byteLength: Number(ab.byteLength || 0),
    sourceUrl: "telegram:file",
  };
}

function buildSparkSummary(an) {
  const summary = [];
  const worldDisplay = (raw) => {
    const s = String(raw || "");
    const m = s.match(/MetaWorld:([0-9a-f-]{36})/i);
    return m ? m[1] : s;
  };

  const modLabelFromFrame = (frame) => {
    const f = String(frame || "");
    if (f.startsWith("com.rwtema.extrautils.")) return "Extra Utilities";
    if (f.startsWith("ic2.")) return "IndustrialCraft 2";
    if (f.startsWith("com.enderio.") || f.startsWith("crazypants.enderio.")) return "EnderIO";
    if (f.startsWith("cofh.thermalexpansion.")) return "Thermal Expansion";
    if (f.startsWith("openblocks.")) return "OpenBlocks";
    if (f.startsWith("powercrystals.minefactoryreloaded.")) return "MineFactory Reloaded";
    if (f.startsWith("thaumcraft.") || f.startsWith("thaumic.")) return "Thaumcraft/Addon";
    if (f.startsWith("appeng.")) return "Applied Energistics 2";
    if (f.startsWith("net.divinerpg.")) return "DivineRPG";
    if (f.startsWith("ru.justagod.")) return "Justagod/Core";
    if (f.startsWith("su.metalabs.kislorod4ik.")) return "Metalabs K4";
    if (f.startsWith("su.metalabs.")) return "Metalabs/кастом";
    if (f.startsWith("net.minecraft.")) return "Vanilla/Forge";

    const m = f.match(/^([a-z0-9_]+)\.([a-z0-9_]+)\./i);
    if (m) return `${m[1]}.${m[2]}`;
    return "Другое";
  };

  const issueLabelFromFrame = (frame) => {
    const f = String(frame || "");
    if (/TileEntityTransferNode\.updateEntity/i.test(f)) return "TransferNode";
    if (/TileEntityBlock\.updateEntity/i.test(f)) return "IC2 TileEntity";
    if (/TileAdvancedIOPort/i.test(f)) return "Advanced IOPort";
    if (/TileChestCreative/i.test(f)) return "Creative Chest";
    if (/extractItems|transferContents/i.test(f)) return "Массовый item transfer";
    if (/EntityMob|EntityLiving|func_70071_h_|func_70636_d|updateEntityActionState|pathfollow/i.test(f)) return "Мобы (entity tick)";
    if (/updateEntities|func_72939_s/i.test(f)) return "Entity/Tile tick";
    if (/TileEntity.*updateEntity|func_145845_h/i.test(f)) return "TileEntity tick";
    return f;
  };

  const genericFrameRe = /MetaWorld:[^.\s]+.*tick\(\)|cpw\.mods\.fml|ASMEventHandler|EventBus\.post|MultiWorldManager|MinecraftServer\.(run|func_71217_p)|java\.lang\.Thread\.run|World(Server)?\.func_72939_s/i;

  let actionableCount = 0;
  const worldItems = Array.isArray(an.perWorld) ? an.perWorld.slice(0, 3) : [];
  const allCauseNames = (worldItems || []).flatMap((w) => (w.causes || []).map((c) => String(c?.name || "")));
  const causePercents = (worldItems || []).flatMap((w) => (w.causes || []).map((c) => Number(c?.percent || 0))).filter((x) => Number.isFinite(x));
  const maxCausePct = causePercents.length ? Math.max(...causePercents) : 0;
  const mobSignal = allCauseNames.some((f) => /EntityMob|EntityLiving|func_70071_h_|func_70636_d|updateEntityActionState|pathfollow|divinerpg/i.test(f));
  const techSignal = allCauseNames.some((f) => /GC_active|libpthread|NetworkManager|NetworkSystem|handshake|onLogin|ServerConfigurationManager/i.test(f));

  if (worldItems.length) {
    summary.push("Топ-3 проблемных мира:");
    let idx = 1;
    let firstWorld = true;
    for (const w of worldItems) {
      if (!firstWorld) summary.push("");
      firstWorld = false;
      const wp = Number.isFinite(Number(w.worldPercent)) ? Number(w.worldPercent).toFixed(2) : "—";
      summary.push(`${idx}. ${worldDisplay(w.worldName)} (~${wp}%)`);

      const compact = [];
      const seen = new Set();
      for (const c of (w.causes || [])) {
        const frame = String(c?.name || "");
        if (!frame || genericFrameRe.test(frame)) continue;
        const mod = modLabelFromFrame(frame);
        const issue = issueLabelFromFrame(frame);
        if (mod === "Другое") continue;
        const key = `${mod}|${issue}`;
        if (seen.has(key)) continue;
        seen.add(key);
        compact.push({ mod, issue, percent: c.percent });
        if (compact.length >= 2) break;
      }

      if (!compact.length) {
        summary.push("   - причины по модам не выделены");
      } else {
        actionableCount += compact.length;
        for (const c of compact) {
          const pct = Number.isFinite(Number(c.percent)) ? ` (~${Number(c.percent).toFixed(2)}%)` : "";
          summary.push(`   - ${c.mod}: ${c.issue}${pct}`);
        }
      }
      idx += 1;
    }
  } else {
    summary.push("По мирам: не удалось построить разбор.");
  }

  const tps = Number(an.tps);
  const mspt = Number(an.mspt);
  const w1 = Number(worldItems?.[0]?.worldPercent || 0);
  const w2 = Number(worldItems?.[1]?.worldPercent || 0);
  const hardTech = (Number.isFinite(mspt) && mspt >= 190) || (Number.isFinite(tps) && tps <= 5);
  const perfCritical = (Number.isFinite(mspt) && mspt >= 160) || (Number.isFinite(tps) && tps <= 6);
  const perfSevere = (Number.isFinite(mspt) && mspt >= 120) || (Number.isFinite(tps) && tps <= 10);
  const diffuseLoad = w1 < 70 && w2 >= 8;
  const weakLocalizedRoot = maxCausePct < 8;
  const islandMobCase = mobSignal && maxCausePct >= 8;
  const incidentType = (hardTech || (!islandMobCase && (techSignal || (perfCritical && (diffuseLoad || weakLocalizedRoot)) || (perfSevere && techSignal))))
    ? "tech"
    : "island";
  const incidentNote = incidentType === "tech"
    ? "Класс: Тех. эскалация"
    : "Класс: Остров (нужно проверить миры из списка)";

  if (incidentType === "tech") {
    const lines = [];
    lines.push("Информация была передена старшему составу. Ожидайте реакции.");
    let reason = "системная деградация, локальная причина по острову не подтверждена";
    if (techSignal) reason += "; есть системные сигналы (сеть/логины/GC)";
    else if (diffuseLoad) reason += "; нагрузка размазана между мирами";
    else if (weakLocalizedRoot) reason += "; нет выраженного доминирующего мод-узла";
    lines.push(`Причина: ${reason}.`);
    return { text: lines.join("\n"), incidentType, incidentNote };
  }

  return {
    text: summary.join("\n"),
    incidentType,
    incidentNote,
  };
}

function parseSparkUrlFromText(text) {
  const s = String(text || "").trim();
  const m = s.match(/https?:\/\/[^\s]+/i);
  if (!m) return null;
  try {
    const u = new URL(m[0]);
    return u.toString();
  } catch (_) {
    return null;
  }
}

function parseSparkCodeFromUrl(sparkUrl) {
  try {
    const u = new URL(String(sparkUrl || ""));
    const parts = u.pathname.split("/").filter(Boolean).map((x) => String(x));
    for (const p of parts) {
      if (/^[a-z0-9_-]{8,40}$/i.test(p)) return p;
    }
    for (const [k, v] of u.searchParams.entries()) {
      if (/^(id|code|profile|spark)$/i.test(String(k)) && /^[a-z0-9_-]{8,40}$/i.test(String(v || ""))) {
        return String(v);
      }
    }
    const all = `${u.pathname} ${u.search}`.match(/[a-z0-9_-]{8,40}/gi) || [];
    for (const m of all) {
      if (/^[a-z0-9_-]{8,40}$/i.test(m)) return m;
    }
    return "";
  } catch (_) {
    return "";
  }
}

async function fetchSparkRawData(sparkUrl) {
  const input = new URL(String(sparkUrl));
  const code = parseSparkCodeFromUrl(sparkUrl);
  const candidates = [];
  const pushCandidate = (urlString) => {
    try {
      const u = new URL(urlString);
      u.searchParams.set("raw", "1");
      const s = u.toString();
      if (!candidates.includes(s)) candidates.push(s);
    } catch (_) {}
  };

  pushCandidate(input.toString());
  if (code) {
    pushCandidate(`${input.protocol}//${input.host}/${code}`);
    pushCandidate(`https://spark.lucko.me/${code}`);
    try {
      const bbBase = `${input.protocol}//${input.host}/bytebin/${code}`;
      const bb = new URL(bbBase);
      const bbs = bb.toString();
      if (!candidates.includes(bbs)) candidates.push(bbs);
    } catch (_) {}
  }

  let lastErr = null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    for (const candidate of candidates) {
      try {
        const res = await fetch(candidate, {
          signal: ctl.signal,
          headers: {
            "accept": "application/json,text/plain,*/*,application/x-spark-sampler,application/x-spark-heap,application/x-spark-health",
            "user-agent": "Mozilla/5.0 (compatible; mcbot/1.0)",
          },
        });
        if (!res.ok) {
          lastErr = new Error(`HTTP ${res.status} (${candidate})`);
          continue;
        }
        const ct = String(res.headers.get("content-type") || "").toLowerCase();
        if (ct.includes("application/x-spark-")) {
          const ab = await res.arrayBuffer();
          const decoded = decodeSparkBinaryProfile(Buffer.from(ab), ct);
          if (decoded) {
            return {
              __sparkBinaryDecoded: true,
              ...decoded,
              contentType: ct,
              byteLength: Number(ab.byteLength || 0),
              sourceUrl: candidate,
            };
          }
          return {
            __sparkBinary: true,
            contentType: ct,
            byteLength: Number(ab.byteLength || 0),
            sourceUrl: candidate,
          };
        }
        const txt = await res.text();
        try {
          return JSON.parse(txt);
        } catch (_) {
          lastErr = new Error(`raw endpoint returned non-JSON (${candidate})`);
        }
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error("no working raw endpoint");
  } finally {
    clearTimeout(timer);
  }
}

function analyzeSparkRaw(raw) {
  if (raw && raw.__sparkBinaryDecoded) {
    const tps = Number(raw.tps);
    const mspt = Number(raw.mspt);
    let verdict = "warn";
    if (Number.isFinite(tps) || Number.isFinite(mspt)) {
      const bad = (Number.isFinite(tps) && tps < 18) || (Number.isFinite(mspt) && mspt > 80);
      const warn = (Number.isFinite(tps) && tps < 19.5) || (Number.isFinite(mspt) && mspt > 50);
      verdict = bad ? "critical" : (warn ? "warn" : "ok");
    }

    const report = buildSparkSummary({
      tps: Number.isFinite(tps) ? tps : null,
      mspt: Number.isFinite(mspt) ? mspt : null,
      topWorlds: raw.topWorlds || [],
      topCauses: raw.topCauses || [],
      perWorld: raw.perWorld || [],
      decodedType: raw.decodedType || "unknown",
    });

    return {
      tps: Number.isFinite(tps) ? tps : null,
      mspt: Number.isFinite(mspt) ? mspt : null,
      verdict,
      serverLabel: raw.serverLabel || null,
      topWorlds: raw.topWorlds || [],
      topCauses: raw.topCauses || [],
      perWorld: raw.perWorld || [],
      summaryText: report.text,
      incidentType: report.incidentType,
      incidentNote: report.incidentNote,
    };
  }

  if (raw && raw.__sparkBinary) {
    return {
      tps: null,
      mspt: null,
      verdict: "warn",
      serverLabel: null,
      topWorlds: [],
      summaryText:
        "Профиль получен в бинарном формате spark (bytebin).\n" +
        `Тип: ${raw.contentType || "unknown"}\n` +
        `Размер: ${Number(raw.byteLength || 0)} байт\n` +
        "Авто-разбор TPS/MSPT для этого формата пока недоступен в боте.",
    };
  }

  const tpsVals = [];
  const msptVals = [];
  const worldLoads = [];

  const seen = new Set();
  function pushNum(arr, val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return;
    const key = `${arr === tpsVals ? "t" : "m"}:${n}`;
    if (seen.has(key)) return;
    seen.add(key);
    arr.push(n);
  }

  function nodePct(obj) {
    const cands = [obj?.percent, obj?.percentage, obj?.value, obj?.weight, obj?.self, obj?.total];
    for (const c of cands) {
      const n = Number(c);
      if (Number.isFinite(n) && n >= 0 && n <= 100) return n;
    }
    return null;
  }

  function walk(v, path = []) {
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, path);
      return;
    }
    if (typeof v !== "object") return;

    const name = typeof v.name === "string" ? v.name : "";
    if (name) {
      if (/MetaWorld:[^.\s]+\.tick\(\)/i.test(name)) {
        const p = nodePct(v);
        worldLoads.push({ name, percent: p });
      }
      if (/updateEntities\(\)/i.test(name)) {
        const p = nodePct(v);
        worldLoads.push({ name, percent: p });
      }
    }

    for (const [k, x] of Object.entries(v)) {
      const p = [...path, k].join(".").toLowerCase();
      if (typeof x === "number") {
        if (/tps/.test(p) && x > 0 && x <= 30) pushNum(tpsVals, x);
        if (/(mspt|ticktime|tick_time|tickduration|tick_duration)/.test(p) && x > 0 && x < 2000) pushNum(msptVals, x);
      } else if (x && typeof x === "object") {
        walk(x, [...path, k]);
      }
    }
  }

  walk(raw, []);

  const tps = tpsVals.length ? Math.max(...tpsVals) : null;
  const mspt = msptVals.length ? Math.min(...msptVals.filter((n) => n > 0)) : null;

  let verdict = "warn";
  if (tps !== null || mspt !== null) {
    const bad = (tps !== null && tps < 18) || (mspt !== null && mspt > 80);
    const warn = (tps !== null && tps < 19.5) || (mspt !== null && mspt > 50);
    verdict = bad ? "critical" : (warn ? "warn" : "ok");
  }

  worldLoads.sort((a, b) => (Number(b.percent || -1) - Number(a.percent || -1)));
  const topWorlds = worldLoads.slice(0, 5);

  const summary = [];
  summary.push(`TPS: ${tps !== null ? tps.toFixed(2) : "нет данных"}`);
  summary.push(`MSPT: ${mspt !== null ? mspt.toFixed(2) : "нет данных"}`);
  if (topWorlds.length) {
    summary.push("Top узлы:");
    for (const w of topWorlds) {
      const pct = Number.isFinite(Number(w.percent)) ? ` (${Number(w.percent).toFixed(2)}%)` : "";
      summary.push(`- ${w.name}${pct}`);
    }
  }

  const serverLabel =
    String(raw?.platform?.name || raw?.metadata?.platform || raw?.meta?.platform || raw?.serverName || "").trim() || null;

  return {
    tps,
    mspt,
    verdict,
    serverLabel,
    topWorlds,
    summaryText: summary.join("\n"),
    incidentType: "unknown",
    incidentNote: "",
  };
}

async function saveSparkCheck(row) {
  const res = await db.exec(
    `INSERT INTO spark_checks(created_by, created_by_username, spark_url, spark_code, server_label, tps_value, mspt_value, verdict, summary_text, details_json)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
    [
      Number(row.createdBy || 0) || null,
      row.createdByUsername ? String(row.createdByUsername) : null,
      String(row.sparkUrl || ""),
      row.sparkCode ? String(row.sparkCode) : null,
      row.serverLabel ? String(row.serverLabel) : null,
      row.tps !== null && row.tps !== undefined ? Number(row.tps) : null,
      row.mspt !== null && row.mspt !== undefined ? Number(row.mspt) : null,
      String(row.verdict || "warn"),
      String(row.summaryText || ""),
      row.details ? JSON.stringify(row.details) : null,
    ]
  );
  return Number(res?.insertId || 0) || 0;
}

function renderSettingsKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "ℹ️ Подсказка", callback_data: "settings:help" }],
      [
        { text: "🔁 Напоминания", callback_data: "settings:toggle:reminders_enabled" },
        { text: "👤 Precheck", callback_data: "settings:toggle:profile_precheck_enabled" },
      ],
      [
        { text: "⏱ 15м", callback_data: "settings:set:reminders_interval_min:15" },
        { text: "⏱ 30м", callback_data: "settings:set:reminders_interval_min:30" },
        { text: "⏱ 60м", callback_data: "settings:set:reminders_interval_min:60" },
      ],
      [
        { text: "SLA +1д", callback_data: "settings:set:sla_due_soon_days:1" },
        { text: "SLA +2д", callback_data: "settings:set:sla_due_soon_days:2" },
        { text: "SLA +3д", callback_data: "settings:set:sla_due_soon_days:3" },
      ],
      [
        { text: "Дубли 6ч", callback_data: "settings:set:duplicate_window_hours:6" },
        { text: "Дубли 24ч", callback_data: "settings:set:duplicate_window_hours:24" },
        { text: "Дубли 48ч", callback_data: "settings:set:duplicate_window_hours:48" },
      ],
      [{ text: "🏠 Главная", callback_data: "nav:home" }],
    ],
  };
}

async function renderSettingsText() {
  const rem = await remindersEnabled();
  const remMin = await remindersIntervalMin();
  const dueDays = await slaDueSoonDays();
  const dupH = await duplicateWindowHours();
  const pre = await isProfilePrecheckEnabled();
  return (
    "⚙️ <b>Настройки бота</b>\n\n" +
    `Напоминания: <b>${rem ? "ON" : "OFF"}</b>\n` +
    `Интервал напоминаний: <b>${remMin} мин</b>\n` +
    `SLA окно: <b>${dueDays} дн</b>\n` +
    `Антидубли: <b>${dupH} ч</b>\n` +
    `Проверка профиля: <b>${pre ? "ON" : "OFF"}</b>`
  );
}

function renderSettingsHelpText() {
  return (
    "ℹ️ <b>Подсказка по настройкам</b>\n\n" +
    "<b>Напоминания</b> — включить/выключить SLA-напоминания по задачам.\n" +
    "<b>Интервал напоминаний</b> — как часто бот проверяет и шлёт SLA-уведомления (в минутах).\n" +
    "<b>SLA окно</b> — сколько дней вперёд считать задачи «скоро просрочатся».\n" +
    "<b>Антидубли</b> — окно (часы), в котором одинаковые заявки не отправляются повторно.\n" +
    "<b>Проверка профиля (Precheck)</b> — перед действиями бот проверяет, что пользователь найден в БД сайта.\n\n" +
    "<b>Расшифровка Spark:</b>\n" +
    "TPS — тиков в секунду (норма ~20).\n" +
    "MSPT — миллисекунд на 1 тик (норма до ~50, чем выше — тем хуже).\n\n" +
    "Для island-кейса: проверь миры/моды из списка.\n" +
    "Для tech-кейса: передай информацию старшему составу."
  );
}

async function trySendSlaReminder(bot) {
  if (!(await remindersEnabled())) return;
  if (!siteDbReady || !siteDb.isReady()) return;
  if (!cfg.ADMIN_CHAT_ID) return;

  const everyMin = await remindersIntervalMin();
  const dueDays = await slaDueSoonDays();
  const now = new Date();

  const state = await db.fetchOne(
    "SELECT last_sent_at, last_payload_hash FROM reminder_state WHERE s_key='sla_tasks' LIMIT 1"
  );
  if (state?.last_sent_at) {
    const lastTs = Date.parse(String(state.last_sent_at).replace(" ", "T"));
    if (Number.isFinite(lastTs) && now.getTime() - lastTs < everyMin * 60 * 1000) return;
  }

  const overdue = await siteDb.countOpenTasksOverdue();
  const soon = await siteDb.countOpenTasksDueSoon(dueDays);
  if (overdue <= 0 && soon <= 0) return;

  const top = await siteDb.listOpenTasksByDeadline(5);
  const topIds = top.map((t) => Number(t.id)).filter((x) => Number.isFinite(x));
  const payloadHash = `${overdue}|${soon}|${topIds.join(",")}`;
  if (state?.last_payload_hash && state.last_payload_hash === payloadHash && state?.last_sent_at) return;

  let text =
    "⏱ <b>SLA напоминание по задачам</b>\n\n" +
    `Просрочено: <b>${overdue}</b>\n` +
    `Срок до +${dueDays} дн: <b>${soon}</b>\n\n`;
  for (const t of top) {
    const dl = t.deadline ? String(t.deadline).slice(0, 10) : "—";
    text += `• #${Number(t.id)} ${escHtml(shortUrl(t.title || "", 40))} (до ${escHtml(dl)})\n`;
  }
  text += "\nОткройте раздел задач в боте.";

  await sendAdminLog(bot, text);
  await db.exec(
    `INSERT INTO reminder_state(s_key,last_sent_at,last_payload_hash)
     VALUES('sla_tasks', NOW(), ?)
     ON DUPLICATE KEY UPDATE last_sent_at=VALUES(last_sent_at), last_payload_hash=VALUES(last_payload_hash)`,
    [payloadHash]
  );
}

function pluralBall(n) {
  const x = Math.abs(Number(n) || 0);
  const mod10 = x % 10;
  const mod100 = x % 100;
  if (mod10 === 1 && mod100 !== 11) return "балл";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "балла";
  return "баллов";
}
function parseTeamsFromUser(u) {
  // team_group: event_makers, junior, senior, admin_staff
  const rolesRaw = [];
  try {
    const sr = safeJsonParse(u?.server_roles, {});
    for (const sid of Object.keys(sr || {})) {
      const obj = sr[sid] || {};
      rolesRaw.push(...Object.keys(obj));
      rolesRaw.push(...Object.values(obj));
    }
  } catch (_) {}

  if (u?.role) rolesRaw.push(String(u.role));
  const roles = new Set(rolesRaw.filter(Boolean).map(String));

  const teams = new Set();

  const hasAny = (arr) => arr.some((x) => roles.has(x));

  if (hasAny(['event','st_event','game_design','vidacha_zp','staj_event'])) teams.add('event_makers');
  if (hasAny(['staj','tester','tester_view','tester_editor','tester_creator','helper','moderator'])) teams.add('junior');
  if (hasAny(['stmod','curator','headmod','glmod'])) teams.add('senior');
  if (hasAny(['admin','locadmin','crm_editor','crm_view_all','crm_view_my','inventor_all','inventor_my'])) teams.add('admin_staff');

  // fallback: если вообще ничего не получилось — пусть хотя бы junior для мод.персонала
  if (!teams.size && (roles.size > 0)) teams.add('junior');

  return Array.from(teams);
}


function safeJsonParse(v, fallback) {
  try {
    if (v === null || v === undefined) return fallback;
    if (typeof v === 'object') return v;
    return JSON.parse(String(v));
  } catch (_) {
    return fallback;
  }
}

function friendlyServerName(name) {
  const s = String(name || '').trim();
  // "McSkill - OneBlock" -> "OneBlock"
  return s.replace(/^McSkill\s*-\s*/i, '').trim() || s;
}


async function resolveServerNameById(sid) {
  const id = Number(sid);
  if (!Number.isFinite(id) || !id) return "—";
  if (!siteDbReady || !siteDb.isReady()) return `Сервер #${id}`;
  try {
    const [srv] = await siteDb.getServersByIds([id]);
    return friendlyServerName(srv?.name || `Сервер #${id}`);
  } catch (_) {
    return `Сервер #${id}`;
  }
}

function isOneBlockServer(serverName) {
  return /oneblock/i.test(String(serverName || ""));
}

function pingsForAdminMessage(serverName, kind) {
  if (isOneBlockServer(serverName)) return "@n_biryukov03 @mrmaika @Sennnni_01";
  if (kind === "vacation") return "@n_biryukov03 @mrmaika @Oladshek @Sennnni_01";
  if (kind === "request") return "@mrmaika";
  if (kind === "purchase") return "";
  return "@mrmaika";
}

function adminActorLabel(from) {
  const id = from?.id;
  const username = from?.username ? String(from.username).trim() : "";
  // Пишем @username (кликабельно) если он есть, иначе @idXXXX
  if (username) return `<a href="tg://user?id=${Number(id)}">@${escHtml(username)}</a>`;
  return tgIdLink(id);
}

function clampTelegramHtml(s, limit = 3900) {
  const str = String(s || '');
  if (str.length <= limit) return str;
  return str.slice(0, limit) + "\n\n… <i>(текст обрезан)</i>";
}

function formatBalance(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0';
  // если целое — без .00
  if (Math.abs(n - Math.round(n)) < 1e-9) return String(Math.round(n));
  return n.toFixed(2);
}

// грубая приоритизация (можно уточнить позже)
const ROLE_WEIGHT = {
  admin: 1000,
  localadmin: 900,
  gmod: 800,
  stmod: 700,
  moderator: 600,
  helper: 500,
  staj: 200,
  tester: 150,
  player: 100,
  event: 50,
};

function pickTopRole(roleIds) {
  const ids = (roleIds || []).map(String);
  let best = null;
  let bestW = -1;
  for (const id of ids) {
    const ww = ROLE_WEIGHT[id] ?? 10;
    if (ww > bestW) {
      bestW = ww;
      best = id;
    }
  }
  return best;
}

function extractRoleSlugs(raw) {
  const out = [];
  const push = (v) => {
    if (!v) return;
    if (Array.isArray(v)) {
      for (const x of v) push(x);
      return;
    }
    if (typeof v === 'string' || typeof v === 'number') {
      const s = String(v).trim();
      if (s) out.push(s);
      return;
    }
    if (v && typeof v === 'object') {
      // учитываем и ключи, и значения (часто встречается формат {"moderator":"event"})
      for (const [k, val] of Object.entries(v)) {
        push(k);
        push(val);
        // иногда val может быть объектом/массивом уровнем глубже
        if (val && typeof val === 'object') {
          for (const [k2, v2] of Object.entries(val)) {
            push(k2);
            push(v2);
          }
        }
      }
    }
  };
  push(raw);
  return out;
}

function uniqSortedRoles(roleSlugs) {
  const uniq = Array.from(new Set((roleSlugs || []).map((x) => String(x).trim()).filter(Boolean)));
  uniq.sort((a, b) => {
    const wa = ROLE_WEIGHT[a] ?? 10;
    const wb = ROLE_WEIGHT[b] ?? 10;
    if (wa !== wb) return wb - wa;
    return a.localeCompare(b, 'ru');
  });
  return uniq;
}

function normRulesCatalog() {
  const rc = RULE_CATEGORIES;
  if (rc && typeof rc === "object" && !Array.isArray(rc)) {
    const out = [];
    for (const [name, pts] of Object.entries(rc)) {
      if (Array.isArray(pts)) {
        const dict = {};
        for (const p of pts) dict[String(p)] = "";
        out.push({ name: String(name), points: dict });
      } else if (pts && typeof pts === "object") {
        out.push({ name: String(name), points: pts });
      } else {
        out.push({ name: String(name), points: {} });
      }
    }
    return out;
  }
  return [{ name: "Правила", points: {} }];
}

function parseDate(s) {
  s = String(s || "").trim();

  // DD.MM.YYYY
  let m = s.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    const y = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
      return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }

  // YYYY-MM-DD
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
      return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }

  return null;
}

function dateDiffDays(isoFrom, isoTo) {
  const [y1, m1, d1] = isoFrom.split("-").map(Number);
  const [y2, m2, d2] = isoTo.split("-").map(Number);
  const a = Date.UTC(y1, m1 - 1, d1);
  const b = Date.UTC(y2, m2 - 1, d2);
  return Math.floor((b - a) / 86400000);
}

function formatDateShort(v) {
  const s = String(v || "");
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return s;
}


function todayIsoLocal() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// one-time schema tweaks (safe)
let _leavesSchemaReady = false;
async function ensureLeavesSchema() {
  if (_leavesSchemaReady) return;
  _leavesSchemaReady = true;

  // leaves.status: pending/approved/rejected
  try { await db.exec("ALTER TABLE leaves ADD COLUMN status VARCHAR(20) DEFAULT 'pending'"); } catch (_) {}

  // who approved
  try { await db.exec("ALTER TABLE leaves ADD COLUMN approved_by BIGINT DEFAULT NULL"); } catch (_) {}
  try { await db.exec("ALTER TABLE leaves ADD COLUMN approved_at DATETIME DEFAULT NULL"); } catch (_) {}
}

let _reportsSchemaReady = false;
async function ensureReportsSchema() {
  if (_reportsSchemaReady) return;
  _reportsSchemaReady = true;

  try { await db.exec("ALTER TABLE reports ADD COLUMN approved_by BIGINT DEFAULT NULL"); } catch (_) {}
  try { await db.exec("ALTER TABLE reports ADD COLUMN approved_at DATETIME DEFAULT NULL"); } catch (_) {}
}

// @username не всегда есть, поэтому делаем кликабельный user-link
function tgUserLink(userId) {
  return `<a href="tg://user?id=${Number(userId)}">пользователь</a> <code>${Number(userId)}</code>`;
}

async function safeDelete(bot, chatId, messageId) {
  try {
    await bot.deleteMessage(chatId, messageId);
  } catch (_) {}
}

// Из callback тоже всегда показываем через ui.show (редактируем якорь)
async function showFromCallback(bot, q, text, keyboard) {
  const chatId = q?.message?.chat?.id;
  if (!chatId) return;
  return ui.show(bot, chatId, text, keyboard);
}

// -------------------------
// notify admin chat
// -------------------------



async function notifyAdminsReport(bot, q, requestId, kind) {
  if (!cfg.ADMIN_CHAT_ID) return;

  const r = await siteDb.getRequestById(requestId);
  if (!r) return;

  const approveKb = { inline_keyboard: [[{ text: "✅ Одобрить", callback_data: `admin:approve:request:${r.id}` }]] };

  const author = escHtml(String(r.author || "—"));
  const title = escHtml(String(r.title || "—"));
  const serverName = await resolveServerNameById(r.server_id);

  const ping = pingsForAdminMessage(serverName, "request");

  const kbToSend = approveKb;

  try {
    if (kind === "ticket") {
      const num = escHtml(String(r.ticket_number || "—"));
      const text =
        `📝 Новый запрос #${r.id}
🏷️ Заголовок: ${title}
📂 Тип: Тикет
👤 Автор: ${author}
🎫 Номер тикета: ${num}
🗄️ Сервер: ${escHtml(serverName)}

${ping}`;

      await bot.sendMessage(cfg.ADMIN_CHAT_ID, text, adminOpts({ reply_markup: kbToSend }));
      return;
    }

    if (kind === "forum") {
      const link = String(r.forum_link || "").trim();
      const text =
        `📝 Новый запрос #${r.id}
🏷️ Заголовок: ${title}
📂 Тип: Форум
👤 Автор: ${author}
🔗 Ссылка на форум:
${escHtml(link)}
🗄️ Сервер: ${escHtml(serverName)}

${ping}`;

      await bot.sendMessage(cfg.ADMIN_CHAT_ID, text, adminOpts({ disable_web_page_preview: true, reply_markup: kbToSend }));
      return;
    }
  } catch (e) {
    log.error("notify request failed", String(e?.message || e));
  }
}


async function notifyAdminsLeave(bot, q, vacationId, kindH) {
  if (!cfg.ADMIN_CHAT_ID) return;

  const r = await siteDb.getVacationById(vacationId);
  if (!r) return;

  const approveKb = { inline_keyboard: [[{ text: "✅ Одобрить", callback_data: `admin:approve:vacation:${r.id}` }, { text: "❌ Отказать", callback_data: `admin:reject:vacation:${r.id}` }]] };

  const author = escHtml(String(r.author || "—"));
  const df = formatDateShort(r.start_date);
  const dt = formatDateShort(r.end_date);

  const serverName = await resolveServerNameById(r.server_id);

  const status = String(r.status || "");
  const statusRu = leaveStatusRu(status);

  const pings = pingsForAdminMessage(serverName, "vacation");

  const kbToSend = (status !== "approved") ? approveKb : undefined;

  const text =
    `НОВАЯ ЗАЯВКА НА ${String(kindH || "").toUpperCase()}

Автор: ${author}
Тип: ${escHtml(kindH)}
Период: ${escHtml(df)} - ${escHtml(dt)}
Дней: ${Number(r.days_count || 0)}
Причина: ${escHtml(String(r.reason || ""))}
Создано: ${escHtml(String(r.created_at || "").slice(0, 16).replace("T"," "))}
${escHtml(statusRu)}

Сервер: ${escHtml(serverName)}

${pings}`;

  try {
    await bot.sendMessage(cfg.ADMIN_CHAT_ID, text, adminOpts({ reply_markup: kbToSend }));
  } catch (e) {
    log.error("notify vacation failed", String(e?.message || e));
  }
}

// -------------------------
// KB open
// -------------------------

async function openKbBySlug(bot, q, userId, slug, backCb) {
  const row = await db.fetchOne("SELECT id FROM kb WHERE slug=?", [slug]);
  if (!row) return showFromCallback(bot, q, "Запись не найдена.", kb.infoMenuInline());
  return openKbById(bot, q, userId, Number(row.id), backCb);
}

async function openKbById(bot, q, userId, kid, backCb) {
  const row = await db.fetchOne("SELECT id,title,tags,body,slug FROM kb WHERE id=?", [kid]);
  if (!row) return;

  // запомним куда возвращаться
  await fsm.set(userId, "kb.back", { kb_back: backCb });

  const text = clampTelegramHtml(`📄 <b>${escHtml(row.title)}</b>\n\n${row.body}`);
  const canDelete = isAdmin(userId);

  const keyboard = kb.kbViewInline(Number(row.id), backCb, canDelete);
  return showFromCallback(bot, q, text, keyboard);
}

// -------------------------
// FSM input handler (ПРОВЕРКИ + удаление мусора)
// -------------------------

async function handleFsmInput(bot, msg, state, data) {
  const userId = msg.from.id;
  const chatId = msg.chat.id;

  // В FSM-обработчике тоже нужен access (иначе падаем на access?.canApprove и access?.u.*)
  // Это и выглядело как "зависает на вводе номера тикета" / "access is not defined".
  const access = await getAccess(msg.from);

  // -------------------------
  // REPORTS
  // -------------------------

  if (state === "spark.wait_url") {
    const sparkUrl = parseSparkUrlFromText(msg.text);
    const doc = msg.document || null;
    await safeDelete(bot, chatId, msg.message_id);
    if (!sparkUrl && !doc) {
      return ui.show(
        bot,
        chatId,
        "❗️Нужна ссылка на spark или файл <code>.sparkprofile</code>.",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "spark:cancel" }], [{ text: "🏠 Главная", callback_data: "nav:home" }]] }
      );
    }

    let raw;
    let sourceUrl = sparkUrl || "";
    try {
      if (sparkUrl) {
        raw = await fetchSparkRawData(sparkUrl);
      } else {
        const fname = String(doc?.file_name || "");
        if (!sparkMimeByFilename(fname)) {
          return ui.show(
            bot,
            chatId,
            "❗️Поддерживаются файлы: <code>.sparkprofile</code>, <code>.sparkhealth</code>, <code>.sparkheap</code>.",
            { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "spark:cancel" }], [{ text: "🏠 Главная", callback_data: "nav:home" }]] }
          );
        }
        raw = await fetchSparkFromTelegramFile(bot, doc.file_id, fname);
        sourceUrl = `tg-file:${doc.file_id}`;
      }
    } catch (e) {
      return ui.show(
        bot,
        chatId,
        `❌ Не удалось получить raw-данные spark.\n${escHtml(String(e?.message || e))}`,
        { inline_keyboard: [[{ text: "Попробовать ещё", callback_data: "menu:spark" }], [{ text: "🏠 Главная", callback_data: "nav:home" }]] }
      );
    }

    const an = analyzeSparkRaw(raw);
    const sparkCode = sparkUrl ? parseSparkCodeFromUrl(sparkUrl) : null;
    const checkId = await saveSparkCheck({
      createdBy: msg.from?.id,
      createdByUsername: msg.from?.username || null,
      sparkUrl: sourceUrl,
      sparkCode,
      serverLabel: an.serverLabel,
      tps: an.tps,
      mspt: an.mspt,
      verdict: an.verdict,
      summaryText: an.summaryText,
      details: { topWorlds: an.topWorlds || [], topCauses: an.topCauses || [], perWorld: an.perWorld || [] },
    });
    await logModAction(msg.from, "spark_check_create", "spark_check", checkId, { verdict: an.verdict, sparkCode });

    const mark = an.verdict === "critical" ? "🔴" : (an.verdict === "ok" ? "🟢" : "🟡");
    const head =
      `⚡ <b>Sparkcheck #${checkId}</b>\n\n` +
      `Статус: <b>${mark} ${escHtml(an.verdict)}</b>\n` +
      `TPS: <b>${an.tps !== null ? an.tps.toFixed(2) : "—"}</b> | MSPT: <b>${an.mspt !== null ? an.mspt.toFixed(2) : "—"}</b>\n` +
      `${an.incidentNote ? `<b>${escHtml(an.incidentNote)}</b>\n` : ""}`;
    const text = `${head}\n<b>Итог:</b>\n${escHtml(an.summaryText)}`;

    await fsm.clear(userId);
    try {
      if (an.verdict === "critical" && an.incidentType === "tech") {
        const sparkRef = sparkUrl ? `<a href="${escHtml(sparkUrl)}">Открыть Spark</a>` : "<i>Источник: файл .sparkprofile</i>";
        await sendAdminLog(
          bot,
          `⚠️ <b>CRITICAL Sparkcheck</b>\n#${checkId}\nАвтор: ${adminActorLabel(msg.from)}\nКласс: <b>Передача техам (проверить ст. составу)</b>\n${sparkRef}`
        );
      }
    } catch (_) {}

    const rows = [];
    if (sparkUrl) rows.push([{ text: "🔗 Открыть Spark", url: sparkUrl }]);
    rows.push([{ text: "⚡ Новый Sparkcheck", callback_data: "menu:spark" }]);
    rows.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);
    return ui.show(bot, chatId, text, { inline_keyboard: rows });
  }

  if (state === "report.wait_title") {
    const title = String(msg.text || "").trim();
    if (!title) {
      await safeDelete(bot, chatId, msg.message_id);
      return ui.show(
        bot,
        chatId,
        "❗️Нужно текстом.\nВведи <b>заголовок</b> одним сообщением:",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "reports:cancel" }]] }
      );
    }

    await safeDelete(bot, chatId, msg.message_id);

    const kind = String(data.report_kind || "").trim(); // ticket | forum
    const nextData = { ...data, report_title: title };

    if (kind === "ticket") {
      await fsm.set(userId, "report.wait_ticket_number", nextData);
      return ui.show(
        bot,
        chatId,
        "Введи <b>номер тикета</b> одним сообщением:",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "reports:cancel" }]] }
      );
    }

    if (kind === "forum") {
      await fsm.set(userId, "report.wait_topic_url", nextData);
      return ui.show(
        bot,
        chatId,
        "Пришли <b>ссылку на тему</b> одним сообщением:",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "reports:cancel" }]] }
      );
    }

    await fsm.clear(userId);
    return ui.show(bot, chatId, "Ошибка: неизвестный тип отчёта.", kb.reportsMenuInline(access?.canApprove));
  }

  if (state === "report.wait_ticket_number") {
    const ticketNumber = String(msg.text || "").trim();
    if (!ticketNumber) {
      await safeDelete(bot, chatId, msg.message_id);
      return ui.show(
        bot,
        chatId,
        "❗️Нужно текстом.\nВведи <b>номер тикета</b> одним сообщением:",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "reports:cancel" }]] }
      );
    }

    await safeDelete(bot, chatId, msg.message_id);

    // сохраняем в SITE DB таблицу requests
    const authorNick = access?.u?.username || msg.from?.username || msg.from?.first_name || "User";
    const serverIdsRaw = parseServerIds(access?.u?.server_ids);
    const server_id = serverIdsRaw.length ? Number(serverIdsRaw[0]) || 0 : 0;

    const req = {
      title: data.report_title || ticketNumber,
      author: authorNick,
      request_type: "ticket",
      text: "",
      status: "pending",
      ticket_number: ticketNumber,
      ticket_screenshot: null,
      forum_link: null,
      server_id,
    };
    const pre = await ensureProfilePrecheck(msg.from, access);
    if (!pre.ok) return ui.show(bot, chatId, pre.text, kb.reportsMenuInline(access?.canApprove));

    const dup = await siteDb.findRecentDuplicateRequest(authorNick, { ...req, windowHours: await duplicateWindowHours() });
    if (dup) {
      await fsm.clear(userId);
      return ui.show(
        bot,
        chatId,
        `⚠️ Похожая заявка уже отправлялась (#${Number(dup.id)} от ${escHtml(fmtShortDateTime(dup.created_at))}).`,
        kb.reportsMenuInline(access?.canApprove)
      );
    }

    const res = await siteDb.insertRequest(req);

    await notifyAdminsReport(bot, { from: msg.from }, res.id, "ticket");
    await logModAction(msg.from, "request_create", "request", res.id, { kind: "ticket", title: req.title, by: authorNick });

    await fsm.clear(userId);
    return ui.show(bot, chatId, "✅ Заявка отправлена.", kb.reportsMenuInline(access?.canApprove));
  }

  if (state === "report.wait_topic_url") {
    const url = String(msg.text || "").trim();
    if (!url) {
      await safeDelete(bot, chatId, msg.message_id);
      return ui.show(
        bot,
        chatId,
        "❗️Нужно текстом.\nПришли <b>ссылку на тему</b> одним сообщением:",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "reports:cancel" }]] }
      );
    }

    await safeDelete(bot, chatId, msg.message_id);

    const authorNick = access?.u?.username || msg.from?.username || msg.from?.first_name || "User";
    const serverIdsRaw = parseServerIds(access?.u?.server_ids);
    const server_id = serverIdsRaw.length ? Number(serverIdsRaw[0]) || 0 : 0;

    const req = {
      title: data.report_title || "Форум",
      author: authorNick,
      request_type: "forum",
      text: "",
      status: "pending",
      ticket_number: null,
      ticket_screenshot: null,
      forum_link: url,
      server_id,
    };
    const pre = await ensureProfilePrecheck(msg.from, access);
    if (!pre.ok) return ui.show(bot, chatId, pre.text, kb.reportsMenuInline(access?.canApprove));

    const dup = await siteDb.findRecentDuplicateRequest(authorNick, { ...req, windowHours: await duplicateWindowHours() });
    if (dup) {
      await fsm.clear(userId);
      return ui.show(
        bot,
        chatId,
        `⚠️ Похожая заявка уже отправлялась (#${Number(dup.id)} от ${escHtml(fmtShortDateTime(dup.created_at))}).`,
        kb.reportsMenuInline(access?.canApprove)
      );
    }

    const res = await siteDb.insertRequest(req);

    await notifyAdminsReport(bot, { from: msg.from }, res.id, "forum");
    await logModAction(msg.from, "request_create", "request", res.id, { kind: "forum", title: req.title, by: authorNick });

    await fsm.clear(userId);
    return ui.show(bot, chatId, "✅ Заявка отправлена.", kb.reportsMenuInline(access?.canApprove));
  }

  if (state === "report.wait_screenshot") {
    await fsm.clear(userId);
    return ui.show(bot, chatId, "Этот шаг больше не используется. Начни заново.", kb.reportsMenuInline(access?.canApprove));
  }

  if (state === "report.wait_admin_comment") {
    const comment = String(msg.text || "").trim();
    if (!comment) {
      await safeDelete(bot, chatId, msg.message_id);
      return ui.show(
        bot,
        chatId,
        "❗️Нужно текстом.\nВведи <b>комментарий админа</b> одним сообщением:",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "reports:cancel" }]] }
      );
    }

    await safeDelete(bot, chatId, msg.message_id);

    const nextData = { ...data, report_admin_comment: comment };
    await fsm.set(userId, "report.preview", nextData);

    const k = {
      inline_keyboard: [
        [{ text: "✅ Отправить", callback_data: "reports:send" }],
        [{ text: "❌ Отмена", callback_data: "reports:cancel" }],
      ],
    };

    const title = escHtml(String(nextData.report_title || ""));
    const ticket = escHtml(String(nextData.report_ticket_number || ""));

    // ✅ ВОТ ТУТ БЫЛА ОШИБКА: лишняя кавычка ломала весь файл
    const text =
      "📝 <b>Предпросмотр отчёта</b>\n\n" +
      "Тип: <b>Тикет</b>\n" +
      `Заголовок: <b>${title}</b>\n` +
      `Номер тикета: <b>${ticket}</b>\n` +
      "Скрин: ✅ прикреплён\n" +
      `Комментарий админа: <b>${escHtml(comment)}</b>\n\n` +
      "Если всё ок — жми <b>Отправить</b>.";

    return ui.show(bot, chatId, text, k);
  }

  // -------------------------
  // LEAVES
  // -------------------------

  if (state === "leave.wait_date_from") {
    const iso = parseDate(msg.text);
    const todayIso = todayIsoLocal();
    if (!iso) {
      await safeDelete(bot, chatId, msg.message_id);
      return ui.show(
        bot,
        chatId,
        "❗️Неверный формат даты.\nВведи <b>дату начала</b>:\n\nПример: <code>25.01.2026</code>",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "leave:cancel" }]] }
      );
    }

    if (iso < todayIso) {
      await safeDelete(bot, chatId, msg.message_id);
      return ui.show(
        bot,
        chatId,
        `❗️Дата начала не может быть раньше сегодняшней (${formatDateShort(todayIso)}).
Введи <b>дату начала</b> ещё раз:`,
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "leave:cancel" }]] }
      );
    }

    await safeDelete(bot, chatId, msg.message_id);

    await fsm.set(userId, "leave.wait_date_to", { ...data, leave_date_from: iso });
    return ui.show(
      bot,
      chatId,
      "Введи <b>дату конца</b>:\n\nПример: <code>27.01.2026</code>",
      { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "leave:cancel" }]] }
    );
  }

  if (state === "leave.wait_date_to") {
    const isoTo = parseDate(msg.text);
    const todayIso = todayIsoLocal();
    if (!isoTo) {
      await safeDelete(bot, chatId, msg.message_id);
      return ui.show(
        bot,
        chatId,
        "❗️Неверный формат даты.\nВведи <b>дату конца</b>:\n\nПример: <code>27.01.2026</code>",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "leave:cancel" }]] }
      );
    }

    if (isoTo < todayIso) {
      await safeDelete(bot, chatId, msg.message_id);
      return ui.show(
        bot,
        chatId,
        `❗️Дата конца не может быть раньше сегодняшней (${formatDateShort(todayIso)}).
Введи <b>дату конца</b> ещё раз:`,
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "leave:cancel" }]] }
      );
    }

    await safeDelete(bot, chatId, msg.message_id);

    const isoFrom = String(data.leave_date_from || "");
    if (!isoFrom) return;

    const diff = dateDiffDays(isoFrom, isoTo);
    if (!Number.isFinite(diff) || diff < 0) {
      return ui.show(
        bot,
        chatId,
        "❗️Дата конца должна быть >= даты начала.\nПопробуй ещё раз, введи <b>дату конца</b>:",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "leave:cancel" }]] }
      );
    }

    const days = diff + 1;

    // если выбрали отгул, но дней больше 3 — делаем отпуск
    let kind = String(data.leave_kind || "");
    if (kind === "dayoff" && days > 3) kind = "vacation";

    await fsm.set(userId, "leave.wait_reason", {
      ...data,
      leave_kind: kind,
      leave_date_to: isoTo,
      leave_days: days,
    });

    return ui.show(
      bot,
      chatId,
      "Введи <b>причину</b> одним сообщением:",
      { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "leave:cancel" }]] }
    );
  }

  if (state === "leave.wait_reason") {
    const reason = String(msg.text || "").trim();
    if (!reason) {
      await safeDelete(bot, chatId, msg.message_id);
      return ui.show(
        bot,
        chatId,
        "❗️Нужно текстом.\nВведи <b>причину</b> одним сообщением:",
        { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "leave:cancel" }]] }
      );
    }

    await safeDelete(bot, chatId, msg.message_id);

    const kindH = data.leave_kind === "dayoff" ? "Отгул" : "Отпуск";
    const df = formatDateShort(data.leave_date_from);
    const dt = formatDateShort(data.leave_date_to);
    const days = Number(data.leave_days || 0);

    await fsm.set(userId, "leave.preview", { ...data, leave_reason: reason });

    const k = {
      inline_keyboard: [
        [{ text: "✅ Отправить", callback_data: "leave:send" }],
        [{ text: "❌ Отмена", callback_data: "leave:cancel" }],
      ],
    };

    const text =
      "🗓 <b>Предпросмотр заявки</b>\n\n" +
      `Тип: <b>${escHtml(kindH)}</b>\n` +
      `Даты: <b>${escHtml(df)} → ${escHtml(dt)}</b>\n` +
      `Дней: <b>${days}</b>\n\n` +
      `<b>Причина:</b>\n${escHtml(reason)}\n\n` +
      "Если всё ок — жми <b>Отправить</b>.";

    return ui.show(bot, chatId, text, k);
  }
}

// -------------------------
// main
// -------------------------

async function main() {
  if (!cfg.BOT_TOKEN) throw new Error("BOT_TOKEN is empty");

  await db.init();
  siteDbReady = false;
  try {
    if (cfg.SITE_MYSQL_HOST && cfg.SITE_MYSQL_USER && cfg.SITE_MYSQL_DATABASE) {
      await siteDb.init();
      siteDbReady = true;
    } else {
      log.warn("SITE DB disabled: env vars are empty");
    }
  } catch (e) {
    log.warn("SITE DB init failed", String(e?.message || e));
    siteDbReady = false;
  }
  await syncKbFromCode();

  const bot = new TelegramBot(cfg.BOT_TOKEN, { polling: true });

  // Важно: если раньше у бота был выставлен webhook (например, на хостинге),
  // polling не будет получать апдейты. Сбрасываем webhook принудительно.
  try {
    await bot.deleteWebHook({ drop_pending_updates: true });
  } catch (e) {
    log.warn("deleteWebHook failed", String(e?.message || e));
  }

  // Логи ошибок Telegram/polling — чтобы не было "тишины"
  
  // --- diagnostics: confirm token matches the bot you are messaging ---
  try {
    log.info("Node", process.version);
  } catch (_) {}

  try {
    const me = await bot.getMe();
    log.info("Bot identity", `@${me.username} (id=${me.id})`);
  } catch (e) {
    log.error("getMe failed", String(e?.message || e));
  }

  try {
    const wh = bot.getWebHookInfo
      ? await bot.getWebHookInfo()
      : (bot.getWebhookInfo ? await bot.getWebhookInfo() : null);

    if (wh) {
      log.info("WebhookInfo", JSON.stringify({
        url: wh.url,
        has_custom_certificate: wh.has_custom_certificate,
        pending_update_count: wh.pending_update_count
      }));
    } else {
      log.info("WebhookInfo", "(not supported by this bot library)");
    }
  } catch (e) {
    log.error("getWebHookInfo failed", String(e?.message || e));
  }

  // log every incoming message (helps when you see "тишина")
  bot.on("message", (msg) => {
    try {
      const who = msg.from ? `${msg.from.id}/${msg.from.username || ""}` : "unknown";
      log.info("IN message", JSON.stringify({ chat_id: msg.chat?.id, from: who, text: msg.text || "", date: msg.date }));
    } catch (_) {}
  });

bot.on("polling_error", (e) => log.error("polling_error", String(e?.message || e)));
  bot.on("webhook_error", (e) => log.error("webhook_error", String(e?.message || e)));

  // SLA reminders loop (interval is configurable from bot settings).
  setInterval(() => {
    trySendSlaReminder(bot).catch((e) => log.warn("sla reminder failed", String(e?.message || e)));
  }, 60 * 1000);
  trySendSlaReminder(bot).catch((e) => log.warn("sla reminder failed", String(e?.message || e)));

  // убираем подсказки команд (/help и т.п.) — чистим во всех scope,
  // т.к. команды могли быть заданы в BotFather или ранее в коде.
  try {
    const scopes = [
      undefined, // default
      { type: 'all_private_chats' },
      { type: 'all_group_chats' },
      { type: 'all_chat_administrators' },
    ];
    for (const scope of scopes) {
      try {
        await bot.setMyCommands([], scope ? { scope } : undefined);
      } catch (_) {}
      // на новых версиях API может поддерживаться deleteMyCommands
      try {
        if (typeof bot.deleteMyCommands === 'function') {
          await bot.deleteMyCommands(scope ? { scope } : undefined);
        }
      } catch (_) {}
    }
  } catch (_) {}

  
// /start — всегда создаём НОВОЕ сообщение (а не редактируем якорь)
async function showNewStart(chatId, userId, access = null) {
  const text = "Выбери действие:";
  const keyboard = mainMenuWithSettings(userId, access);

  // Нормализуем reply_markup (kb может возвращать {inline_keyboard} или {reply_markup:{...}})
  const opts = { parse_mode: "HTML", disable_web_page_preview: true };
  if (keyboard) {
    if (keyboard.reply_markup) {
      Object.assign(opts, keyboard);
    } else if (keyboard.inline_keyboard) {
      opts.reply_markup = { inline_keyboard: keyboard.inline_keyboard };
    } else {
      opts.reply_markup = keyboard;
    }
  }

  // Отправляем новое сообщение и делаем его новым "якорем" для ui.show
  const sent = await bot.sendMessage(chatId, text, opts);

  try {
    await db.exec(
      "INSERT INTO chat_ui(chat_id, menu_message_id) VALUES(?, ?) ON DUPLICATE KEY UPDATE menu_message_id=VALUES(menu_message_id)",
      [chatId, sent.message_id]
    );
  } catch (e) {
    log.warn("chat_ui upsert failed: " + String(e?.message || e));
  }

  return sent;
}

bot.onText(/^\/start\b/i, async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;

  const access = await getAccess(msg.from);

  try {
    await db.exec("INSERT IGNORE INTO users_started(user_id) VALUES(?)", [userId]);
  } catch (_) {}

  try {
    await fsm.clear(userId);
  } catch (_) {}

  try {
  // ✅ сначала показываем меню в личке
    const sent = await showNewStart(chatId, userId, access);

  // ✅ потом уведомляем группу (если надо)
    try {
      await notifyStartToGroup(msg);
    } catch (e) {
      log.warn("notifyStartToGroup failed: " + String(e?.message || e));
    }

    return sent;
  } catch (e) {
    log.error("START handler failed: " + String(e?.message || e));
    try { await bot.sendMessage(chatId, "Бот запущен. Если меню не открылось — напиши ещё раз /start."); } catch (_) {}
  }

});

// Админ: принудительно обновить кэш правил с сайта
bot.onText(/^\/rules_update\b/i, async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const access = await getAccess(msg.from);
  if (!access?.canApprove) return;

  try {
    const payload = await rulesRemote.updateCache();
    const when = payload.updated_at ? String(payload.updated_at) : '';
    await bot.sendMessage(
      chatId,
      `✅ <b>Правила обновлены.</b>\n\nИсточник: ${escHtml(payload.source || rulesRemote.RULES_URL)}\nВремя: <code>${escHtml(when)}</code>`,
      { parse_mode: 'HTML' }
    );
  } catch (e) {
    await bot.sendMessage(
      chatId,
      `❌ <b>Не удалось обновить правила.</b>\n${escHtml(String(e?.message || e))}`,
      { parse_mode: 'HTML' }
    );
  }
});

async function notifyStartToGroup(msg) {
  const chatId = parseInt(process.env.START_NOTIFY_CHAT_ID || "0", 10);
  const threadId = parseInt(process.env.START_NOTIFY_THREAD_ID || "0", 10);
  if (!chatId) return;

  const u = msg.from || {};
  const username = u.username ? `@${u.username}` : "(нет юзернейма)";
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ") || "User";

  const text =
    `🚀 <b>/start</b>
` +
    `Пользователь: <b>${escHtml(name)}</b> ${escHtml(username)}
` +
    `ID: <code>${u.id}</code>
` +
    `thread: <code>${Number.isFinite(threadId) ? threadId : 0}</code>`;

  const opts = { parse_mode: "HTML" };
  if (Number.isFinite(threadId) && threadId > 0) opts.message_thread_id = threadId;

  try {
    await bot.sendMessage(chatId, text, opts);
  } catch (e) {
    log.warn("notifyStartToGroup failed: " + String(e?.message || e));
  }
}


  // callbacks
  bot.on("callback_query", async (q) => {
    const data = String(q.data || "");
    const chatId = q?.message?.chat?.id;
    const userId = q?.from?.id;

    const access = await getAccess(q.from);

    if (data === 'noop') {
      try { await bot.answerCallbackQuery(q.id); } catch (_) {}
      return;
    }

      // Ограничение для role=player: разрешаем только профиль/покупки
      if (access?.isPlayer) {
        const allowed = (
          data === 'nav:home' ||
          data === 'menu:profile' ||
          data.startsWith('profile:') ||
          data.startsWith('shop:') ||
          data === 'start' ||
          data === 'menu:profile:servers'
        );
        if (!allowed) {
          try { await bot.answerCallbackQuery(q.id, { text: 'Доступно только: профиль и покупки', show_alert: true }); } catch (_) {}
          return;
        }
      }


    try {
      await bot.answerCallbackQuery(q.id);
    } catch (_) {}

    if (!chatId || !userId) return;


    try {

      // ADMIN: approve buttons for reports/leaves
            // ADMIN: approve buttons for requests/vacations (SITE DB)

      // ADMIN: reject buttons for vacations (SITE DB)
      if (data.startsWith("admin:reject:")) {
        if (!access?.canApprove) {
          try { await bot.answerCallbackQuery(q.id, { text: "Нет доступа", show_alert: true }); } catch (_) {}
          return;
        }

        const parts = data.split(":"); // admin, reject, type, id
        const type = parts[2];
        const id = Number(parts[3]);
        if (!Number.isFinite(id)) return;

        const actor = adminActorLabel(q.from);

        try {
          if (type === "vacation") {
            await siteDb.updateVacationStatus(id, "rejected", null, q.from?.username || null);
            await logModAction(q.from, "vacation_reject", "vacation", id, {});
            const r = await siteDb.getVacationById(id);
            const kindH = leaveKindRu(r?.type);
            const df = formatDateShort(r?.start_date);
            const dt = formatDateShort(r?.end_date);

            const serverName = await (async () => {
              const sid = Number(r?.server_id || 0);
              if (!Number.isFinite(sid) || !sid) return "—";
              const [srv] = await siteDb.getServersByIds([sid]);
              return friendlyServerName(srv?.name || `Сервер #${sid}`);
            })();

            const text =
              `НОВАЯ ЗАЯВКА НА ${kindH.toUpperCase()}

` +
              `Автор: ${escHtml(String(r?.author || "—"))}
` +
              `Тип: ${escHtml(kindH)}
` +
              `Период: ${escHtml(df)} - ${escHtml(dt)}
` +
              `Дней: ${Number(r?.days_count || 0)}
` +
              `Причина: ${escHtml(String(r?.reason || ""))}
` +
              `Создано: ${escHtml(String(r?.created_at || "").slice(0, 16).replace("T"," "))}
` +
              `Отказано

` +
              `Сервер: ${escHtml(serverName)}

❌ Отказано: ${actor}`;

            try {
              await bot.editMessageText(text, adminOpts({ chat_id: chatId, message_id: q.message.message_id, disable_web_page_preview: true, reply_markup: { inline_keyboard: [] } }));
            } catch (_) {
              try { await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: q.message.message_id }); } catch (_) {}
            }
            return;
          }
        } catch (e) {
          log.error("reject failed", String(e?.message || e));
          try { await bot.answerCallbackQuery(q.id, { text: "Ошибка при отказе", show_alert: true }); } catch (_) {}
        }

        return;
      }

      if (data.startsWith("admin:approve:")) {
        if (!access?.canApprove) {
          try { await bot.answerCallbackQuery(q.id, { text: "Нет доступа", show_alert: true }); } catch (_) {}
          return;
        }

        const parts = data.split(":"); // admin, approve, type, id
        const type = parts[2];
        const id = Number(parts[3]);
        if (!Number.isFinite(id)) return;

        const actor = adminActorLabel(q.from);

        try {
          if (type === "vacation") {
            await siteDb.updateVacationStatus(id, "approved", null, q.from?.username || null);
            await logModAction(q.from, "vacation_approve", "vacation", id, {});
            const r = await siteDb.getVacationById(id);
            const kindH = leaveKindRu(r?.type);
            const df = formatDateShort(r?.start_date);
            const dt = formatDateShort(r?.end_date);

            const serverName = await (async () => {
              const sid = Number(r?.server_id || 0);
              if (!Number.isFinite(sid) || !sid) return "—";
              const [srv] = await siteDb.getServersByIds([sid]);
              return friendlyServerName(srv?.name || `Сервер #${sid}`);
            })();

            const text =
              `НОВАЯ ЗАЯВКА НА ${kindH.toUpperCase()}

` +
              `Автор: ${escHtml(String(r?.author || "—"))}
` +
              `Тип: ${escHtml(kindH)}
` +
              `Период: ${escHtml(df)} - ${escHtml(dt)}
` +
              `Дней: ${Number(r?.days_count || 0)}
` +
              `Причина: ${escHtml(String(r?.reason || ""))}
` +
              `Создано: ${escHtml(String(r?.created_at || "").slice(0, 16).replace("T"," "))}
` +
              `Одобрено

` +
              `Сервер: ${escHtml(serverName)}

✅ Одобрено: ${actor}`;

            try {
              await bot.editMessageText(text, adminOpts({ chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }));
            } catch (_) {
              try { await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: q.message.message_id }); } catch (_) {}
            }
            return;
          }

          if (type === "request") {
            const processedBy = q.from?.username ? `@${q.from.username}` : `id:${userId}`;
            await siteDb.updateRequestStatus(id, "approved", processedBy);
            await logModAction(q.from, "request_approve", "request", id, {});
            const r = await siteDb.getRequestById(id);

            const kind = String(r?.request_type || "");
            const serverName = await (async () => {
              const sid = Number(r?.server_id || 0);
              if (!Number.isFinite(sid) || !sid) return "—";
              const [srv] = await siteDb.getServersByIds([sid]);
              return friendlyServerName(srv?.name || `Сервер #${sid}`);
            })();

            let text =
              `📝 Новый запрос #${r.id}
` +
              `🏷️ Заголовок: ${escHtml(String(r.title || "—"))}
` +
              `📂 Тип: ${kind === "ticket" ? "Тикет" : "Форум"}
` +
              `👤 Автор: ${escHtml(String(r.author || "—"))}
`;

            if (kind === "ticket") {
              text += `🎫 Номер тикета: ${escHtml(String(r.ticket_number || "—"))}
`;
            } else {
              text += `🔗 Ссылка на форум:
${escHtml(String(r.forum_link || "—"))}
`;
            }
            text += `🗄️ Сервер: ${escHtml(serverName)}

✅ Одобрено: ${actor}`;

            try {
              await bot.editMessageText(text, adminOpts({ chat_id: chatId, message_id: q.message.message_id, disable_web_page_preview: true, reply_markup: { inline_keyboard: [] } }));
            } catch (_) {
              try { await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: q.message.message_id }); } catch (_) {}
            }
            return;
          }
        } catch (e) {
          log.error("approve failed", String(e?.message || e));
          try { await bot.answerCallbackQuery(q.id, { text: "Ошибка при одобрении", show_alert: true }); } catch (_) {}
        }

        return;
      }

      // ADMIN: issued/handled marker (OneBlock)
      if (data.startsWith("admin:issued:")) {
        if (!access?.canApprove) {
          try { await bot.answerCallbackQuery(q.id, { text: "Нет доступа", show_alert: true }); } catch (_) {}
          return;
        }

        const parts = data.split(":"); // admin, issued, type, id
        const type = parts[2];
        if (type !== "purchase") {
          try { await bot.answerCallbackQuery(q.id, { text: "Доступно только для покупок", show_alert: true }); } catch (_) {}
          return;
        }
        const id = Number(parts[3]);
        if (!Number.isFinite(id)) return;

        const actor = adminActorLabel(q.from);
        const baseText = String(q?.message?.text || q?.message?.caption || "");
        const suffix = `\n\n📦 Выдано: ${actor}`;
        const text = baseText.includes("📦 Выдано:") ? baseText : (baseText + suffix);

        try {
          await bot.editMessageText(text, adminOpts({ chat_id: chatId, message_id: q.message.message_id, disable_web_page_preview: true, reply_markup: { inline_keyboard: [] } }));
        } catch (_) {
          try { await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: q.message.message_id }); } catch (_) {}
        }
        await logModAction(q.from, "purchase_issued", "purchase", id, {});
        return;
      }



      // HOME
      if (data === "nav:home") {
        await fsm.clear(userId);
        return showFromCallback(bot, q, "Выбери действие:", mainMenuWithSettings(userId, access));
      }

      if (data === "menu:adminpanel") {
        await fsm.clear(userId);
        if (!access?.canApprove) {
          return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
        }
        return showFromCallback(bot, q, "🛡 <b>Админка</b>\n\nВыбери режим:", adminPanelInline());
      }

      if (data === "adminpanel:global") {
        await fsm.clear(userId);
        if (!access?.canApprove) {
          return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
        }
        const text =
          "🌐 <b>Админка на все</b>\n\n" +
          "Этот раздел для общей модерации по всем серверам.";
        const k = {
          inline_keyboard: [
            [{ text: "📝 Все отчёты", callback_data: "reports:admin" }],
            [{ text: "🧩 Все задачи", callback_data: "tasks:all:0" }],
            [{ text: "🗓 Все отгулы", callback_data: "leaves:all:0" }],
            [{ text: "⬅️ Назад", callback_data: "menu:adminpanel" }],
            [{ text: "🏠 Главная", callback_data: "nav:home" }],
          ],
        };
        return showFromCallback(bot, q, text, k);
      }

      if (data === "adminpanel:servers") {
        await fsm.clear(userId);
        if (!access?.canApprove) {
          return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
        }
        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(bot, q, "🗂 <b>Админка по серверам</b>\n\nНет доступа к БД сайта.", adminPanelInline());
        }
        const ids = parseServerIds(access?.u?.server_ids);
        if (!ids.length) {
          return showFromCallback(bot, q, "🗂 <b>Админка по серверам</b>\n\nУ тебя не привязаны серверы в профиле.", adminPanelInline());
        }
        const servers = await siteDb.getServersByIds(ids);
        return showFromCallback(bot, q, "🗂 <b>Админка по серверам</b>\n\nВыбери сервер:", adminPanelServerPickInline(servers));
      }

      if (data.startsWith("adminpanel:server:")) {
        await fsm.clear(userId);
        if (!access?.canApprove) {
          return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
        }
        const sid = Number(data.split(":")[2]);
        if (!Number.isFinite(sid) || sid <= 0) return;
        const serverName = await resolveServerNameById(sid);
        const text =
          `🗂 <b>Админка сервера</b>\n\n` +
          `Сервер: <b>${escHtml(serverName)}</b>\n\n` +
          `Используй быстрые переходы ниже.`;
        return showFromCallback(bot, q, text, adminPanelServerInline(sid));
      }

      if (data === "menu:settings" || data === "settings:help" || data.startsWith("settings:toggle:") || data.startsWith("settings:set:")) {
        await fsm.clear(userId);
        return showFromCallback(bot, q, "⚙️ Раздел настроек бота отключен.", kb.backHomeInline());
      }

      // PROFILE (из БД сайта по telegram)
      if (data === "menu:profile") {
        await fsm.clear(userId);

        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(
            bot,
            q,
            "👤 <b>Профиль</b>\n\nПрофиль сейчас недоступен: нет подключения к БД сайта.",
            kb.backHomeInline()
          );
        }

        const uname = q.from?.username; // без @
        if (!uname) {
          const text =
            "👤 <b>Профиль</b>\n\n" +
            "У тебя не задан username в Telegram.\n" +
            "Зайди: Telegram → Настройки → Имя пользователя.\n" +
            "Потом снова открой Профиль.";
          return showFromCallback(bot, q, text, kb.backHomeInline());
        }

        let u = null;
        try {
          u = await siteDb.getUserByTgUsername(uname);
        } catch (e) {
          log.error("site profile error", String(e?.stack || e));
          return showFromCallback(bot, q, "Ошибка чтения профиля с сайта.", kb.backHomeInline());
        }

        if (!u) {
          const text =
            "👤 <b>Профиль</b>\n\n" +
            `Не нашёл тебя на сайте по <b>@${escHtml(uname)}</b>\n` +
            "Проверь, что в профиле сайта в поле <b>telegram</b> стоит точно так же (с @).";
          return showFromCallback(bot, q, text, kb.backHomeInline());
        }

        const realName = u.real_name || u.display_name || u.username;
        const serverIds = parseServerIds(u.server_ids);

        const servers = await siteDb.getServersByIds(serverIds);
        const serversForKb = serverIds.map((id) => {
          const found = servers.find((s) => Number(s.id) === Number(id));
          const n = found?.name ? friendlyServerName(found.name) : `Сервер #${id}`;
          return { id, name: n };
        });

        if (!serverIds.length) {
          const text =
            "👤 <b>Профиль</b>\n\n" +
            `Имя: <b>${escHtml(realName)}</b>\n` +
            `Ник: <b>${escHtml(u.username)}</b>\n\n` +
            "В профиле сайта не указаны серверы.";
          return showFromCallback(bot, q, text, kb.backHomeInline());
        }

        const text =
          "👤 <b>Профиль</b>\n\n" +
          `Имя: <b>${escHtml(realName)}</b>\n` +
          `Ник: <b>${escHtml(u.username)}</b>\n\n` +
          "Выбери сервер:";

        return showFromCallback(bot, q, text, kb.profileServersInline(serversForKb));
      }

      // PROFILE — просмотр конкретного сервера
      if (data.startsWith("profile:server:")) {
        await fsm.clear(userId);

        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(
            bot,
            q,
            "👤 <b>Профиль</b>\n\nПрофиль сейчас недоступен: нет подключения к БД сайта.",
            kb.backHomeInline()
          );
        }

        const sid = Number(data.split(":").pop());
        if (!Number.isFinite(sid)) return;

        const uname = q.from?.username;
        if (!uname) return showFromCallback(bot, q, "У тебя не задан Telegram username.", kb.backHomeInline());

        const u = await siteDb.getUserByTgUsername(uname);
        if (!u) {
          return showFromCallback(
            bot,
            q,
            `Не нашёл тебя на сайте по <b>@${escHtml(uname)}</b>.`,
            kb.backHomeInline()
          );
        }

        const serverIds = parseServerIds(u.server_ids);

        if (!serverIds.includes(sid)) {
          return showFromCallback(bot, q, "Этот сервер не привязан к твоему профилю.", kb.backHomeInline());
        }

        const [srv] = await siteDb.getServersByIds([sid]);
        const serverName = friendlyServerName(srv?.name || `Сервер #${sid}`);

        const balances = await siteDb.getUserBalances(u.username);
        const bal = Number(balances?.[sid] ?? 0);

        const roleMap = await siteDb.getRoleLabelMap();
        const sr = safeJsonParse(u.server_roles, {});
        const rawRoles = sr?.[String(sid)] ?? sr?.[sid] ?? null;

        // server_roles часто хранится как:
        //  - ["moderator","event"]
        //  - "moderator"
        //  - {"moderator":"event"}
        // поэтому вытаскиваем и ключи, и значения.
        let roleSlugs = extractRoleSlugs(rawRoles);
        if (!roleSlugs.length && u.role) roleSlugs = [String(u.role)];

        const roleIds = uniqSortedRoles(roleSlugs);
        const roleLabels = roleIds.map((r) => roleMap[r] || r);
        const roleLabel = roleLabels.length ? roleLabels.join(', ') : '—';

        const realName = u.real_name || u.display_name || u.username;

        const text =
          "👤 <b>Профиль</b>\n\n" +
          `Имя: <b>${escHtml(realName)}</b>\n` +
          `Ник: <b>${escHtml(u.username)}</b>\n` +
          `Роль: <b>${escHtml(roleLabel)}</b>\n` +
          `Сервер: <b>${escHtml(serverName)}</b>\n` +
          `Решенные тикеты: <b>${Number(u.ticket_count || 0)}</b>\n` +
          `Решенные темы: <b>${Number(u.forum_count || 0)}</b>\n` +
          `Баланс: <b>${escHtml(formatBalance(bal))}</b>`;

        return showFromCallback(bot, q, text, kb.profileViewInline(sid));
      }

            // PROFILE — история покупок (transactions)
      if (data.startsWith("profile:purchases:")) {
        await fsm.clear(userId);

        const parts = data.split(":"); // profile, purchases, <sid>, [page]
        const sid = Number(parts[2]);
        const page = 0;

        if (!Number.isFinite(sid)) return;

        const uname = q.from?.username;
        if (!uname) {
          return showFromCallback(bot, q, "🧾 <b>История покупок</b>\n\nНе могу определить твой Telegram username.", kb.backHomeInline());
        }

        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(bot, q, "🧾 <b>История покупок</b>\n\nНет подключения к БД сайта.", kb.profileViewInline(sid));
        }

        const u = await siteDb.getUserByTgUsername(uname);
        if (!u) {
          return showFromCallback(bot, q, "🧾 <b>История покупок</b>\n\nНе нашёл тебя в БД сайта.", kb.profileViewInline(sid));
        }

        const serverMap = await siteDb.getServersByIds([sid]);
        const serverName = serverMap?.[0]?.name ? String(serverMap[0].name).replace(/^McSkill\s*-\s*/i, "") : String(sid);

        const PAGE_SIZE = 3;
        const total = await siteDb.countTransactions(u.username, sid);
        const rows = await siteDb.getTransactions(u.username, sid, PAGE_SIZE, 0);

        let text = `🧾 <b>История покупок</b> — <b>${escHtml(serverName)}</b>\n`;
        if (!rows.length) {
          text += "\nПока пусто.";
        } else {
          text += `\nВсего записей: <b>${total}</b>\n\n`;
          for (const r of rows) {
            const dt = String(r.date || "").slice(0, 19).replace("T", " ");
            const amount = Number(r.amount || 0);
            const sign = amount > 0 ? "+" : "";
            const desc = String(r.description || "").trim();
            text += `• <b>${escHtml(dt)}</b>  <b>${sign}${escHtml(amount)}</b> ${escHtml(pluralBall(amount))}
`;
            if (desc) text += `  ${escHtml(desc)}\n`;
          }
        }

        return showFromCallback(bot, q, text, kb.profilePurchasesInline(sid, 0, false, false));
      }
      
      if (data === 'shop:disabled') {
        // Покупка эмов/навыков пока отключена в боте
        try {
          await bot.answerCallbackQuery(q.id, { text: '🚫 Пока отключено, покупайте на сайте.', show_alert: true });
        } catch (_) {}
        return;
      }

      // SHOP — фильтры (отдельный экран, чтобы не перегружать список)
      if (data.startsWith('shop:filters:')) {
        await fsm.clear(userId);

        const parts = data.split(':'); // shop, filters, <sid>, <returnPage>, <type>, <affordable>
        const sid = Number(parts[2]);
        const returnPage = Math.max(0, Number(parts[3] || 0) || 0);
        const filterType = String(parts[4] || 'all').trim() || 'all';
        const affordable = String(parts[5] || '0').trim() === '1';
        if (!Number.isFinite(sid)) return;

        const text = `⚙️ <b>Фильтры магазина</b>

Выбери категорию и/или включи фильтр «по балансу».
После выбора вернёшься к списку товаров.`;

        return showFromCallback(bot, q, text, kb.shopFiltersInline(sid, returnPage, filterType, affordable));
      }


      // SHOP — кейсы: изменить количество
      if (data.startsWith('shop:caseqty:')) {
        const parts = data.split(':'); // shop, caseqty, <sid>, <itemId>, <op>, <val?>
        const sid = Number(parts[2]);
        const itemId = String(parts[3] || '').trim();
        const op = String(parts[4] || '').trim();
        const val = parts[5];
        if (!Number.isFinite(sid) || !itemId) return;

        const key = `${userId}:${sid}:${itemId}`;
        let qty = Number(caseQtyByKey.get(key) || 1) || 1;

        if (op === 'inc') qty += 1;
        else if (op === 'dec') qty -= 1;
        else if (op === 'set') qty = Number(val || 1) || 1;

        qty = Math.max(1, Math.min(100, qty));
        caseQtyByKey.set(key, qty);

        // Перерисовываем карточку товара
        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nНет подключения к БД сайта.', kb.profileViewInline(sid));
        }

        const item = await siteDb.getShopItemById(itemId);
        if (!item) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nТовар не найден.', kb.shopListInline(sid, 0, false, false, []));
        }

        const price = Number(item.price || 0);
        const type = String(item.type || '');
        const mcId = item.minecraft_id ? String(item.minecraft_id) : '';

        let text = `🛒 <b>${escHtml(item.name)}</b>\n\n`;
        text += `Цена: <b>${escHtml(formatBalance(price))}</b> ${pluralBall(price)}\n`;
        if (type) text += `Тип: <b>${escHtml(shopTypeRu(type))}</b>\n`;
        if (mcId) text += `Minecraft ID: <code>${escHtml(mcId)}</code>\n`;

        if (type === 'cases') {
          const d = calcDiscountedTotal(price, qty);
          text += `\nКоличество: <b>${qty}</b>\n`;
          if (d.pct > 0) {
            text += `Скидка: <b>${d.pct}%</b>\n`;
            text += `Без скидки: <b>${escHtml(formatBalance(d.raw))}</b> ${pluralBall(d.raw)}\n`;
          }
          text += `Итого: <b>${escHtml(formatBalance(d.total))}</b> ${pluralBall(d.total)}\n`;
        }

        return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, type, [], qty));
      }

      // SHOP — кейсы: купить xN
      if (data.startsWith('shop:buyqty:')) {
        await fsm.clear(userId);
        const parts = data.split(':'); // shop, buyqty, <sid>, <itemId>, <qty>
        const sid = Number(parts[2]);
        const itemId = String(parts[3] || '').trim();
        const qty = Math.max(1, Math.min(100, Number(parts[4] || 1) || 1));
        if (!Number.isFinite(sid) || !itemId) return;

        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nНет подключения к БД сайта.', kb.profileViewInline(sid));
        }

        const uname = q.from?.username;
        if (!uname) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nУ тебя не задан Telegram username.', kb.profileViewInline(sid));
        }

        const item = await siteDb.getShopItemById(itemId);
        if (!item) return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nТовар не найден.', kb.shopListInline(sid, 0, false, false, []));

        const itemType = String(item.type || '').trim();
        if (itemType !== 'cases') {
          // на всякий случай — не даём купить "пакетом" не-кейс
          try { await bot.answerCallbackQuery(q.id, { text: 'Этот товар нельзя купить пачкой.', show_alert: true }); } catch (_) {}
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nЭтот товар нельзя купить пачкой.', kb.shopItemInline(sid, itemId, itemType, [], 1));
        }

        const unitPrice = Number(item.price || 0);
        const d = calcDiscountedTotal(unitPrice, qty);
        const totalPrice = d.total;

        try {
          const res = await siteDb.purchaseShopItemByTgUsername(uname, sid, itemId, {
            customPrice: totalPrice,
            meta: `x${qty}${d.pct > 0 ? ` (-${d.pct}%)` : ''}`,
          });

          if (!res?.ok) {
            const reason = String(res?.reason || 'unknown');
            if (reason === 'not_enough_balance') {
              const b = Number(res?.balance || 0);
              const p = Number(res?.price || totalPrice);
              const text = `❌ <b>Недостаточно баллов</b>\n\nБаланс: <b>${escHtml(formatBalance(b))}</b> ${pluralBall(b)}\nНужно: <b>${escHtml(formatBalance(p))}</b> ${pluralBall(p)}`;
              return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, itemType, [], qty));
            }
            const text = `❌ <b>Не удалось купить</b>\n\nПричина: <code>${escHtml(reason)}</code>`;
            return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, itemType, [], qty));
          }

          const u2 = res.user || null;
          const balances2 = u2?.username ? await siteDb.getUserBalances(u2.username) : {};
          const newBal = Number(balances2?.[sid] ?? 0);
          const serverName = await resolveServerNameById(sid);

          const ping = pingsForAdminMessage(serverName, "purchase");
          const txId = Number(res.tx_id || 0) || 0;

          // Уведомление в админ-чат
          try {
            await bot.sendMessage(
              cfg.ADMIN_CHAT_ID,
              `${ping} 🛒 <b>Покупка</b>\n\n` +
                `Кто: ${tgIdLink(userId)} (@${escHtml(uname)})\n` +
                `Сервер: <b>${escHtml(serverName)}</b>\n` +
                `Товар: <b>${escHtml(item.name)}</b>\n` +
                `Кол-во: <b>${qty}</b>\n` +
                `Сумма: <b>${escHtml(formatBalance(totalPrice))}</b> ${pluralBall(totalPrice)}${d.pct > 0 ? ` (скидка ${d.pct}%)` : ''}\n` +
                `Транзакция: <code>${txId || '—'}</code>`,
              adminOpts()
            );
          } catch (_) {}

          const text =
            `✅ <b>Куплено</b>\n\n` +
            `Товар: <b>${escHtml(item.name)}</b>\n` +
            `Кол-во: <b>${qty}</b>\n` +
            `Списано: <b>${escHtml(formatBalance(totalPrice))}</b> ${pluralBall(totalPrice)}${d.pct > 0 ? ` (скидка ${d.pct}%)` : ''}\n` +
            `Баланс: <b>${escHtml(formatBalance(newBal))}</b> ${pluralBall(newBal)}\n\n` +
            `Выбери другой товар.`;

          // сбрасываем qty до 1
          caseQtyByKey.set(`${userId}:${sid}:${itemId}`, 1);

          return showFromCallback(bot, q, text, { inline_keyboard: [[{ text: '🛒 В магазин', callback_data: `shop:list:${sid}:0:all:0` }],[{ text: '🏠 Главная', callback_data: 'nav:home' }]] });
        } catch (e) {
          log.error('shop buyqty error', e?.message || e);
          return showFromCallback(bot, q, '❌ Ошибка при покупке. Попробуй позже.', kb.shopItemInline(sid, itemId, itemType, [], qty));
        }
      }

      // SHOP — совершенный обменник: изменить количество
      if (data.startsWith('shop:exqty:')) {
        const parts = data.split(':'); // shop, exqty, <sid>, <itemId>, <op>, <val?>
        const sid = Number(parts[2]);
        const itemId = String(parts[3] || '').trim();
        const op = String(parts[4] || '').trim();
        const val = parts[5];
        if (!Number.isFinite(sid) || !itemId) return;

        const key = `${userId}:${sid}:${itemId}`;
        let qty = Number(exchQtyByKey.get(key) || 1) || 1;

        if (op === 'inc') qty += 1;
        else if (op === 'dec') qty -= 1;
        else if (op === 'set') qty = Number(val || 1) || 1;

        qty = Math.max(1, Math.min(100, qty));
        exchQtyByKey.set(key, qty);

        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nНет подключения к БД сайта.', kb.profileViewInline(sid));
        }

        const item = await siteDb.getShopItemById(itemId);
        if (!item) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nТовар не найден.', kb.shopListInline(sid, 0, false, false, []));
        }

        const type = String(item.type || '').trim();
        const name = String(item.name || '').trim();
        if (!(type === 'item' && name === 'Совершенный Обменник')) {
          try { await bot.answerCallbackQuery(q.id, { text: 'Этот товар нельзя купить пачкой.', show_alert: true }); } catch (_) {}
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nЭтот товар нельзя купить пачкой.', kb.shopItemInline(sid, itemId, type, [], 1));
        }

        const price = Number(item.price || 0);
        const mcId = item.minecraft_id ? String(item.minecraft_id) : '';

        let text = `🛒 <b>${escHtml(item.name)}</b>\n\n`;
        text += `Цена: <b>${escHtml(formatBalance(price))}</b> ${pluralBall(price)}\n`;
        text += `Тип: <b>${escHtml(shopTypeRu(type))}</b>\n`;
        if (mcId) text += `Minecraft ID: <code>${escHtml(mcId)}</code>\n`;

        const totalPrice = price * qty;
        text += `\nКоличество: <b>${qty}</b>\n`;
        text += `Итого: <b>${escHtml(formatBalance(totalPrice))}</b> ${pluralBall(totalPrice)}\n`;

        return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, 'item_exchange', [], qty));
      }

      // SHOP — совершенный обменник: купить xN
      if (data.startsWith('shop:buyexqty:')) {
        await fsm.clear(userId);
        const parts = data.split(':'); // shop, buyexqty, <sid>, <itemId>, <qty>
        const sid = Number(parts[2]);
        const itemId = String(parts[3] || '').trim();
        const qty = Math.max(1, Math.min(100, Number(parts[4] || 1) || 1));
        if (!Number.isFinite(sid) || !itemId) return;

        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nНет подключения к БД сайта.', kb.profileViewInline(sid));
        }

        const uname = q.from?.username;
        if (!uname) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nУ тебя не задан Telegram username.', kb.profileViewInline(sid));
        }

        const item = await siteDb.getShopItemById(itemId);
        if (!item) return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nТовар не найден.', kb.shopListInline(sid, 0, false, false, []));

        const type = String(item.type || '').trim();
        const name = String(item.name || '').trim();
        if (!(type === 'item' && name === 'Совершенный Обменник')) {
          try { await bot.answerCallbackQuery(q.id, { text: 'Этот товар нельзя купить пачкой.', show_alert: true }); } catch (_) {}
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nЭтот товар нельзя купить пачкой.', kb.shopItemInline(sid, itemId, type, [], 1));
        }

        const unitPrice = Number(item.price || 0);
        const totalPrice = unitPrice * qty;

        try {
          const res = await siteDb.purchaseShopItemByTgUsername(uname, sid, itemId, {
            customPrice: totalPrice,
            meta: `x${qty}`,
          });

          if (!res?.ok) {
            const reason = String(res?.reason || 'unknown');
            if (reason === 'not_enough_balance') {
              const b = Number(res?.balance || 0);
              const p = Number(res?.price || totalPrice);
              const text = `❌ <b>Недостаточно баллов</b>\n\nБаланс: <b>${escHtml(formatBalance(b))}</b> ${pluralBall(b)}\nНужно: <b>${escHtml(formatBalance(p))}</b> ${pluralBall(p)}`;
              return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, 'item_exchange', [], qty));
            }
            const text = `❌ <b>Не удалось купить</b>\n\nПричина: <code>${escHtml(reason)}</code>`;
            return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, 'item_exchange', [], qty));
          }

          const u2 = res.user || null;
          const balances2 = u2?.username ? await siteDb.getUserBalances(u2.username) : {};
          const newBal = Number(balances2?.[sid] ?? 0);
          const serverName = await resolveServerNameById(sid);

          const ping = pingsForAdminMessage(serverName, "purchase");
          const txId = Number(res.tx_id || 0) || 0;

          try {
            await bot.sendMessage(
              cfg.ADMIN_CHAT_ID,
              `${ping} 🛒 <b>Покупка</b>\n\n` +
                `Кто: ${tgIdLink(userId)} (@${escHtml(uname)})\n` +
                `Сервер: <b>${escHtml(serverName)}</b>\n` +
                `Товар: <b>${escHtml(item.name)}</b>\n` +
                `Кол-во: <b>${qty}</b>\n` +
                `Сумма: <b>${escHtml(formatBalance(totalPrice))}</b> ${pluralBall(totalPrice)}\n` +
                `Транзакция: <code>${txId || '—'}</code>`,
              adminOpts()
            );
          } catch (_) {}

          const text =
            `✅ <b>Куплено</b>\n\n` +
            `Товар: <b>${escHtml(item.name)}</b>\n` +
            `Кол-во: <b>${qty}</b>\n` +
            `Списано: <b>${escHtml(formatBalance(totalPrice))}</b> ${pluralBall(totalPrice)}\n` +
            `Баланс: <b>${escHtml(formatBalance(newBal))}</b> ${pluralBall(newBal)}\n\n` +
            `Выбери другой товар.`;

          exchQtyByKey.set(`${userId}:${sid}:${itemId}`, 1);

          return showFromCallback(bot, q, text, { inline_keyboard: [[{ text: '🛒 В магазин', callback_data: `shop:list:${sid}:0:all:0` }],[{ text: '🏠 Главная', callback_data: 'nav:home' }]] });
        } catch (e) {
          log.error('shop buyexqty error', e?.message || e);
          return showFromCallback(bot, q, '❌ Ошибка при покупке. Попробуй позже.', kb.shopItemInline(sid, itemId, 'item_exchange', [], qty));
        }
      }

// SHOP — список товаров (по serverId, пагинация, фильтры)
      if (data.startsWith('shop:list:')) {
        await fsm.clear(userId);

        const parts = data.split(':'); // shop, list, <sid>, <page>, <type?>, <affordable?>
        const sid = Number(parts[2]);
        const page = Math.max(0, Number(parts[3] || 0) || 0);
        const filterType = String(parts[4] || 'all').trim() || 'all';
        const affordable = String(parts[5] || '0').trim() === '1';
        if (!Number.isFinite(sid)) return;

        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nНет подключения к БД сайта.', kb.profileViewInline(sid));
        }

        const uname = q.from?.username;
        if (!uname) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nУ тебя не задан Telegram username.', kb.profileViewInline(sid));
        }

        const u = await siteDb.getUserByTgUsername(uname);
        if (!u) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nНе нашёл тебя в БД сайта.', kb.profileViewInline(sid));
        }

        const PAGE_SIZE = 5;
        const balances = await siteDb.getUserBalances(u.username);
        const bal = Number(balances?.[sid] ?? 0);
        const maxPrice = affordable ? bal : null;

        const total = await siteDb.countShopItems(filterType, maxPrice);
        const rows = await siteDb.getShopItems(PAGE_SIZE, page * PAGE_SIZE, filterType, maxPrice);

        let text = `🛒 <b>Магазин</b>

Баланс: <b>${escHtml(formatBalance(bal))}</b> ${pluralBall(bal)}
`;
        text += `Фильтр: <b>${escHtml(filterType === 'all' ? 'Все' : shopTypeRu(filterType))}</b>` + (affordable ? ` • <b>по балансу</b>` : '') + `
`;

        if (!rows.length) {
          text += `
Товаров нет.`;
        } else {
          text += `
Страница: <b>${page + 1}</b>

Выбери товар:`;
        }

        const hasPrev = page > 0;
        const hasNext = (page + 1) * PAGE_SIZE < total;

        const itemsForKb = (rows || []).map((r) => {
          const t = String(r.type || '').trim();
          let p = Number(r.price || 0);
          if (t === 'roles') {
            const pp = parsePrivilegePrices(r.privilege_prices);
            p = minPositive(pp.month, pp.year, pp.forever) || p;
          }
          return { id: r.id, name: `(${p}) ${r.name}` };
        });

        return showFromCallback(bot, q, text, kb.shopListInline(sid, page, hasPrev, hasNext, itemsForKb, filterType, affordable));
      }


      // SHOP — карточка товара
      if (data.startsWith('shop:item:')) {
        await fsm.clear(userId);

        const parts = data.split(':'); // shop, item, <sid>, <itemId>
        const sid = Number(parts[2]);
        const itemId = String(parts[3] || '').trim();
        if (!Number.isFinite(sid) || !itemId) return;

        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nНет подключения к БД сайта.', kb.profileViewInline(sid));
        }

        const item = await siteDb.getShopItemById(itemId);
        if (!item) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nТовар не найден.', kb.shopListInline(sid, 0, false, false, []));
        }

        const price = Number(item.price || 0);
        const type = String(item.type || '');
        const mcId = item.minecraft_id ? String(item.minecraft_id) : '';

        let text = `🛒 <b>${escHtml(item.name)}</b>\n\n`;
        text += `Цена: <b>${escHtml(formatBalance(price))}</b> ${pluralBall(price)}\n`;
        if (type) text += `Тип: <b>${escHtml(shopTypeRu(type))}</b>\n`;
        if (mcId) text += `Minecraft ID: <code>${escHtml(mcId)}</code>\n`;

        // roles: варианты по сроку
        const pp = parsePrivilegePrices(item.privilege_prices);
        const terms = [];
        if (type === 'roles') {
          if (pp.month > 0) { text += `\nМесяц: <b>${escHtml(formatBalance(pp.month))}</b> ${pluralBall(pp.month)}` + `\n`; terms.push({ term: 'month', price: pp.month }); }
          if (pp.year > 0) { text += `Год: <b>${escHtml(formatBalance(pp.year))}</b> ${pluralBall(pp.year)}` + `\n`; terms.push({ term: 'year', price: pp.year }); }
          if (pp.forever > 0) { text += `Навсегда: <b>${escHtml(formatBalance(pp.forever))}</b> ${pluralBall(pp.forever)}` + `\n`; terms.push({ term: 'forever', price: pp.forever }); }
        }
        // emo: количество
        const emoCount = extractEmoCount(item);
        if (emoCount > 0) text += `Количество: <b>${escHtml(String(emoCount))}</b>\n`;

        let qty = 1;
        let kbType = type;

        if (type === 'cases') {
          const key = `${userId}:${sid}:${itemId}`;
          qty = Number(caseQtyByKey.get(key) || 1) || 1;
          qty = Math.max(1, Math.min(100, qty));
          caseQtyByKey.set(key, qty);

          const totalPrice = price * qty;
          text += `\nКоличество: <b>${qty}</b>\n`;
          text += `Итого: <b>${escHtml(formatBalance(totalPrice))}</b> ${pluralBall(totalPrice)}\n`;
        }

        // Совершенный Обменник: выбор количества
        if (type === 'item' && String(item.name || '').trim() === 'Совершенный Обменник') {
          kbType = 'item_exchange';
          const key = `${userId}:${sid}:${itemId}`;
          qty = Number(exchQtyByKey.get(key) || 1) || 1;
          qty = Math.max(1, Math.min(100, qty));
          exchQtyByKey.set(key, qty);

          const totalPrice = price * qty;
          text += `\nКоличество: <b>${qty}</b>\n`;
          text += `Итого: <b>${escHtml(formatBalance(totalPrice))}</b> ${pluralBall(totalPrice)}\n`;
        }

        return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, kbType, terms, qty));
      }
      // SHOP — подтверждение
      if (data.startsWith('shop:buy:')) {
        await fsm.clear(userId);
        const parts = data.split(':'); // shop, buy, <sid>, <itemId>, <term?>
        const sid = Number(parts[2]);
        const itemId = String(parts[3] || '').trim();
        const term = String(parts[4] || '').trim();
        if (!Number.isFinite(sid) || !itemId) return;

        const item = siteDbReady && siteDb.isReady() ? await siteDb.getShopItemById(itemId) : null;
        const name = item?.name ? escHtml(item.name) : `#${itemId}`;
        const itemType = String(item?.type || '').trim();
        if (itemType === 'emo' || itemType === 'skill') {
          try { await bot.answerCallbackQuery(q.id, { text: '🚫 Пока отключено, покупайте на сайте.', show_alert: true }); } catch (_) {}
          const text = `🚫 <b>Покупка отключена</b>

Этот раздел временно отключён в боте.
Покупайте эмы/навыки на сайте.`;
          return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, itemType, []));
        }


        let price = Number(item?.price || 0);
        if (item && String(item.type || '').trim() === 'roles' && term) {
          const pp = parsePrivilegePrices(item.privilege_prices);
          const p2 = Number(pp?.[term] || 0);
          if (Number.isFinite(p2) && p2 > 0) price = p2;
        }

        const priceH = Number.isFinite(price) && price > 0 ? `${escHtml(formatBalance(price))} ${pluralBall(price)}` : '—';
        const termRu = roleTermRu(term);
        const termH = termRu ? `
Срок: <b>${escHtml(termRu)}</b>` : '';

        const text = `🛒 <b>Покупка</b>

Товар: <b>${name}</b>
Цена: <b>${priceH}</b>${termH}

Подтвердить покупку?`;
        return showFromCallback(bot, q, text, kb.shopConfirmInline(sid, itemId, term));
      }
      // SHOP — покупка подтверждена
      if (data.startsWith('shop:buy_yes:')) {
        await fsm.clear(userId);

        const parts = data.split(':'); // shop, buy_yes, <sid>, <itemId>, <term?>
        const sid = Number(parts[2]);
        const itemId = String(parts[3] || '').trim();
        const term = String(parts[4] || '').trim();
        if (!Number.isFinite(sid) || !itemId) return;

        if (!siteDbReady || !siteDb.isReady()) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nНет подключения к БД сайта.', kb.profileViewInline(sid));
        }

        const uname = q.from?.username;
        if (!uname) {
          return showFromCallback(bot, q, '🛒 <b>Магазин</b>\n\nУ тебя не задан Telegram username.', kb.profileViewInline(sid));
        }

                const item = await siteDb.getShopItemById(itemId);
        const itemType = String(item?.type || '').trim();
        if (itemType === 'emo' || itemType === 'skill') {
          try { await bot.answerCallbackQuery(q.id, { text: '🚫 Пока отключено, покупайте на сайте.', show_alert: true }); } catch (_) {}
          const text = `🚫 <b>Покупка отключена</b>

Этот раздел временно отключён в боте.
Покупайте эмы/навыки на сайте.`;
          return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, itemType, []));
        }

try {
          const res = await siteDb.purchaseShopItemByTgUsername(uname, sid, itemId, { term });
          if (!res?.ok) {
            if (res?.reason === 'not_enough_balance') {
              const b = Number(res.balance || 0);
              const p = Number(res.price || 0);
              const text = `❌ <b>Не хватает баллов</b>

Баланс: <b>${escHtml(formatBalance(b))}</b>
Цена: <b>${escHtml(formatBalance(p))}</b>

Выбери другой товар.`;
              return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, '', []));
            }
            const text = `❌ <b>Не удалось купить</b>

Причина: <code>${escHtml(String(res?.reason || 'unknown'))}</code>`;
            return showFromCallback(bot, q, text, kb.shopItemInline(sid, itemId, '', []));
          }

          const u2 = res.user || null;
          const balances2 = u2?.username ? await siteDb.getUserBalances(u2.username) : {};
          const newBal = Number(balances2?.[sid] ?? 0);
          const serverName = await resolveServerNameById(sid);

          const termH = term ? roleTermRu(term) : '';
          const typeH = shopTypeRu(res.item?.type || '');
          const emoCount = extractEmoCount(res.item);

          const ping = pingsForAdminMessage(serverName, "purchase");
          const txId = Number(res.tx_id || 0) || 0;

          const kbToSend = (() => {
            if (!isOneBlockServer(serverName) || !txId) return undefined;
            return { inline_keyboard: [[{ text: "📦 Выдано", callback_data: `admin:issued:purchase:${txId}` }]] };
          })();

          await sendAdminLog(
            bot,
            `🛒 <b>Покупка</b>
` +
              `Игрок: <b>@${escHtml(String(uname))}</b> (id <code>${q.from.id}</code>)
` +
              `Товар: <b>${escHtml(res.item?.name || '')}</b>
` +
              `Тип: <b>${escHtml(typeH || '—')}</b>` +
              (termH ? `
Срок: <b>${escHtml(termH)}</b>` : '') +
              (emoCount > 0 ? `
Количество: <b>${emoCount}</b>` : '') +
              `
Цена: <b>${escHtml(formatBalance(res.price))}</b> ${pluralBall(res.price)}
` +
              `Сервер: <b>${escHtml(serverName)}</b>
` +
              `Баланс после: <b>${escHtml(formatBalance(newBal))}</b> ${pluralBall(newBal)}` +
              (ping ? `

${ping}` : ''),
            kbToSend ? { reply_markup: kbToSend } : undefined
          );

const text =
            `✅ <b>Покупка оформлена</b>

` +
            `Товар: <b>${escHtml(res.item?.name || '')}</b>
` +
            `Списано: <b>${escHtml(formatBalance(res.price))}</b> ${pluralBall(res.price)}` +
            (termH ? `
Срок: <b>${escHtml(termH)}</b>` : '') +
            `
Баланс: <b>${escHtml(formatBalance(newBal))}</b> ${pluralBall(newBal)}`;
          return showFromCallback(bot, q, text, kb.profileViewInline(sid));
        } catch (e) {
          log.error('shop purchase failed', String(e?.message || e));
          const text = `❌ <b>Ошибка при покупке</b>

${escHtml(String(e?.message || e))}`;
          return showFromCallback(bot, q, text, kb.profileViewInline(sid));
        }
      }



      // SPARKCHECK (анализ spark-ссылки)
      if (data === "menu:spark") {
        await fsm.clear(userId);
        await fsm.set(userId, "spark.wait_url", {});
        const rows = [
          [{ text: "❌ Отмена", callback_data: "spark:cancel" }],
          [{ text: "🏠 Главная", callback_data: "nav:home" }],
        ];
        if (access?.canApprove) rows.unshift([{ text: "🕘 История", callback_data: "spark:history:0" }]);
        return showFromCallback(
          bot,
          q,
          "⚡ <b>Sparkcheck</b>\n\nПришли ссылку на spark-профиль или файл <code>.sparkprofile</code> (Export).\nПример: <code>https://spark.metalabsmc.net/abc123</code>\n\nБот разберёт TPS/MSPT, топ миров и причины нагрузки.",
          { inline_keyboard: rows }
        );
      }

      if (data === "spark:cancel") {
        await fsm.clear(userId);
        return showFromCallback(bot, q, "Отменено.", mainMenuWithSettings(userId, access));
      }

      if (data.startsWith("spark:history:")) {
        if (!access?.canApprove) return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
        await fsm.clear(userId);
        const page = Math.max(0, Number((data.split(":")[2] || 0)) || 0);
        const PAGE_SIZE = 8;
        const totalRow = await db.fetchOne("SELECT COUNT(*) AS cnt FROM spark_checks");
        const total = Number(totalRow?.cnt || 0);
        const rows = await db.fetchAll(
          `SELECT id, created_at, created_by_username, verdict, tps_value, mspt_value
           FROM spark_checks
           ORDER BY id DESC
           LIMIT ? OFFSET ?`,
          [PAGE_SIZE, page * PAGE_SIZE]
        );
        let text = `⚡ <b>Sparkcheck: история</b>\n\nВсего: <b>${total}</b>\n\n`;
        if (!rows.length) {
          text += "Пока пусто.";
        } else {
          for (const r of rows) {
            const mark = r.verdict === "critical" ? "🔴" : (r.verdict === "ok" ? "🟢" : "🟡");
            text += `${mark} <b>#${r.id}</b> ${escHtml(fmtShortDateTime(r.created_at))} @${escHtml(r.created_by_username || "unknown")} | TPS ${r.tps_value ?? "—"} | MSPT ${r.mspt_value ?? "—"}\n`;
          }
        }
        const hasPrev = page > 0;
        const hasNext = (page + 1) * PAGE_SIZE < total;
        const nav = [];
        if (hasPrev) nav.push({ text: "⬅️", callback_data: `spark:history:${page - 1}` });
        if (hasNext) nav.push({ text: "➡️", callback_data: `spark:history:${page + 1}` });
        const k = { inline_keyboard: [] };
        if (nav.length) k.inline_keyboard.push(nav);
        for (const r of rows) {
          k.inline_keyboard.push([{ text: `Открыть #${r.id}`, callback_data: `spark:view:${r.id}` }]);
        }
        k.inline_keyboard.push([{ text: "⬅️ Назад", callback_data: "menu:spark" }]);
        k.inline_keyboard.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);
        return showFromCallback(bot, q, text, k);
      }

      if (data.startsWith("spark:view:")) {
        if (!access?.canApprove) return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
        await fsm.clear(userId);
        const id = Number(data.split(":")[2]);
        if (!Number.isFinite(id)) return;
        const row = await db.fetchOne(
          "SELECT id, created_at, created_by, created_by_username, spark_url, server_label, tps_value, mspt_value, verdict, summary_text FROM spark_checks WHERE id=? LIMIT 1",
          [id]
        );
        if (!row) return showFromCallback(bot, q, "Запись не найдена.", kb.backHomeInline());
        const v = row.verdict === "critical" ? "🔴 critical" : (row.verdict === "ok" ? "🟢 ok" : "🟡 warn");
        const text =
          `⚡ <b>Sparkcheck #${row.id}</b>\n\n` +
          `Время: <b>${escHtml(fmtShortDateTime(row.created_at))}</b>\n` +
          `Автор: ${tgIdLink(row.created_by)} @${escHtml(row.created_by_username || "unknown")}\n` +
          `Сервер: <b>${escHtml(row.server_label || "—")}</b>\n` +
          `TPS: <b>${row.tps_value ?? "—"}</b>\n` +
          `MSPT: <b>${row.mspt_value ?? "—"}</b>\n` +
          `Вердикт: <b>${v}</b>\n\n` +
          `<b>Сводка:</b>\n${escHtml(String(row.summary_text || "—"))}`;
        const krows = [];
        if (!String(row.spark_url || "").startsWith("tg-file:")) {
          krows.push([{ text: "🔗 Открыть Spark", url: String(row.spark_url) }]);
        }
        krows.push([{ text: "⬅️ К истории", callback_data: "spark:history:0" }]);
        krows.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);
        return showFromCallback(bot, q, text, {
          inline_keyboard: krows,
        });
      }

      // TASKS
if (data === "menu:tasks") {
  await fsm.clear(userId);
  return showFromCallback(bot, q, "🧩 <b>Задачи</b>\n\nВыбери:", tasksMenuInlineExt(access?.canApprove));
}

if (data.startsWith("tasks:mine")) {
  await fsm.clear(userId);

  const page = Math.max(0, Number((data.split(":")[2] || 0)) || 0);
  const uname = q.from?.username;
  if (!uname || !siteDbReady || !siteDb.isReady()) {
    return showFromCallback(bot, q, "📌 <b>Мои задачи</b>\n\nНет доступа к БД сайта.", tasksMenuInlineExt(access?.canApprove));
  }

  const u = await siteDb.getUserByTgUsername(uname);
  if (!u) return showFromCallback(bot, q, "📌 <b>Мои задачи</b>\n\nНе нашёл тебя в БД сайта.", tasksMenuInlineExt(access?.canApprove));

  const PAGE_SIZE = 5;
  const total = await siteDb.countTasksMine(u.username);
  const rows = await siteDb.getTasksMine(u.username, PAGE_SIZE, page * PAGE_SIZE);

  let text = `📌 <b>Мои задачи</b>
`;
if (!rows.length) {
    text += `Нет актуальных задач.`;

  } else {
    text += `
Всего: <b>${total}</b>

`;
    for (const t of rows) {
      const dl = t.deadline ? String(t.deadline).slice(0, 10) : "";
      const dlH = dl ? ` до <b>${escHtml(dl)}</b>` : "";
      text += `• <b>#${t.id}</b> — ${escHtml(t.title || "")}
  <i>${escHtml(statusRu(t.status))}</i>${dlH}
`;
    }
  }

  const hasPrev = page > 0;
  const hasNext = (page + 1) * PAGE_SIZE < total;
  const nav = [];
  if (hasPrev) nav.push({ text: "⬅️", callback_data: `tasks:mine:${page - 1}` });
  if (hasNext) nav.push({ text: "➡️", callback_data: `tasks:mine:${page + 1}` });

  const k = { inline_keyboard: [] };
  if (nav.length) k.inline_keyboard.push(nav);
  if (rows.length) {
    for (const t of rows) {
      k.inline_keyboard.push([{ text: `#${t.id} ${shortUrl(t.title, 28)}`, callback_data: `task:view:${t.id}:mine:${page}` }]);
    }
  }
  k.inline_keyboard.push([{ text: "⬅️ Назад", callback_data: "menu:tasks" }]);
  k.inline_keyboard.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);

  return showFromCallback(bot, q, text, k);
}

if (data.startsWith("tasks:all")) {
  await fsm.clear(userId);
  if (!access?.canApprove) {
    return showFromCallback(bot, q, "⛔️ Раздел доступен только администрации.", tasksMenuInlineExt(access?.canApprove));
  }

  const page = Math.max(0, Number((data.split(":")[2] || 0)) || 0);
  const uname = q.from?.username;
  if (!uname || !siteDbReady || !siteDb.isReady()) {
    return showFromCallback(bot, q, "🗂 <b>Все задачи</b>\n\nНет доступа к БД сайта.", tasksMenuInlineExt(access?.canApprove));
  }

  const u = await siteDb.getUserByTgUsername(uname);
  if (!u) return showFromCallback(bot, q, "🗂 <b>Все задачи</b>\n\nНе нашёл тебя в БД сайта.", tasksMenuInlineExt(access?.canApprove));

  const PAGE_SIZE = 5;

  // "Все задачи" = показываем ВСЕ задачи из crm_task (без фильтра по статусу/группам)
  const total = await siteDb.countTasksAll();
  const rows = await siteDb.getTasksAll(null, PAGE_SIZE, page * PAGE_SIZE);

  let text = `🗂 <b>Все задачи</b>\n`;

  if (!rows.length) {
    text += `Задач нет.`;
  } else {
    text += `
Всего: <b>${total}</b>

`;
    for (const t of rows) {
      const assignee = await siteDb.getTaskAssigneeLabel(t.id, t.assignee_type, t.assignee_value);
      const who = assignee && assignee !== '-' ? ` → <b>${escHtml(assignee)}</b>` : "";
      const dl = t.deadline ? String(t.deadline).slice(0, 10) : "";
      const dlH = dl ? ` до <b>${escHtml(dl)}</b>` : "";
      text += `• <b>#${t.id}</b> — ${escHtml(t.title || "")}
  <i>${escHtml(statusRu(t.status))}</i>${dlH}${who}
`;
    }
  }

  const hasPrev = page > 0;
  const hasNext = (page + 1) * PAGE_SIZE < total;
  const nav = [];
  if (hasPrev) nav.push({ text: "⬅️", callback_data: `tasks:all:${page - 1}` });
  if (hasNext) nav.push({ text: "➡️", callback_data: `tasks:all:${page + 1}` });

  const k = { inline_keyboard: [] };
  if (nav.length) k.inline_keyboard.push(nav);
  if (rows.length) {
    for (const t of rows) {
      k.inline_keyboard.push([{ text: `#${t.id} ${shortUrl(t.title, 28)}`, callback_data: `task:view:${t.id}:all:${page}` }]);
    }
  }
  k.inline_keyboard.push([{ text: "⬅️ Назад", callback_data: "menu:tasks" }]);
  k.inline_keyboard.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);

  return showFromCallback(bot, q, text, k);
}

if (data.startsWith("tasks:queue")) {
  await fsm.clear(userId);
  if (!access?.canApprove) return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
  if (!siteDbReady || !siteDb.isReady()) return showFromCallback(bot, q, "Нет доступа к БД сайта.", tasksMenuInlineExt(access?.canApprove));

  const page = Math.max(0, Number((data.split(":")[2] || 0)) || 0);
  const PAGE_SIZE = 8;
  const dueDays = await slaDueSoonDays();
  const all = await siteDb.listOpenTasksByDeadline(200);
  const overdue = all.filter((t) => t.deadline && String(t.deadline).slice(0, 10) < todayIsoLocal());
  const soonEdge = new Date(Date.now() + dueDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const soon = all.filter((t) => t.deadline && String(t.deadline).slice(0, 10) >= todayIsoLocal() && String(t.deadline).slice(0, 10) <= soonEdge);

  const rows = all.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);
  let text =
    "⏱ <b>SLA очередь задач</b>\n\n" +
    `Открытых: <b>${all.length}</b>\n` +
    `Просрочено: <b>${overdue.length}</b>\n` +
    `До +${dueDays} дн: <b>${soon.length}</b>\n\n`;
  if (!rows.length) {
    text += "Нет открытых задач.";
  } else {
    for (const t of rows) {
      const dl = t.deadline ? String(t.deadline).slice(0, 10) : "—";
      text += `• <b>#${Number(t.id)}</b> ${escHtml(shortUrl(t.title || "", 40))} (до ${escHtml(dl)})\n`;
    }
  }

  const hasPrev = page > 0;
  const hasNext = (page + 1) * PAGE_SIZE < all.length;
  const nav = [];
  if (hasPrev) nav.push({ text: "⬅️", callback_data: `tasks:queue:${page - 1}` });
  if (hasNext) nav.push({ text: "➡️", callback_data: `tasks:queue:${page + 1}` });

  const k = { inline_keyboard: [] };
  if (nav.length) k.inline_keyboard.push(nav);
  for (const t of rows) {
    k.inline_keyboard.push([{ text: `#${t.id} ${shortUrl(t.title, 28)}`, callback_data: `task:view:${t.id}:all:0` }]);
  }
  k.inline_keyboard.push([{ text: "⬅️ Назад", callback_data: "menu:tasks" }]);
  k.inline_keyboard.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);
  return showFromCallback(bot, q, text, k);
}

// TASK VIEW

if (data.startsWith("task:done:")) {
  await fsm.clear(userId);
  const parts = data.split(":"); // task, done, id, scope, page
  const tid = Number(parts[2]);
  const scope = String(parts[3] || "mine");
  const backPage = Math.max(0, Number(parts[4] || 0) || 0);

  if (!Number.isFinite(tid) || !siteDbReady || !siteDb.isReady()) return;

  const uname = q.from?.username;
  if (!uname) return showFromCallback(bot, q, "Не вижу твой username в Telegram.", tasksMenuInlineExt(access?.canApprove));

  const u = await siteDb.getUserByTgUsername(uname);
  if (!u) return showFromCallback(bot, q, "Не нашёл тебя в БД сайта.", tasksMenuInlineExt(access?.canApprove));

  const row = await siteDb.getTaskById(tid);
  if (!row) return showFromCallback(bot, q, "Задача не найдена.", tasksMenuInlineExt(access?.canApprove));

  // Разрешаем отмечать выполненной только свою задачу (либо тем, у кого есть админ-доступ).
  if (!(access?.canApprove || (row.assignee_type === 'user' && String(row.assignee_value) === String(u.username)))) {
    return showFromCallback(bot, q, "Нет прав на изменение этой задачи.", tasksMenuInlineExt(access?.canApprove));
  }

  await siteDb.setTaskStatus(tid, "done");
  await logModAction(q.from, "task_done", "task", tid, { scope });

  // Переоткроем карточку, чтобы статус обновился.
  const backCb = scope === "mine" ? `tasks:mine:${backPage}` : `tasks:all:${backPage}`;
  const updated = await siteDb.getTaskById(tid);

  // Уведомление в админ-чат о выполнении задачи
  try {
    const whoDone = adminActorLabel(q.from);
    const tTitle = updated?.title ? String(updated.title) : "";
    const titleLine = tTitle ? `\n<b>${escHtml(tTitle)}</b>` : "";
    await sendAdminLog(bot, `✅ ${whoDone} выполнил(а) задачу <b>#${tid}</b>${titleLine}`);
  } catch (_) {}

  const dl = updated?.deadline ? String(updated.deadline).slice(0, 10) : "";
  const who = await siteDb.getTaskAssigneeLabel(updated?.id || tid, updated?.assignee_type, updated?.assignee_value);
  const statusLabel = await siteDb.getCrmStatusLabel(updated?.server_id, updated?.status);
  const priorityLabel = await siteDb.getCrmPriorityLabel(updated?.server_id, updated?.priority);
  const groupLabel = updated?.team_group
    ? await siteDb.getCrmCompGroupLabel(updated?.server_id, updated?.team_group)
    : "";

  const content = updated?.content ? String(updated.content) : "";
  const contentShort = content.length > 1200 ? (content.slice(0, 1200) + "…") : content;

  let t =
    `🧩 <b>Задача #${updated?.id || tid}</b>\n\n` +
    `<b>${escHtml(updated?.title || "")}</b>\n` +
    `Статус: <b>${escHtml(statusLabel || statusRu(updated?.status))}</b>\n` +
    `Приоритет: <b>${escHtml(priorityLabel || priorityRu(updated?.priority))}</b>\n` +
    `Исполнитель: <b>${escHtml(who)}</b>\n` +
    (dl ? `Дедлайн: <b>${escHtml(dl)}</b>\n` : "") +
    (groupLabel ? `Группа: <b>${escHtml(groupLabel)}</b>\n` : "") +
    `\n` +
    `${escHtml(contentShort)}`;

  const k = { inline_keyboard: [
    [{ text: "⬅️ Назад", callback_data: backCb }],
    [{ text: "🏠 Главная", callback_data: "nav:home" }]
  ] };

  return showFromCallback(bot, q, t, k);
}

if (data.startsWith("task:view:")) {
  await fsm.clear(userId);
  const parts = data.split(":"); // task, view, id, scope, page
  const tid = Number(parts[2]);
  const scope = String(parts[3] || "all");
  const backPage = Math.max(0, Number(parts[4] || 0) || 0);

  if (!Number.isFinite(tid) || !siteDbReady || !siteDb.isReady()) return;

  const row = await siteDb.getTaskById(tid);

  if (!row) return showFromCallback(bot, q, "Задача не найдена.", tasksMenuInlineExt(access?.canApprove));

  const dl = row.deadline ? String(row.deadline).slice(0, 10) : "";
  const who = await siteDb.getTaskAssigneeLabel(row?.id, row?.assignee_type, row?.assignee_value);
  const statusLabel = await siteDb.getCrmStatusLabel(row?.server_id, row?.status);
  const priorityLabel = await siteDb.getCrmPriorityLabel(row?.server_id, row?.priority);
  const groupLabel = row?.team_group
    ? await siteDb.getCrmCompGroupLabel(row?.server_id, row?.team_group)
    : "";

  const content = row.content ? String(row.content) : "";
  const contentShort = content.length > 1200 ? (content.slice(0, 1200) + "…") : content;

  let text =
    `🧩 <b>Задача #${row.id}</b>

` +
    `<b>${escHtml(row.title || "")}</b>
` +
    `Статус: <b>${escHtml(statusLabel || statusRu(row.status))}</b>
` +
    `Приоритет: <b>${escHtml(priorityLabel || priorityRu(row.priority))}</b>
` +
    `Исполнитель: <b>${escHtml(who)}</b>
` +
    (dl ? `Дедлайн: <b>${escHtml(dl)}</b>
` : "") +
    (groupLabel ? `Группа: <b>${escHtml(groupLabel)}</b>
` : "") +
    `
` +
    `${escHtml(contentShort)}`;

  const backCb = scope === "mine" ? `tasks:mine:${backPage}` : `tasks:all:${backPage}`;
  const k = { inline_keyboard: [] };

  // "Выполнено" показываем в карточке только для своей задачи (или админам) и только если она ещё не done
  const uname = q.from?.username;
  let canDone = false;
  if (uname) {
    try {
      const u = await siteDb.getUserByTgUsername(uname);
      canDone = !!(access?.canApprove || (u && row.assignee_type === 'user' && String(row.assignee_value) === String(u.username)));
    } catch (_) {}
  }
  if (scope === "mine" && row.status !== "done" && canDone) {
    k.inline_keyboard.push([{ text: "✅ Выполнено", callback_data: `task:done:${row.id}:${scope}:${backPage}` }]);
  }

  k.inline_keyboard.push([{ text: "⬅️ Назад", callback_data: backCb }]);
  k.inline_keyboard.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);
  return showFromCallback(bot, q, text, k);
}

      // запрос на удаление отчёта
      if (data.startsWith("report:delete:")) {
        if (!access?.canApprove) return;

        const id = Number(data.split(":").pop());
        if (!Number.isFinite(id)) return;

        await fsm.set(userId, "report.delete_confirm", { report_delete_id: id });

        const k = {
          inline_keyboard: [
            [{ text: "✅ Да, удалить", callback_data: "report:delete_yes" }],
            [{ text: "❌ Отмена", callback_data: `report:view:${id}` }],
            [{ text: "🏠 Главная", callback_data: "nav:home" }],
          ],
        };

        return showFromCallback(bot, q, "⚠️ <b>Удалить отчёт?</b>\n\nЭто действие нельзя отменить.", k);
      }

      // подтверждение удаления
      if (data === "report:delete_yes") {
        if (!access?.canApprove) return;

        const st = await fsm.get(userId);
        const id = Number(st.data?.report_delete_id);
        if (!Number.isFinite(id)) return;

        await db.exec("DELETE FROM reports WHERE id=?", [id]);
        await logModAction(q.from, "report_delete", "report", id, {});
        await fsm.clear(userId);

        const k = {
          inline_keyboard: [
            [{ text: "⬅️ К отчётам", callback_data: "menu:reports" }],
            [{ text: "🏠 Главная", callback_data: "nav:home" }],
          ],
        };

        return showFromCallback(bot, q, "🗑 <b>Отчёт удалён.</b>", k);
      }

      // RULES
      if (data === "menu:rules" || data === "rules:cats") {
        await fsm.clear(userId);

        const stripLeadingNum = (s) => String(s || '').replace(/^\s*\d+\.\s*/, '').trim();
        const cats = await rulesRemote.getCatalog();

        const rows = [];

        // 1–11 сразу списком
        for (let i = 0; i < (cats || []).length; i++) {
          const cid = Number(cats[i]?.id);
          if (!Number.isFinite(cid)) continue;
          if (cid >= 1 && cid <= 11) {
            rows.push([{ text: stripLeadingNum(cats[i]?.name || ''), callback_data: `rules:cat:${i}` }]);
          }
        }

        // затем вкладки-группы
        rows.push([{ text: 'ПРАВИЛА ИГРОКОВ С ПРИВИЛЕГИЯМИ', callback_data: 'rules:group:priv' }]);
        rows.push([{ text: 'ПРАВИЛА МОДЕРАТОРСКОГО ПЕРСОНАЛА', callback_data: 'rules:group:staff' }]);
        rows.push([{ text: 'ПРАВИЛА ФОРУМА', callback_data: 'rules:group:forum' }]);
        rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);

        return showFromCallback(bot, q, '📜 <b>Правила</b>\n\nВыбери категорию:', { inline_keyboard: rows });
      }

      if (data.startsWith("rules:group:")) {
        const key = data.split(":").pop();
        const cats = await rulesRemote.getCatalog();

        const stripLeadingNum = (s) => String(s || '').replace(/^\s*\d+\.\s*/, '').trim();

        let title = "Раздел";
        let from = 0, to = 0;
        if (key === "priv") { title = "ПРАВИЛА ИГРОКОВ С ПРИВИЛЕГИЯМИ"; from = 12; to = 16; }
        if (key === "staff") { title = "ПРАВИЛА МОДЕРАТОРСКОГО ПЕРСОНАЛА"; from = 17; to = 19; }
        if (key === "forum") { title = "ПРАВИЛА ФОРУМА"; from = 20; to = 23; }

        const list = [];
        for (let i = 0; i < cats.length; i++) {
          const cid = Number(cats[i]?.id);
          if (!Number.isFinite(cid)) continue;
          if (cid >= from && cid <= to) list.push({ text: stripLeadingNum(cats[i]?.name || ""), idx: i });
        }

        return showFromCallback(bot, q, `📜 <b>${escHtml(title)}</b>\n\nВыбери категорию:`, kb.rulesCategoriesInline(list, "rules:cats"));
      }


      if (data === 'rules:update') {
        if (!access?.canApprove) {
          try { await bot.answerCallbackQuery(q.id, { text: 'Нет доступа', show_alert: true }); } catch (_) {}
          return;
        }
        try {
          const payload = await rulesRemote.updateCache();
          const when = payload.updated_at ? String(payload.updated_at) : '';
          const k = {
            inline_keyboard: [
              [{ text: '📜 К правилам', callback_data: 'rules:cats' }],
              [{ text: '🏠 Главная', callback_data: 'nav:home' }],
            ],
          };
          return showFromCallback(
            bot,
            q,
            `✅ <b>Правила обновлены.</b>\n\nИсточник: ${escHtml(payload.source || rulesRemote.RULES_URL)}\nВремя: <code>${escHtml(when)}</code>`,
            k
          );
        } catch (e) {
          const k = {
            inline_keyboard: [
              [{ text: '📜 К правилам', callback_data: 'rules:cats' }],
              [{ text: '🏠 Главная', callback_data: 'nav:home' }],
            ],
          };
          return showFromCallback(bot, q, `❌ <b>Не удалось обновить правила.</b>\n${escHtml(String(e?.message || e))}`, k);
        }
      }

      if (data.startsWith("rules:cat:")) {
        const idx = Number(data.split(":").pop());
        const cats = await rulesRemote.getCatalog();
        if (!Number.isFinite(idx) || idx < 0 || idx >= cats.length) return;

        const pointsDict = cats[idx].points || {};
        const points = Object.keys(pointsDict);

        if (!points.length) {
          const k = {
            inline_keyboard: [
              [{ text: "⬅️ К категориям", callback_data: "rules:cats" }],
              [{ text: "🏠 Главная", callback_data: "nav:home" }],
            ],
          };
          return showFromCallback(bot, q, `📜 <b>${escHtml(cats[idx].name)}</b>\n\nПунктов пока нет.`, k);
        }

        return showFromCallback(bot, q, `📜 <b>${escHtml(cats[idx].name)}</b>\n\nВыбери пункт:`, kb.rulesPointsInline(points));
      }

      if (data.startsWith("rules:point:")) {
        const point = data.split(":").pop();
        const cats = await rulesRemote.getCatalog();

        let desc = "";
        for (const c of cats) {
          const pts = c.points || {};
          if (Object.prototype.hasOwnProperty.call(pts, point)) {
            desc = String(pts[point] || "");
            break;
          }
        }

        const text = desc
          ? `📜 <b>Пункт ${escHtml(point)}</b>\n\n${escHtml(desc)}`
          : `📜 <b>Пункт ${escHtml(point)}</b>\n\nОписание не задано.`;

        const k = {
          inline_keyboard: [
            [{ text: "⬅️ К категориям", callback_data: "rules:cats" }],
            [{ text: "🏠 Главная", callback_data: "nav:home" }],
          ],
        };

        return showFromCallback(bot, q, text, k);
      }

      // INFO menu
      if (data === "menu:info") {
        await fsm.clear(userId);
        return showFromCallback(bot, q, "ℹ️ <b>Информация</b>\n\nВыбери раздел:", kb.infoMenuInline());
      }

      if (data.startsWith("info:cat:")) {
  const key = data.split(":").pop();

  if (key === "work") {
    await fsm.set(userId, "kb.back", { kb_back: "menu:info" });
    return openKbBySlug(bot, q, userId, "policy_work_1", "menu:info");
  }

  if (key === "loyalty") {
    await fsm.set(userId, "kb.back", { kb_back: "menu:info" });
    return openKbBySlug(bot, q, userId, "policy_loyalty_1", "menu:info");
  }

  if (key === "intern") {
    await fsm.set(userId, "kb.back", { kb_back: "menu:info" });
    return openKbBySlug(bot, q, userId, "cmd_intern_1", "menu:info");
  }

  if (key === "helper") {
    await fsm.set(userId, "kb.back", { kb_back: "menu:info" });
    return openKbBySlug(bot, q, userId, "cmd_helper_1", "menu:info");
  }

  if (key === "mod") {
    await fsm.set(userId, "kb.back", { kb_back: "menu:info" });
    return openKbBySlug(bot, q, userId, "cmd_mod_1", "menu:info");
  }

  return showFromCallback(bot, q, "Раздел не найден.", kb.infoMenuInline());
}

if (data.startsWith("kb:open:")) {
        const id = Number(data.split(":").pop());
        const st = await fsm.get(userId);
        const backCb = st.data?.kb_back ? st.data.kb_back : "menu:info";
        return openKbById(bot, q, userId, id, backCb);
      }

      // REPORTS menu
      if (data === "menu:reports") {
        await fsm.clear(userId);
        return showFromCallback(bot, q, "📝 <b>Отчёты</b>\n\nВыбери:", kb.reportsMenuInline(access?.canApprove));
      }

      if (data === "reports:new") {
        await fsm.clear(userId);
        const pre = await ensureProfilePrecheck(q.from, access);
        if (!pre.ok) return showFromCallback(bot, q, pre.text, kb.reportsMenuInline(access?.canApprove));
        return showFromCallback(bot, q, "📝 <b>Новый отчёт</b>\n\nВыбери тип:", kb.reportTypeInline());
      }

      if (data.startsWith("reports:type:")) {
        const kind = data.split(":").pop(); // ticket|forum
        await fsm.set(userId, "report.wait_title", { report_kind: kind, report_status: "done" });

        return showFromCallback(
          bot,
          q,
          "Введи <b>заголовок</b> (кратко опиши, что закрыто):",
          { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "reports:cancel" }]] }
        );
      }

      if (data === "reports:cancel") {
        await fsm.clear(userId);
        return showFromCallback(bot, q, "📝 <b>Отчёты</b>\n\nВыбери:", kb.reportsMenuInline(access?.canApprove));
      }

            // Все заявки (из таблицы сайта requests) — только ticket/forum, по 5 на страницу
      if (data === "reports:admin" || data === "reports:all" || data === "reports:list" || data.startsWith("reports:admin:")) {
        if (!access?.canApprove) {
          return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
        }

        const page = Math.max(0, Number(data.split(":")[2] || 0) || 0);
        const PAGE_SIZE = 5;

        const total = await siteDb.countRequests(null, ["ticket", "forum"]);
        const rows = await siteDb.listRequests(PAGE_SIZE, page * PAGE_SIZE, null, ["ticket", "forum"]);

        if (!rows.length) {
          return showFromCallback(bot, q, "📝 <b>Все заявки</b>\n\nПока пусто.", kb.backHomeInline());
        }

        const lines = [];
        for (const r of rows) {
          const kind = String(r.request_type || "");
          if (kind === "ticket") {
            const num = r.ticket_number || r.id;
            lines.push(`• 🎫 Тикет #${escHtml(num)}`);
          } else if (kind === "forum") {
            lines.push(`• 💬 Форум #${escHtml(r.id)}`);
          }
        }

        const nav = [];
        const hasPrev = page > 0;
        const hasNext = (page + 1) * PAGE_SIZE < total;
        if (hasPrev) nav.push({ text: "⬅️", callback_data: `reports:admin:${page - 1}` });
        if (hasNext) nav.push({ text: "➡️", callback_data: `reports:admin:${page + 1}` });

        const k = { inline_keyboard: [] };
        if (nav.length) k.inline_keyboard.push(nav);

        for (const r of rows) {
          const kind = String(r.request_type || "");
          const title = kind === "ticket"
            ? `🗂️ Тикет #${r.ticket_number || r.id}`
            : `💬 Форум #${r.id}`;
          k.inline_keyboard.push([{ text: title, callback_data: `req:view:${r.id}:reports:${page}` }]);
        }

        k.inline_keyboard.push([{ text: "⬅️ К отчётам", callback_data: "menu:reports" }]);
        k.inline_keyboard.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);

        const text = `📝 <b>Все заявки</b>

Всего: <b>${total}</b>

${lines.join("\n")}`;
        return showFromCallback(bot, q, text, k);
      }


            // Просмотр заявки (requests: ticket/forum)
      if (data.startsWith("req:view:")) {
        await fsm.clear(userId);
        const parts = data.split(":"); // req, view, id, reports, page
        const id = Number(parts[2]);
        const backPage = Math.max(0, Number(parts[4] || 0) || 0);

        if (!access?.canApprove) {
          return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
        }
        if (!Number.isFinite(id)) return;

        const r = await siteDb.getRequestById(id);
        if (!r) return showFromCallback(bot, q, "Заявка не найдена.", kb.backHomeInline());

        const kind = String(r.request_type || "");
        if (kind !== "ticket" && kind !== "forum") {
          return showFromCallback(bot, q, "Заявка не поддерживается.", kb.backHomeInline());
        }

        const serverName = await (async () => {
          const sid = Number(r.server_id || 0);
          if (!Number.isFinite(sid) || !sid) return "—";
          const [srv] = await siteDb.getServersByIds([sid]);
          return friendlyServerName(srv?.name || `Сервер #${sid}`);
        })();

        const title = String(r.title || "").trim();

        let text = `📝 <b>Новый запрос #${r.id}</b>
` +
          `🏷️ Заголовок: ${escHtml(title || "—")}
` +
          `📂 Тип: ${kind === "ticket" ? "Тикет" : "Форум"}
` +
          `👤 Автор: ${escHtml(String(r.author || "—"))}
`;

        if (kind === "ticket") {
          text += `🎫 Номер тикета: ${escHtml(String(r.ticket_number || "—"))}
`;
        } else {
          const link = String(r.forum_link || "").trim();
          text += `🔗 Ссылка на форум:
${escHtml(link || "—")}
`;
        }

        text += `🗄️ Сервер: ${escHtml(serverName)}
` +
                `
Отправил: ${tgIdLink(q?.from?.id)}`;

        const kRows = [];
        if (kind === "forum" && r.forum_link) {
          kRows.push([{ text: "🔗 Открыть форум", url: String(r.forum_link) }]);
        }

        if (access?.canApprove && String(r.status || "") !== "approved") {
          kRows.push([{ text: "✅ Одобрить", callback_data: `admin:approve:request:${r.id}` }]);
        }

        kRows.push([{ text: "⬅️ Назад", callback_data: `reports:admin:${backPage}` }]);
        kRows.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);

        return showFromCallback(bot, q, text, { inline_keyboard: kRows });
      }

            // отправить скрин тикета отдельным сообщением
            if (data.startsWith("report:screen:")) {
              const id = Number(data.split(":").pop());
              if (!Number.isFinite(id)) return;

              const r = await db.fetchOne("SELECT * FROM reports WHERE id=?", [id]);
              if (!r || r.kind !== "ticket" || !r.screenshot_file_id) return;

              try {
                const caption = `🎫 Тикет #${escHtml(String(r.ticket_number || r.id))}`;
                if (r.screenshot_kind === "photo") {
                  await bot.sendPhoto(chatId, r.screenshot_file_id, { caption });
                } else {
                  await bot.sendDocument(chatId, r.screenshot_file_id, { caption });
                }
              } catch (e) {
                log.warn("send report screen failed: " + String(e?.message || e));
              }

              return;
            }

      // отправка отчёта
      if (data === "reports:send") {
        const st = await fsm.get(userId);
        const d = st.data || {};
        const pre = await ensureProfilePrecheck(q.from, access);
        if (!pre.ok) return showFromCallback(bot, q, pre.text, kb.reportsMenuInline(access?.canApprove));

        const kind = d.report_kind;
        const title = String(d.report_title || "").trim();
        const status = isAdmin(userId) ? "approved" : "pending";

        const ticketNumber = d.report_ticket_number || null;
        const topicUrl = d.report_topic_url || null;

        const fileId = d.report_screenshot_file_id || null;
        const fileKind = d.report_screenshot_kind || null;

        const adminComment = String(d.report_admin_comment || "").trim();

        if (kind === "ticket") {
          if (!title || !ticketNumber || !fileId) return;
          if (isAdmin(userId) && !adminComment) return;
        } else if (kind === "forum") {
          if (!title || !topicUrl) return;
        } else {
          return;
        }

                const authorNick = access?.u?.username || q?.from?.username || q?.from?.first_name || "User";
        const req = {
          title: title,
          author: authorNick,
          status: "pending",
                  };

        if (kind === "ticket") {
          req.request_type = "ticket";
          req.ticket_number = ticketNumber || null;
          req.ticket_screenshot = fileId || null;
          req.text = ticketNumber ? ("Тикет: " + ticketNumber) : "";
        } else if (kind === "forum") {
          // В таблице requests нет явного типа "forum" (в примерах чаще "idea"),
          // поэтому сохраняем как idea + forum_link.
          req.request_type = "forum";
          req.forum_link = topicUrl || null;
          req.text = topicUrl || "";
        } else {
          req.request_type = "complaint";
          req.text = title || "";
        }

        const dup = await siteDb.findRecentDuplicateRequest(authorNick, {
          ...req,
          windowHours: await duplicateWindowHours(),
        });
        if (dup) {
          return showFromCallback(
            bot,
            q,
            `⚠️ Похожая заявка уже есть (#${Number(dup.id)} от ${escHtml(fmtShortDateTime(dup.created_at))}).`,
            kb.reportsMenuInline(access?.canApprove)
          );
        }

        const res = await siteDb.insertRequest(req);
        await logModAction(q.from, "request_create", "request", res.id, { kind, title, by: authorNick });

        await notifyAdminsReport(bot, q, res.id, kind);


        await fsm.clear(userId);
        return showFromCallback(bot, q, "✅ Отчёт отправлен.", kb.reportsMenuInline(access?.canApprove));
      }

      // LEAVES menu
      if (data === "menu:leaves") {
        await fsm.clear(userId);
        return showFromCallback(bot, q, "🗓 <b>Отгулы</b>\n\nВыбери:", kb.leavesMenuInline(access?.canApprove));
      }

      if (data === "leave:new") {
        const pre = await ensureProfilePrecheck(q.from, access);
        if (!pre.ok) return showFromCallback(bot, q, pre.text, kb.leavesMenuInline(access?.canApprove));
        // сначала попросим выбрать сервер (нужно для пингов и корректного отображения)
        if (siteDbReady && siteDb.isReady() && q.from?.username) {
          try {
            const u = await siteDb.getUserByTgUsername(q.from.username);
            const serverIds = parseServerIds(u?.server_ids);
            const servers = await siteDb.getServersByIds(serverIds);

            const rows = [];
            let row = [];
            for (const sid of serverIds) {
              const found = servers.find((s) => Number(s.id) === Number(sid));
              const name = friendlyServerName(found?.name || `Сервер #${sid}`);
              row.push({ text: name, callback_data: `leave:server:${sid}` });
              if (row.length === 2) { rows.push(row); row = []; }
            }
            if (row.length) rows.push(row);

            rows.push([{ text: "Без сервера", callback_data: "leave:server:0" }]);
            rows.push([{ text: "❌ Отмена", callback_data: "leave:cancel" }]);

            await fsm.set(userId, "leave.wait_server", {});
            return showFromCallback(bot, q, "🗓 <b>Отгул / Отпуск</b>\n\nВыбери сервер:", { inline_keyboard: rows });
          } catch (_) {}
        }

        // fallback: если нет доступа к БД сайта — просто как раньше
        await fsm.set(userId, "leave.wait_type", { leave_server_id: null });
        return showFromCallback(bot, q, "🗓 <b>Отгул / Отпуск</b>\n\nВыбери тип:", kb.leaveTypeInline());
      }

      if (data.startsWith("leave:server:")) {
        const sid = Number(data.split(":").pop());
        const serverId = Number.isFinite(sid) && sid > 0 ? sid : null;
        await fsm.set(userId, "leave.wait_type", { leave_server_id: serverId });
        return showFromCallback(bot, q, "🗓 <b>Отгул / Отпуск</b>\n\nВыбери тип:", kb.leaveTypeInline());
      }

      if (data.startsWith("leave:type:")) {
        const kind = data.split(":").pop(); // dayoff | vacation
        const st = await fsm.get(userId);
        const d = st.data || {};
        await fsm.set(userId, "leave.wait_date_from", { ...d, leave_kind: kind });

        return showFromCallback(
          bot,
          q,
          "Введи <b>дату начала</b> (ДД.ММ.ГГГГ или ГГГГ-ММ-ДД):",
          { inline_keyboard: [[{ text: "❌ Отмена", callback_data: "leave:cancel" }]] }
        );
      }

      if (data === "leave:cancel") {
        await fsm.clear(userId);
        return showFromCallback(bot, q, "🗓 <b>Отгулы</b>\n\nВыбери:", kb.leavesMenuInline(access?.canApprove));
      }

      if (data === "leave:send") {
        const st = await fsm.get(userId);
        const d = st.data || {};
        const pre = await ensureProfilePrecheck(q.from, access);
        if (!pre.ok) return showFromCallback(bot, q, pre.text, kb.leavesMenuInline(access?.canApprove));

        const kind = d.leave_kind;
        const df = d.leave_date_from;
        const dt = d.leave_date_to;
        const days = Number(d.leave_days || 0);
        const reason = String(d.leave_reason || "").trim();

        if (!kind || !df || !dt || !days || !reason) return;

                // сохраняем заявку в SITE DB (vacations)
        const authorNick = access?.u?.username || q?.from?.username || q?.from?.first_name || "User";
        const kindH = kind === "dayoff" ? "отгул" : "отпуск";

        const dup = await siteDb.findRecentDuplicateVacation(authorNick, {
          type: kindH,
          start_date: df,
          end_date: dt,
          reason,
          server_id: d.leave_server_id || null,
          windowHours: await duplicateWindowHours(),
        });
        if (dup) {
          return showFromCallback(
            bot,
            q,
            `⚠️ Такая заявка уже есть (#${Number(dup.id)} от ${escHtml(fmtShortDateTime(dup.created_at))}).`,
            kb.leavesMenuInline(access?.canApprove)
          );
        }

        let res;
        try {
          res = await siteDb.insertVacation({
            author: authorNick,
            type: kindH,
            start_date: df,
            end_date: dt,
            days_count: days,
            reason: reason,
            status: "pending",
            server_id: d.leave_server_id || null,
          });
        } catch (e) {
          const msgText = String(e?.message || e);
          log.error("insertVacation failed", msgText);

          // Частая причина: у MySQL-пользователя нет INSERT на таблицу vacations
          if (msgText.toLowerCase().includes("insert") && msgText.toLowerCase().includes("vacations")) {
            return showFromCallback(
              bot,
              q,
              "⛔️ Не смог сохранить заявку: нет прав на таблицу <b>vacations</b> в БД сайта.\n\n" +
                "Нужно выдать INSERT/SELECT/UPDATE права пользователю из SITE_MYSQL_USER.",
              kb.leavesMenuInline(access?.canApprove)
            );
          }

          return showFromCallback(bot, q, "⛔️ Не смог сохранить заявку. Попробуй позже.\n\nОшибка: <code>" + escHtml(msgText.slice(0, 200)) + "</code>", kb.leavesMenuInline(access?.canApprove));
        }

        await logModAction(q.from, "vacation_create", "vacation", res.id, { kind: kindH, from: df, to: dt, days });

        await notifyAdminsLeave(bot, q, res.id, kindH === "отгул" ? "Отгул" : "Отпуск");


        await fsm.clear(userId);
        return showFromCallback(bot, q, "✅ Заявка отправлена.", kb.leavesMenuInline(access?.canApprove));
      }

            // список заявок на отгул/отпуск (таблица vacations) — по 5 на страницу
      if (data === "leaves:active" || data === "leaves:all" || data === "leaves:list" || data.startsWith("leaves:active:") || data.startsWith("leaves:all:")) {
        if (!access?.canApprove) {
          return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
        }

        const mode = data.startsWith("leaves:active") ? "active" : "all";
        const page = Math.max(0, Number(data.split(":")[2] || 0) || 0);
        const PAGE_SIZE = 5;

        const total = mode === "active" ? await siteDb.countVacationsActive() : await siteDb.countVacations(null);
        const rows = mode === "active"
          ? await siteDb.listVacationsActive(PAGE_SIZE, page * PAGE_SIZE)
          : await siteDb.listVacations(PAGE_SIZE, page * PAGE_SIZE, null);

        if (!rows.length) {
          return showFromCallback(bot, q, "🗓 <b>Заявки</b>\n\nПока пусто.", kb.backHomeInline());
        }

        const title = mode === "active" ? "🟢 <b>Активные заявки</b>" : "📋 <b>Все заявки</b>";

        let text = `${title}

Всего: <b>${total}</b>

`;
        for (const r of rows) {
          const kindH = leaveKindRu(r.type);
          const df = formatDateShort(r.start_date);
          const dt = formatDateShort(r.end_date);
          text += `• <b>#${r.id}</b> — ${escHtml(kindH)} (${escHtml(df)}→${escHtml(dt)})
`;
        }

        const nav = [];
        const hasPrev = page > 0;
        const hasNext = (page + 1) * PAGE_SIZE < total;
        if (hasPrev) nav.push({ text: "⬅️", callback_data: `leaves:${mode}:${page - 1}` });
        if (hasNext) nav.push({ text: "➡️", callback_data: `leaves:${mode}:${page + 1}` });

        const k = { inline_keyboard: [] };
        if (nav.length) k.inline_keyboard.push(nav);

        for (const r of rows) {
          const kindH = leaveKindRu(r.type);
          const df = formatDateShort(r.start_date);
          const dt = formatDateShort(r.end_date);
          k.inline_keyboard.push([{ text: `🗓 #${r.id} — ${kindH} (${df}→${dt})`, callback_data: `leaves:view:${r.id}:leaves:${mode}:${page}` }]);
        }

        k.inline_keyboard.push([{ text: "⬅️ Назад", callback_data: "menu:leaves" }]);
        k.inline_keyboard.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);

        return showFromCallback(bot, q, text, k);
      }


      // ОТКРЫТИЕ конкретного отгула из списка (исправляет “не открывается менюшка”)
                        // просмотр заявки на отгул/отпуск (SITE DB vacations)
      if (
        data.startsWith("leave:view:") ||
        data.startsWith("leaves:view:") ||
        data.startsWith("leave:open:") ||
        data.startsWith("leaves:open:") ||
        data.startsWith("leave:item:") ||
        data.startsWith("leaves:item:")
      ) {
        if (!access?.canApprove) {
          return showFromCallback(bot, q, "⛔️ Нет доступа.", kb.backHomeInline());
        }

        const parts = data.split(":");
        const id = Number(parts[2]);
        const mode = parts[4] || "all";
        const page = Math.max(0, Number(parts[5] || 0) || 0);

        if (!Number.isFinite(id)) return;

        const r = await siteDb.getVacationById(id);
        if (!r) {
          return showFromCallback(bot, q, "Не найдено.", kb.backHomeInline());
        }

        const kindH = leaveKindRu(r.type);
        const df = formatDateShort(r.start_date);
        const dt = formatDateShort(r.end_date);

        const status = String(r.status || "");
        const statusRu = leaveStatusRu(status);

        const serverName = await (async () => {
          const sid = Number(r.server_id || 0);
          if (!Number.isFinite(sid) || !sid) return "—";
          const [srv] = await siteDb.getServersByIds([sid]);
          return friendlyServerName(srv?.name || `Сервер #${sid}`);
        })();

        const text =
          `🗓 <b>${kindH} #${r.id}</b>
` +
          `Автор: <b>${escHtml(String(r.author || "—"))}</b>
` +
          `Тип: <b>${escHtml(kindH)}</b>
` +
          `Период: <b>${escHtml(df)} - ${escHtml(dt)}</b>
` +
          `Дней: <b>${Number(r.days_count || 0)}</b>
` +
          `Причина: ${escHtml(String(r.reason || ""))}
` +
          `Создано: <b>${escHtml(String(r.created_at || "").slice(0, 16).replace("T"," "))}</b>
` +
          `<b>${escHtml(statusRu)}</b>

` +
          `Сервер: <b>${escHtml(serverName)}</b>`;

        const kbv = { inline_keyboard: [] };

        if (isLeavePending(status)) {
          kbv.inline_keyboard.push([{ text: "✅ Одобрить", callback_data: `admin:approve:vacation:${r.id}:leaves:${mode}:${page}` }, { text: "❌ Отказать", callback_data: `admin:reject:vacation:${r.id}:leaves:${mode}:${page}` }]);
        }

        kbv.inline_keyboard.push([{ text: "⬅️ Назад", callback_data: `leaves:${mode}:${page}` }]);
        kbv.inline_keyboard.push([{ text: "🏠 Главная", callback_data: "nav:home" }]);

        return showFromCallback(bot, q, text, kbv);
      }



      // неизвестные callback — игнор
    } catch (e) {
      log.error("callback error", String(e?.stack || e));
    }
  });

  // сообщения: реагируем ТОЛЬКО если человек в FSM
  bot.on("message", async (msg) => {
    if (!msg || !msg.from) return;
    if (msg.text && /^\/start\b/i.test(msg.text)) return;

    try {
      const st = await fsm.get(msg.from.id);
      if (!st.state) return;
      await handleFsmInput(bot, msg, st.state, st.data || {});
    } catch (e) {
      log.error("message error", String(e?.stack || e));
    }
  });

  log.info("Bot started");
}

main().catch((e) => {
  log.error("fatal", String(e?.stack || e));
  process.exit(1);
});

