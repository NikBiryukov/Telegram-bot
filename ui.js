// ui.js
// Управляет "якорным" сообщением меню: редактируем одно, не спамим новыми.

const logger = require('./logger');
const db = require('./db');

async function getMenuMessageId(chatId) {
  const row = await db.fetchOne(
    'SELECT menu_message_id FROM chat_ui WHERE chat_id=? LIMIT 1',
    [chatId]
  );
  return row ? row.menu_message_id : null;
}

async function setMenuMessageId(chatId, messageId) {
  // menu_message_id NOT NULL, поэтому всегда пишем реальный id
  await db.exec(
    'INSERT INTO chat_ui (chat_id, menu_message_id) VALUES (?, ?) ' +
      'ON DUPLICATE KEY UPDATE menu_message_id=VALUES(menu_message_id)',
    [chatId, messageId]
  );
}

// Пытаемся отредактировать меню-сообщение. Если его нет/не получилось — создаём новое и запоминаем.
async function show(bot, chatId, text, keyboard) {
  const opts = {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: keyboard || undefined,
  };

  const menuMsgId = await getMenuMessageId(chatId);

  if (menuMsgId) {
    try {
      await bot.editMessageText(text, {
        chat_id: chatId,
        message_id: menuMsgId,
        ...opts,
      });
      return { mode: 'edited', message_id: menuMsgId };
    } catch (e) {
      const msg = String(e?.message || e || "");

      // Telegram часто отвечает так, если текст/клава не изменились.
      // Это НЕ ошибка, новый якорь отправлять не нужно.
      if (msg.includes("message is not modified")) {
        return { mode: 'noop', message_id: menuMsgId };
      }

      logger.warn(`ui.show edit failed chat=${chatId} msg=${menuMsgId}: ${msg}`);
      // упадём на отправку нового
    }
  }

  const sent = await bot.sendMessage(chatId, text, opts);
  await setMenuMessageId(chatId, sent.message_id);
  return { mode: 'sent', message_id: sent.message_id };
}

async function showFromCallback(bot, cq, text, keyboard) {
  const chatId = cq.message.chat.id;
  return show(bot, chatId, text, keyboard);
}
module.exports = { show, showFromCallback };

