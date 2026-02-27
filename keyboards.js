// keyboards.js
// Inline keyboards (перенос из app/keyboards.py)

function mainMenuInline(isAdmin = false, isPlayer = false) {
  // Для игроков (role=player) — ограниченный доступ: только профиль/покупки.
  if (isPlayer) {
    return {
      inline_keyboard: [
        [{ text: '👤 Профиль', callback_data: 'menu:profile' }],
      ],
    };
  }

  return {
    inline_keyboard: [
      [
        { text: '👤 Профиль', callback_data: 'menu:profile' },
        { text: '📜 Правила', callback_data: 'menu:rules' },
      ],
      [
        { text: '🧩 Задачи', callback_data: 'menu:tasks' },
        { text: '⚡ Sparkcheck', callback_data: 'menu:spark' },
      ],
      [
        { text: '📝 Отчёты', callback_data: 'menu:reports' },
        { text: 'ℹ️ Информация', callback_data: 'menu:info' },
      ],
      [{ text: '🗓 Отгулы', callback_data: 'menu:leaves' }],
    ],
  };
}


function backHomeInline() {
  return { inline_keyboard: [[{ text: '🏠 Главная', callback_data: 'nav:home' }]] };
}

function profileServersInline(servers) {
  const rows = [];
  let row = [];
  for (const s of servers || []) {
    row.push({ text: String(s.name), callback_data: `profile:server:${s.id}` });
    if (row.length === 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}

function profileViewInline(serverId) {
  return {
    inline_keyboard: [
      [{ text: '🧾 История покупок', callback_data: `profile:purchases:${serverId}` }],
      [{ text: '🛒 Магазин', callback_data: `shop:list:${serverId}:0` }],
      [{ text: '🏠 Главная', callback_data: 'nav:home' }],
    ],
  };
}

function shopListInline(serverId, page = 0, hasPrev = false, hasNext = false, items = [], filterType = 'all', affordable = false) {
  // Упрощённый вид: без постоянной сетки фильтров (она вынесена в отдельный экран).
  const rows = [];
  const aff = affordable ? '1' : '0';

  const nav = [];
  if (hasPrev) nav.push({ text: '⬅️', callback_data: `shop:list:${serverId}:${page - 1}:${filterType}:${aff}` });
  if (hasNext) nav.push({ text: '➡️', callback_data: `shop:list:${serverId}:${page + 1}:${filterType}:${aff}` });
  if (nav.length) rows.push(nav);

  for (const it of items || []) {
    rows.push([{ text: String(it?.name || `#${it?.id}`), callback_data: `shop:item:${serverId}:${it.id}` }]);
  }

  rows.push([{ text: '⚙️ Фильтры', callback_data: `shop:filters:${serverId}:${page}:${filterType}:${aff}` }]);
  rows.push([{ text: '⬅️ Назад', callback_data: `profile:server:${serverId}` }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}

function shopFiltersInline(serverId, returnPage = 0, filterType = 'all', affordable = false) {
  const rows = [];
  const aff = affordable ? '1' : '0';
  const mk = (t) => `shop:list:${serverId}:0:${t}:${aff}`;

  rows.push([
    { text: filterType === 'all' ? '✅ Все' : 'Все', callback_data: mk('all') },
    { text: filterType === 'roles' ? '✅ Привилегии' : 'Привилегии', callback_data: mk('roles') },
  ]);
  rows.push([
    { text: filterType === 'cases' ? '✅ Кейсы' : 'Кейсы', callback_data: mk('cases') },
    { text: filterType === 'item' ? '✅ Предметы' : 'Предметы', callback_data: mk('item') },
  ]);
  rows.push([
    { text: filterType === 'other' ? '✅ Другое' : 'Другое', callback_data: mk('other') },
    { text: filterType === 'emo' ? '✅ Эмы' : 'Эмы', callback_data: mk('emo') },
  ]);
  rows.push([
    { text: filterType === 'skill' ? '✅ Навыки' : 'Навыки', callback_data: mk('skill') },
    { text: affordable ? '✅ По балансу' : '💰 По балансу', callback_data: `shop:list:${serverId}:0:${filterType}:${affordable ? '0' : '1'}` },
  ]);

  rows.push([{ text: '⬅️ Назад к товарам', callback_data: `shop:list:${serverId}:${returnPage}:${filterType}:${aff}` }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}


function shopItemInline(serverId, itemId, itemType = '', terms = [], qty = 1) {
  const t = String(itemType || '').trim();
  const rows = [];

  // Эмы и навыки пока отключены в боте (покупка только на сайте).
  if (t === 'emo' || t === 'skill') {
    rows.push([{ text: '🚫 Пока отключено, покупайте на сайте', callback_data: 'shop:disabled' }]);

  } else if (t === 'cases') {
    const n = Math.max(1, Math.min(100, Number(qty) || 1));

    // Количество
    rows.push([
      { text: '➖', callback_data: `shop:caseqty:${serverId}:${itemId}:dec` },
      { text: `Количество: ${n}`, callback_data: 'noop' },
      { text: '➕', callback_data: `shop:caseqty:${serverId}:${itemId}:inc` },
    ]);

    // Быстрые пресеты
    rows.push([
      { text: 'x1', callback_data: `shop:caseqty:${serverId}:${itemId}:set:1` },
      { text: 'x5', callback_data: `shop:caseqty:${serverId}:${itemId}:set:5` },
      { text: 'x10', callback_data: `shop:caseqty:${serverId}:${itemId}:set:10` },
    ]);

    rows.push([{ text: `✅ Купить x${n}`, callback_data: `shop:buyqty:${serverId}:${itemId}:${n}` }]);

  } else if (t === 'item_exchange') {
    // "Совершенный Обменник" — даём выбрать количество
    const n = Math.max(1, Math.min(100, Number(qty) || 1));

    rows.push([
      { text: '➖', callback_data: `shop:exqty:${serverId}:${itemId}:dec` },
      { text: `Количество: ${n}`, callback_data: 'noop' },
      { text: '➕', callback_data: `shop:exqty:${serverId}:${itemId}:inc` },
    ]);

    rows.push([
      { text: 'x1', callback_data: `shop:exqty:${serverId}:${itemId}:set:1` },
      { text: 'x5', callback_data: `shop:exqty:${serverId}:${itemId}:set:5` },
      { text: 'x10', callback_data: `shop:exqty:${serverId}:${itemId}:set:10` },
    ]);

    rows.push([{ text: `✅ Купить x${n}`, callback_data: `shop:buyexqty:${serverId}:${itemId}:${n}` }]);

  } else if (t === 'roles' && Array.isArray(terms) && terms.length) {
    // Выбор срока
    for (const x of terms) {
      const term = String(x?.term || '').trim();
      if (!term) continue;
      const label = term === 'month' ? 'Месяц' : term === 'year' ? 'Год' : term === 'forever' ? 'Навсегда' : term;
      rows.push([{ text: `✅ Купить (${label})`, callback_data: `shop:buy:${serverId}:${itemId}:${term}` }]);
    }
  } else {
    rows.push([{ text: '✅ Купить', callback_data: `shop:buy:${serverId}:${itemId}` }]);
  }

  rows.push([{ text: '⬅️ Назад', callback_data: `shop:list:${serverId}:0:all:0` }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}


function shopConfirmInline(serverId, itemId, term = '') {
  const t = String(term || '').trim();
  const suffix = t ? `:${t}` : '';
  return {
    inline_keyboard: [
      [{ text: '✅ Подтвердить покупку', callback_data: `shop:buy_yes:${serverId}:${itemId}${suffix}` }],
      [{ text: '❌ Отмена', callback_data: `shop:item:${serverId}:${itemId}` }],
      [{ text: '🏠 Главная', callback_data: 'nav:home' }],
    ],
  };
}


function profilePurchasesInline(serverId, page = 0, hasPrev = false, hasNext = false) {
  const rows = [];
  const nav = [];
  if (hasPrev) nav.push({ text: '⬅️', callback_data: `profile:purchases:${serverId}:${page - 1}` });
  if (hasNext) nav.push({ text: '➡️', callback_data: `profile:purchases:${serverId}:${page + 1}` });
  if (nav.length) rows.push(nav);

  rows.push([{ text: '⬅️ Назад', callback_data: `profile:server:${serverId}` }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}


function tasksMenuInline() {
  return {
    inline_keyboard: [
      [
        { text: '📌 Мои задачи', callback_data: 'tasks:mine' },
        { text: '🗂 Все задачи', callback_data: 'tasks:all' },
      ],
      [{ text: '🏠 Главная', callback_data: 'nav:home' }],
    ],
  };
}

function rulesCategoriesInline(categories, backCb = 'rules:cats') {
  const rows = [];
  for (let i = 0; i < (categories || []).length; i++) {
    const c = categories[i];
    const text = typeof c === 'string' ? c : String(c?.text ?? c?.name ?? '');
    const idx = typeof c === 'object' && c !== null && Number.isFinite(Number(c.idx)) ? Number(c.idx) : i;
    rows.push([{ text, callback_data: `rules:cat:${idx}` }]);
  }
  rows.push([{ text: '⬅️ Назад', callback_data: backCb }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}

function rulesPointsInline(points) {
  const rows = [];
  let row = [];
  for (const p of points || []) {
    row.push({ text: String(p), callback_data: `rules:point:${p}` });
    if (row.length === 3) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  rows.push([{ text: '⬅️ К категориям', callback_data: 'rules:cats' }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}

function infoMenuInline() {
  return {
    inline_keyboard: [
      [{ text: '📌 Политика работы', callback_data: 'info:cat:work' }],
      [{ text: '🤝 Политика лояльности', callback_data: 'info:cat:loyalty' }],
      [{ text: '🧑‍🎓 Команды стажёра', callback_data: 'info:cat:intern' }],
      [{ text: '🧩 Команды помощника', callback_data: 'info:cat:helper' }],
      [{ text: '🛡 Команды модератора', callback_data: 'info:cat:mod' }],
      [{ text: '🏠 Главная', callback_data: 'nav:home' }],
    ],
  };
}

function guidesActionsInline() {
  return {
    inline_keyboard: [
      [{ text: '➕ Создать гайд', callback_data: 'guide:create' }],
      [{ text: '⬅️ Назад', callback_data: 'menu:info' }],
      [{ text: '🏠 Главная', callback_data: 'nav:home' }],
    ],
  };
}

function kbViewInline(kbId, backCb, canDelete) {
  const rows = [];

  if (canDelete) {
    rows.push([{ text: '🗑 Удалить', callback_data: `kb:delete:${kbId}` }]);
  }

  rows.push([{ text: '⬅️ Назад', callback_data: backCb }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);

  return { inline_keyboard: rows };
}


function kbDeleteConfirmInline(kid, backCb) {
  return {
    inline_keyboard: [
      [{ text: '✅ Да, удалить', callback_data: `kb:del_yes:${kid}` }],
      [{ text: '❌ Отмена', callback_data: backCb }],
      [{ text: '🏠 Главная', callback_data: 'nav:home' }],
    ],
  };
}

function kbViewPagedInline(prevId, nextId, backCb, canDelete, kid) {
  const rows = [];
  const nav = [];
  if (prevId) nav.push({ text: '⬅️ Предыдущая', callback_data: `kb:open:${prevId}` });
  if (nextId) nav.push({ text: 'Следующая ➡️', callback_data: `kb:open:${nextId}` });
  if (nav.length) rows.push(nav);
  if (canDelete) rows.push([{ text: '🗑 Удалить', callback_data: `kb:del:${kid}` }]);
  rows.push([{ text: '⬅️ Назад', callback_data: backCb }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}

function reportsMenuInline(canManage = false) {
  const rows = [];
  if (canManage) rows.push([{ text: '📋 Все отчёты', callback_data: 'reports:admin' }]);
  rows.push([{ text: '➕ Создать отчёт', callback_data: 'reports:new' }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}

function reportTypeInline() {
  return {
    inline_keyboard: [
      [{ text: '🎫 Тикет', callback_data: 'reports:type:ticket' }],
      [{ text: '🗣 Форум', callback_data: 'reports:type:forum' }],
      [{ text: '❌ Отмена', callback_data: 'reports:cancel' }],
    ],
  };
}

function reportConfirmInline() {
  return {
    inline_keyboard: [
      [{ text: '✅ Отправить', callback_data: 'reports:send' }],
      [{ text: '❌ Отмена', callback_data: 'reports:cancel' }],
    ],
  };
}

function leaveTypeInline() {
  return {
    inline_keyboard: [
      [{ text: '🟩 Отгул (1–3 дня)', callback_data: 'leave:type:dayoff' }],
      [{ text: '🟦 Отпуск (3+ дней)', callback_data: 'leave:type:vacation' }],
      [{ text: '❌ Отмена', callback_data: 'leave:cancel' }],
    ],
  };
}

function leaveConfirmInline() {
  return {
    inline_keyboard: [
      [{ text: '✅ Отправить', callback_data: 'leave:send' }],
      [{ text: '❌ Отмена', callback_data: 'leave:cancel' }],
    ],
  };
}

function leavesMenuInline(canManage = false) {
  const rows = [];
  if (canManage) {
    rows.push([{ text: '🟢 Активные отгулы', callback_data: 'leaves:active' }]);
    rows.push([{ text: '📋 Все отгулы', callback_data: 'leaves:all' }]);
  }
  rows.push([{ text: '➕ Новая заявка', callback_data: 'leave:new' }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}

function leavesListInline(items, backCb) {
  const rows = [];
  for (const [lid, title] of items || []) {
    rows.push([{ text: String(title), callback_data: `leaves:view:${lid}` }]);
  }
  rows.push([{ text: '⬅️ Назад', callback_data: backCb }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}


function rulesRootInline() {
  return {
    inline_keyboard: [
      [{ text: 'ПРАВИЛА ИГРОКОВ С ПРИВИЛЕГИЯМИ', callback_data: 'rules:group:priv' }],
      [{ text: 'ПРАВИЛА МОДЕРАТОРСКОГО ПЕРСОНАЛА', callback_data: 'rules:group:staff' }],
      [{ text: 'ПРАВИЛА ФОРУМА', callback_data: 'rules:group:forum' }],
      [{ text: '📚 Остальные правила', callback_data: 'rules:cats:rest' }],
      [{ text: '🏠 Главная', callback_data: 'nav:home' }],
    ],
  };
}

function rulesGroupHeaderInline(title, categories, backCb = 'rules:cats') {
  const rows = [];
  rows.push([{ text: `⬅️ ${title}`, callback_data: backCb }]);
  // categories expected to be array of {text, idx}
  for (const c of categories || []) {
    rows.push([{ text: c.text, callback_data: `rules:cat:${c.idx}` }]);
  }
  rows.push([{ text: '⬅️ К разделам', callback_data: backCb }]);
  rows.push([{ text: '🏠 Главная', callback_data: 'nav:home' }]);
  return { inline_keyboard: rows };
}

module.exports = {
  mainMenuInline,
  backHomeInline,
  profileServersInline,
  profileViewInline,
  shopListInline,
  shopFiltersInline,
  shopItemInline,
  shopConfirmInline,
  profilePurchasesInline,
  tasksMenuInline,
  rulesCategoriesInline,
  rulesPointsInline,
  infoMenuInline,
  guidesActionsInline,
  kbViewInline,
  kbDeleteConfirmInline,
  kbViewPagedInline,
  reportsMenuInline,
  reportTypeInline,
  reportConfirmInline,
  leaveTypeInline,
  leaveConfirmInline,
  leavesMenuInline,
  leavesListInline,
  rulesRootInline,
  rulesGroupHeaderInline
};
