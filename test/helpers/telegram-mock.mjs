import fs from 'node:fs';
import http from 'node:http';

export async function createTelegramMock({ token, botUser, filePath, fileBuffer }) {
  const calls = [];
  const messages = [];
  const memberships = new Map();
  const forcedErrors = new Map();
  const sendMessageErrors = new Map();
  let nextMessageId = 1000;
  let server;
  let port;

  function botMessage(chatId, extra = {}) {
    return {
      message_id: nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: 'private' },
      from: botUser,
      ...extra,
    };
  }

  function json(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  }

  function ok(res, result) {
    json(res, 200, { ok: true, result });
  }

  function fail(res, code, description, parameters = undefined) {
    json(res, 200, { ok: false, error_code: code, description, parameters });
  }

  const methodHandlers = {
    getMe: (_body, res) => ok(res, botUser),
    setMyCommands: (_body, res) => ok(res, true),
    sendMessage: (_body, res) => {
      const chatId = Number(_body.chat_id);
      const forced = sendMessageErrors.get(chatId);
      if (forced) {
        fail(res, forced.code, forced.description);
        return;
      }
      const message = botMessage(chatId, { text: _body.text, reply_markup: _body.reply_markup });
      messages.push(message);
      ok(res, message);
    },
    editMessageText: (body, res) => {
      const message = botMessage(Number(body.chat_id), {
        message_id: Number(body.message_id),
        text: body.text,
        reply_markup: body.reply_markup,
      });
      messages.push(message);
      ok(res, message);
    },
    sendDocument: (body, res) => {
      const message = botMessage(Number(body.chat_id), {
        document: { file_id: `doc-${nextMessageId}`, file_unique_id: `docu-${nextMessageId}` },
        caption: body.caption,
      });
      messages.push(message);
      ok(res, message);
    },
    copyMessage: (body, res) => {
      ok(res, botMessage(Number(body.chat_id), { text: 'copied' }));
    },
    answerCallbackQuery: (_body, res) => ok(res, true),
    getChatMember: (body, res) => {
      const key = `${body.chat_id}:${body.user_id}`;
      const forced = forcedErrors.get(key);
      if (forced) {
        fail(res, forced.code, forced.description);
        return;
      }
      const status = memberships.get(key) ?? 'left';
      ok(res, { status, user: { id: Number(body.user_id), is_bot: false, first_name: 'U' } });
    },
    getFile: (body, res) => {
      ok(res, {
        file_id: body.file_id,
        file_unique_id: 'unique-file',
        file_size: fileBuffer.length,
        file_path: 'voice/sample.oga',
      });
    },
    deleteMessage: (_body, res) => ok(res, true),
  };

  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.startsWith('/file/')) {
      res.writeHead(200, { 'content-type': 'audio/ogg', 'content-length': fileBuffer.length });
      res.end(fileBuffer);
      return;
    }
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    if (!match) {
      res.writeHead(404).end('not found');
      return;
    }
    if (match[1] !== token) {
      res.writeHead(401).end('unauthorized');
      return;
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      calls.push({ method: match[2], body, at: Date.now() });
      const handler = methodHandlers[match[2]];
      if (!handler) {
        ok(res, true);
        return;
      }
      handler(body, res);
    });
  });

  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve();
    });
  });

  return {
    apiRoot: `http://127.0.0.1:${port}`,
    calls,
    messages,
    memberships,
    forcedErrors,
    setMembership(chatId, userId, status) {
      memberships.set(`${chatId}:${userId}`, status);
    },
    setForcedError(chatId, userId, code, description) {
      forcedErrors.set(`${chatId}:${userId}`, { code, description });
    },
    setSendMessageError(chatId, code, description) {
      sendMessageErrors.set(Number(chatId), { code, description });
    },
    waitFor(predicate, { timeoutMs = 15_000, intervalMs = 25 } = {}) {
      const started = Date.now();
      return new Promise((resolve, reject) => {
        const timer = setInterval(() => {
          const found = calls.find(predicate);
          if (found) {
            clearInterval(timer);
            resolve(found);
          } else if (Date.now() - started > timeoutMs) {
            clearInterval(timer);
            reject(new Error('Timed out waiting for Telegram call'));
          }
        }, intervalMs);
      });
    },
    callsOf(method) {
      return calls.filter((call) => call.method === method);
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export function readFixture(file) {
  return fs.readFileSync(file);
}
