import { getTelegramErrorInfo } from '../utils/errors.mjs';
import { nowIso, sleep } from '../utils/time.mjs';

class RateGate {
  constructor(perSecond) {
    this.intervalMs = Math.ceil(1000 / Math.max(1, perSecond));
    this.nextAt = 0;
  }

  async wait() {
    const now = Date.now();
    const slot = Math.max(now, this.nextAt);
    this.nextAt = slot + this.intervalMs;
    if (slot > now) await sleep(slot - now);
  }
}

async function mapLimit(items, limit, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      await worker(items[current], current);
    }
  });
  await Promise.all(runners);
}

export function createBroadcastService({ db, api, users, i18n, logger, config }) {
  const insert = db.prepare(`
    INSERT INTO broadcasts (admin_id, source_chat_id, source_message_id, status, total, created_at, updated_at)
    VALUES (?, ?, ?, 'pending', ?, ?, ?)
  `);
  const getBroadcast = db.prepare('SELECT * FROM broadcasts WHERE id = ?');
  const getActive = db.prepare("SELECT * FROM broadcasts WHERE status IN ('pending', 'running') ORDER BY id ASC LIMIT 1");
  const updateStatus = db.prepare('UPDATE broadcasts SET status = ?, updated_at = ?, error = ? WHERE id = ?');
  const updateProgress = db.prepare(`
    UPDATE broadcasts SET sent = ?, failed = ?, cursor_user_id = ?, total = ?, updated_at = ?
    WHERE id = ?
  `);
  const finish = db.prepare(`
    UPDATE broadcasts SET status = ?, sent = ?, failed = ?, total = ?, cursor_user_id = ?, error = ?, updated_at = ?, finished_at = ?
    WHERE id = ?
  `);
  const batchUsers = db.prepare(`
    SELECT id FROM users
    WHERE id > ? AND is_banned = 0 AND blocked = 0
    ORDER BY id ASC LIMIT 200
  `);
  const countRecipients = db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_banned = 0 AND blocked = 0');
  const insertFailure = db.prepare(`
    INSERT INTO broadcast_failures (broadcast_id, user_id, error, created_at) VALUES (?, ?, ?, ?)
  `);

  const gate = new RateGate(config.broadcastRate);
  let running = false;
  let intervalTimer = null;

  function adminLanguage(adminId) {
    try {
      return users.getUser(adminId)?.language ?? 'ar';
    } catch {
      return 'ar';
    }
  }

  async function sendReport(broadcast, status, errorMessage = null) {
    const language = adminLanguage(broadcast.admin_id);
    const key = status === 'done' ? 'admin.broadcast.finished' : 'admin.broadcast.failed';
    const text = i18n.t(language, key, {
      id: broadcast.id,
      sent: broadcast.sent,
      failed: broadcast.failed,
      total: broadcast.total,
      error: errorMessage ?? '',
    });
    try {
      await api.sendMessage(broadcast.admin_id, text, { parse_mode: 'HTML' });
    } catch (error) {
      logger.warn({ err: error, broadcastId: broadcast.id }, 'failed to send broadcast report');
    }
  }

  function create(adminId, sourceChatId, sourceMessageId) {
    const active = getActive.get();
    if (active) return { broadcast: active, alreadyRunning: true };
    const total = countRecipients.get().n;
    const now = nowIso();
    const info = insert.run(adminId, sourceChatId, sourceMessageId, total, now, now);
    return { broadcast: getBroadcast.get(info.lastInsertRowid), alreadyRunning: false };
  }

  async function copyWithRetry(broadcast, userId) {
    let attempt = 0;
    while (attempt < 5) {
      attempt += 1;
      try {
        await gate.wait();
        await api.copyMessage(userId, broadcast.source_chat_id, broadcast.source_message_id);
        return { ok: true };
      } catch (error) {
        const info = getTelegramErrorInfo(error);
        if (info.code === 429) {
          const waitMs = Math.max(1000, (info.retryAfter || 1) * 1000);
          logger.warn({ broadcastId: broadcast.id, retryAfter: info.retryAfter }, 'broadcast rate limited; waiting');
          await sleep(waitMs);
          continue;
        }
        if (info.code === 403) {
          // The user blocked the bot or deleted the account: flag them so
          // future broadcasts and notifications skip them.
          users.setBlocked(userId, true);
          return { ok: false, error: info.description || 'blocked' };
        }
        if (attempt >= 5) return { ok: false, error: info.description || error.message };
        await sleep(500 * attempt);
      }
    }
    return { ok: false, error: 'retry exhausted' };
  }

  async function runBroadcast(broadcast) {
    let { sent, failed, total, cursor_user_id: cursor } = broadcast;
    total = Math.max(total, countRecipients.get().n);
    updateStatus.run('running', nowIso(), null, broadcast.id);
    logger.info({ broadcastId: broadcast.id, total }, 'broadcast started');

    while (true) {
      const current = getBroadcast.get(broadcast.id);
      if (!current || current.status === 'cancelled') {
        const cancelled = getBroadcast.get(broadcast.id) ?? { ...broadcast, sent, failed, total };
        await sendReport(cancelled, 'failed', 'cancelled');
        return;
      }
      const batch = batchUsers.all(cursor);
      if (batch.length === 0) break;
      const outcomes = [];
      await mapLimit(batch, 5, async (row) => {
        const result = await copyWithRetry(broadcast, row.id);
        outcomes.push({ userId: row.id, ...result });
      });
      for (const outcome of outcomes) {
        if (outcome.ok) sent += 1;
        else {
          failed += 1;
          insertFailure.run(broadcast.id, outcome.userId, String(outcome.error ?? ''), nowIso());
        }
      }
      cursor = batch[batch.length - 1].id;
      updateProgress.run(sent, failed, cursor, total, nowIso(), broadcast.id);
      logger.debug({ broadcastId: broadcast.id, sent, failed, cursor }, 'broadcast batch completed');
    }

    const finalTotal = countRecipients.get().n;
    const now = nowIso();
    finish.run('done', sent, failed, Math.max(total, finalTotal), cursor, null, now, now, broadcast.id);
    const final = getBroadcast.get(broadcast.id);
    await sendReport(final, 'done');
    logger.info({ broadcastId: broadcast.id, sent, failed, total: final.total }, 'broadcast finished');
  }

  async function runPending() {
    if (running) return;
    running = true;
    try {
      while (true) {
        const broadcast = getActive.get();
        if (!broadcast) break;
        await runBroadcast(broadcast);
      }
    } catch (error) {
      logger.error({ err: error }, 'broadcast runner failed');
      const active = getActive.get();
      if (active) {
        finish.run('failed', active.sent, active.failed, active.total, active.cursor_user_id, String(error.message), nowIso(), nowIso(), active.id);
        await sendReport(getBroadcast.get(active.id), 'failed', error.message);
      }
    } finally {
      running = false;
    }
  }

  function cancel(id) {
    const broadcast = getBroadcast.get(id);
    if (!broadcast) return false;
    updateStatus.run('cancelled', nowIso(), 'cancelled', id);
    return true;
  }

  function start(intervalMs = 30_000) {
    runPending().catch((error) => logger.error({ err: error }, 'initial broadcast run failed'));
    intervalTimer = setInterval(() => {
      runPending().catch((error) => logger.error({ err: error }, 'broadcast timer failed'));
    }, intervalMs);
    intervalTimer.unref?.();
    return intervalTimer;
  }

  function stop() {
    if (intervalTimer) clearInterval(intervalTimer);
    intervalTimer = null;
  }

  function get(id) {
    return getBroadcast.get(id);
  }

  async function waitForIdle(timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (running && Date.now() < deadline) {
      await sleep(200);
    }
  }

  return { create, runPending, start, stop, cancel, get, waitForIdle };
}
