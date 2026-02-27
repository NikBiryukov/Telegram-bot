// rules_remote.js
// Подкачка правил с https://mcskill.ru/rules без доступа к БД сайта.
//
// Важно:
// - Не ходим на сайт на каждый клик пользователя. Используем кэш.
// - Кэш можно обновить вручную админом (/rules_update) или кнопкой.
// - Если сайт недоступен/верстка поменялась — бот продолжит работать на последнем кэше,
//   либо на фоллбэке из rules_catalog.js.

const fs = require('fs');
const path = require('path');

// В проекте сейчас нет внешних зависимостей для HTTP/HTML.
// Добавляем axios+cheerio (см. package.json). Если не установлены — будет фоллбэк.
let axios = null;
let cheerio = null;
try {
  // eslint-disable-next-line global-require
  axios = require('axios');
  // eslint-disable-next-line global-require
  cheerio = require('cheerio');
} catch (_) {
  // ignore
}

const { RULE_CATEGORIES } = require('./rules_catalog');

const RULES_URL = 'https://mcskill.ru/rules';
const CACHE_PATH = path.join(__dirname, 'rules_cache.json');

function normalizeText(s) {
  return String(s || '')
    .replace(/\u00A0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function safeReadJson(p) {
  try {
    if (!fs.existsSync(p)) return null;
    const raw = fs.readFileSync(p, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function safeWriteJson(p, obj) {
  try {
    fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

function fallbackFromStaticCatalog() {
  // Приводим RULE_CATEGORIES к формату:
  // [{ id: '3', name: '💬 Чат', points: { '3.1': '...', ... } }]
  const rc = RULE_CATEGORIES;
  const out = [];

  if (rc && typeof rc === 'object' && !Array.isArray(rc)) {
    for (const [rawName, pts] of Object.entries(rc)) {
      const nameStr = String(rawName || '').trim();

      // Пытаемся вытащить номер категории из "3. Блокировки"
      const m = nameStr.match(/^(?:\D+\s*)?(\d+)\./);
      const id = m ? String(m[1]) : null;

      // Заголовок без "N."
      const title = normalizeText(nameStr.replace(/^(?:\D+\s*)?\d+\.\s*/, '')) || nameStr;

      const dict = {};
      if (Array.isArray(pts)) {
        for (const p of pts) dict[String(p)] = '';
      } else if (pts && typeof pts === 'object') {
        for (const [k, v] of Object.entries(pts)) dict[String(k)] = String(v || '');
      }

      const finalTitle = (id && CATEGORY_ALIASES[id]) ? CATEGORY_ALIASES[id] : title;
      out.push({
        id: id || '0',
        name: withEmoji(id || '0', finalTitle),
        points: dict,
      });
    }
  }

  out.sort((a, b) => Number(a.id) - Number(b.id));

  return out.length ? out : [{ id: '0', name: '📜 Правила', points: {} }];
}


const CATEGORY_ALIASES = {
  '4': 'Чат',
  '5': 'Регион и постройки',
  '11': 'Другое',
  '19': 'Старший модераторский состав',
  '20': 'Общие положения',
  '21': 'Профиль пользователя',
  '22': 'Создание и оформление тем',
  '23': 'Общение на форуме',
};

function withEmoji(catId, title) {
  const idNum = Number(catId);

  // Иконки под тематику разделов
  const map = {
    1: '👤',    // аккаунт
    2: '💎',    // ценности/имущество
    3: '🛡️',   // блокировки
    4: '💬',    // чат
    5: '🏗️',   // регион/постройки
    6: '⚔️',   // PVP
    7: '🎭',    // несправедливые преимущества
    8: '📣',    // дезинформация
    9: '💰',    // экономика
    10: '🎉',   // ивенты
    11: '🧩',   // другое
    12: '🧰',   // правила Mod
    13: '🧰',   // правила TrueMod
    14: '🎨',   // Creative
    15: '🧑‍💼', // Admin
    16: '⭐',    // Sponsor
    17: '📌',   // общие положения (персонал)
    18: '🧑‍⚖️', // младший мод состав
    19: '🧑‍⚖️', // старший мод состав
    20: '📜',   // форум: общие положения
    21: '🪪',   // форум: профиль пользователя
    22: '📝',   // форум: создание тем
    23: '💭',   // форум: общение
  };

  const emo = map[idNum] || '📜';
  // В UI не показываем номер категории — только название.
  return `${emo} ${title}`.trim();
}

function parseRulesFromHtml(html) {
  if (!cheerio) return null;
  const $ = cheerio.load(html);

  // Самый вероятный контейнер контента
  const root =
    ($('main').first().length && $('main').first()) ||
    ($('article').first().length && $('article').first()) ||
    ($('.content').first().length && $('.content').first()) ||
    $('body');

  const blocks = [];
  root.find('h1,h2,h3,p,li').each((_, el) => {
    const tag = (el.tagName || '').toLowerCase();
    const txt = normalizeText($(el).text() || '');
    if (!txt) return;
    blocks.push({ tag, txt });
  });

  const catRe = /^(\d+)\.\s+(.+)$/;        // "3. Блокировки"
  const itemRe = /^(\d+)\.(\d+)\s+(.+)$/;  // "3.1 Текст..."

  const categories = []; // { id, title, items: { '3.1': {id,text} } }
  let current = null;

  for (const b of blocks) {
    // Категория — обычно заголовок
    const mCat = b.txt.match(catRe);
    if (mCat && (b.tag === 'h2' || b.tag === 'h3')) {
      const id = mCat[1];
      let title = mCat[2].trim();
      if (CATEGORY_ALIASES[id]) title = CATEGORY_ALIASES[id];
      current = { id, title, items: {} };
      categories.push(current);
      continue;
    }

    const mItem = b.txt.match(itemRe);
    if (mItem) {
      const catId = mItem[1];
      const itemId = `${mItem[1]}.${mItem[2]}`;
      const firstLine = mItem[3].trim();

      if (!current || current.id !== catId) {
        let found = categories.find((c) => c.id === catId);
        if (!found) {
          found = { id: catId, title: CATEGORY_ALIASES[catId] || `Раздел ${catId}`, items: {} };
          categories.push(found);
        }
        current = found;
      }

      current.items[itemId] = { id: itemId, text: firstLine };
      continue;
    }

    // Продолжение последнего пункта
    if (current) {
      const keys = Object.keys(current.items);
      const lastKey = keys[keys.length - 1];
      if (lastKey && !catRe.test(b.txt) && !itemRe.test(b.txt)) {
        const prev = current.items[lastKey].text || '';
        current.items[lastKey].text = normalizeText(prev ? `${prev}\n${b.txt}` : b.txt);
      }
    }
  }

  const out = categories
    .filter((c) => Object.keys(c.items).length)
    .map((c) => {
      const points = {};
      const items = Object.values(c.items).sort((a, b) => {
        const [a1, a2] = a.id.split('.').map(Number);
        const [b1, b2] = b.id.split('.').map(Number);
        return a1 - b1 || a2 - b2;
      });
      for (const it of items) points[it.id] = it.text;
      return { id: String(c.id), name: withEmoji(c.id, c.title), points };
    })
    .sort((a, b) => Number(a.id) - Number(b.id));

  return out;
}


function normalizeCatalog(categories) {
  if (!Array.isArray(categories)) return [];

  return categories
    .map((c) => {
      const obj = { ...c };

      // 1) id
      if (!obj.id) {
        const m = String(obj.name || '').match(/^(?:\D+\s*)?(\d+)\./);
        if (m) obj.id = String(m[1]);
      }
      if (!obj.id) obj.id = '0';

      // 2) title from name (убираем "N." и эмодзи)
      let title = String(obj.name || '').trim();
      title = title.replace(/^\p{Extended_Pictographic}+\s*/u, '');
      title = title.replace(/^\d+\.\s*/, '').trim();

      if (CATEGORY_ALIASES[obj.id]) title = CATEGORY_ALIASES[obj.id];

      obj.name = withEmoji(obj.id, title);
      return obj;
    })
    .sort((a, b) => Number(a.id) - Number(b.id));
}

async function fetchRulesHtml() {
  if (!axios) throw new Error('axios/cheerio не установлены');
  const res = await axios.get(RULES_URL, {
    timeout: 15000,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
      'Accept-Language': 'ru,en;q=0.9',
      Accept: 'text/html,application/xhtml+xml',
    },
  });
  return String(res.data || '');
}

async function updateCache() {
  const html = await fetchRulesHtml();
  const parsed = parseRulesFromHtml(html);
  if (!parsed || !parsed.length) throw new Error('не удалось распарсить правила (верстка изменилась?)');

  const payload = {
    source: RULES_URL,
    updated_at: new Date().toISOString(),
    categories: parsed,
  };
  safeWriteJson(CACHE_PATH, payload);
  return payload;
}

async function getCatalog() {
  const cached = safeReadJson(CACHE_PATH);
  if (cached && Array.isArray(cached.categories) && cached.categories.length) {
    return normalizeCatalog(cached.categories);
  }
  // если нет кэша — пробуем скачать
  try {
    const payload = await updateCache();
    return normalizeCatalog(payload.categories);
  } catch (_) {
    // фоллбэк
    return normalizeCatalog(fallbackFromStaticCatalog());
  }
}

function getCacheMeta() {
  const cached = safeReadJson(CACHE_PATH);
  if (!cached) return null;
  return {
    source: cached.source || RULES_URL,
    updated_at: cached.updated_at || null,
  };
}

module.exports = {
  RULES_URL,
  CACHE_PATH,
  getCatalog,
  updateCache,
  getCacheMeta,
};
