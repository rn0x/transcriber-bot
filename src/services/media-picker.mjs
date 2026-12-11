import { randomBytes } from 'node:crypto';

export function createMediaPicker({ ttlMs = 10 * 60 * 1000, max = 200, logger } = {}) {
  const items = new Map();
  let timer = null;

  function prune(now = Date.now()) {
    for (const [token, item] of items) {
      if (item.expiresAt <= now) items.delete(token);
    }
    while (items.size > max) {
      const oldest = items.keys().next().value;
      if (oldest === undefined) break;
      items.delete(oldest);
    }
  }

  function put(userId, data) {
    prune();
    const token = randomBytes(8).toString('hex');
    items.set(token, {
      ...data,
      userId,
      createdAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
    });
    return token;
  }

  function take(token, userId) {
    prune();
    const item = items.get(token);
    if (!item) return { ok: false, reason: 'expired' };
    if (Number(item.userId) !== Number(userId)) return { ok: false, reason: 'not_owner' };
    items.delete(token);
    return { ok: true, item };
  }

  function start() {
    timer = setInterval(() => prune(), 60_000);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    items.clear();
  }

  return {
    put,
    take,
    start,
    stop,
    get size() {
      return items.size;
    },
  };
}
