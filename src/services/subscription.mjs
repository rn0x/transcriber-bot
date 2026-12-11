import { getTelegramErrorInfo } from '../utils/errors.mjs';
import { nowIso } from '../utils/time.mjs';

const MEMBER_STATUSES = new Set(['creator', 'administrator', 'member']);

export function normalizeChannelInput(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('Empty channel');
  if (/^-?\d+$/.test(raw)) {
    return { chatId: raw, username: null, inviteLink: null };
  }
  let candidate = raw;
  if (/^https?:\/\//i.test(candidate)) {
    let url;
    try {
      url = new URL(candidate);
    } catch {
      throw new Error('Invalid channel URL');
    }
    if (!/(^|\.)t\.me$/i.test(url.hostname) && !/(^|\.)telegram\.me$/i.test(url.hostname)) {
      throw new Error('Only t.me links are supported');
    }
    candidate = url.pathname.replace(/^\/+/, '');
    if (candidate.startsWith('+') || candidate.startsWith('joinchat/')) {
      return { chatId: null, username: null, inviteLink: candidate.startsWith('+') ? `https://t.me/${candidate}` : candidate };
    }
    candidate = candidate.split('/')[0];
  }
  candidate = candidate.replace(/^@/, '').replace(/\/+$/, '');
  if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(candidate)) {
    throw new Error('Invalid public channel username');
  }
  return { chatId: `@${candidate}`, username: candidate, inviteLink: `https://t.me/${candidate}` };
}

function classifyError(error) {
  const { code, description } = getTelegramErrorInfo(error);
  const lower = description.toLowerCase();
  if (code === 429) return { kind: 'transient', code, description };
  if (code === 400 && /user not found|participant_id_invalid|user_id_invalid/.test(lower)) {
    return { kind: 'not_member', code, description };
  }
  if (
    code === 400 ||
    code === 403 ||
    /chat not found|bot is not a member|not enough rights|have no rights|chat_admin_required|channel_invalid|peer_id_invalid/.test(
      lower,
    )
  ) {
    return { kind: 'configuration', code, description };
  }
  if (!code || /fetch failed|network|timeout|econn|socket|enotfound/.test(lower)) {
    return { kind: 'transient', code, description };
  }
  return { kind: 'transient', code, description };
}

export function createSubscriptionService({ db, config, settings, api, logger, notifyAdmins }) {
  const selectChannels = db.prepare('SELECT * FROM channels ORDER BY id ASC');
  const selectEnabled = db.prepare('SELECT * FROM channels WHERE enabled = 1 ORDER BY id ASC');
  const insertChannel = db.prepare(`
    INSERT INTO channels (chat_id, username, title, invite_link, enabled, require_all, created_at)
    VALUES (@chat_id, @username, @title, @invite_link, 1, @require_all, @created_at)
    ON CONFLICT(chat_id) DO UPDATE SET
      username = COALESCE(excluded.username, channels.username),
      invite_link = COALESCE(excluded.invite_link, channels.invite_link)
  `);
  const insertChannelById = db.prepare(`
    INSERT INTO channels (chat_id, username, title, invite_link, enabled, require_all, created_at)
    VALUES (?, ?, ?, ?, 1, ?, ?)
  `);
  const deleteChannel = db.prepare('DELETE FROM channels WHERE id = ?');
  const toggleChannel = db.prepare('UPDATE channels SET enabled = ? WHERE id = ?');
  const setRequireAll = db.prepare('UPDATE channels SET require_all = ? WHERE id = ?');
  const setChannelError = db.prepare('UPDATE channels SET last_error = ?, last_checked_at = ? WHERE id = ?');
  const getCache = db.prepare('SELECT * FROM subscription_cache WHERE user_id = ? AND channel_id = ?');
  const upsertCache = db.prepare(`
    INSERT INTO subscription_cache (user_id, channel_id, ok, error, checked_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, channel_id) DO UPDATE SET
      ok = excluded.ok, error = excluded.error, checked_at = excluded.checked_at
  `);
  const clearCache = db.prepare('DELETE FROM subscription_cache WHERE user_id = ?');
  const cleanCache = db.prepare('DELETE FROM subscription_cache WHERE checked_at < ?');

  const lastNotified = new Map();
  const NOTIFY_INTERVAL_MS = 60 * 60 * 1000;

  function listChannels({ enabledOnly = false } = {}) {
    return (enabledOnly ? selectEnabled : selectChannels).all();
  }

  function ensureDefaultChannels() {
    const now = nowIso();
    const defaults = config.defaultChannels ?? [];
    if (defaults.length === 0) return;
    const existing = db.prepare('SELECT COUNT(*) AS n FROM channels').get().n;
    if (existing > 0) return;
    const tx = db.transaction(() => {
      for (const channel of defaults) {
        insertChannel.run({
          chat_id: channel.chatId,
          username: channel.username ?? null,
          title: channel.title ?? channel.username ?? null,
          invite_link: channel.inviteLink ?? null,
          require_all: 1,
          created_at: now,
        });
      }
    });
    tx();
    logger.info({ count: defaults.length }, 'seeded default subscription channels');
  }

  function addChannel(rawInput, { inviteLink = null, requireAll = true, title = null } = {}) {
    const normalized = normalizeChannelInput(rawInput);
    const existing = normalized.chatId
      ? db.prepare('SELECT * FROM channels WHERE chat_id = ?').get(normalized.chatId)
      : null;
    if (existing) {
      if (inviteLink) {
        db.prepare('UPDATE channels SET invite_link = ? WHERE id = ?').run(inviteLink, existing.id);
      }
      return { ...existing, alreadyExists: true };
    }
    if (!normalized.chatId) {
      // Private invite links cannot be queried with getChatMember; a numeric id is required.
      throw new Error('Private invite links require the numeric channel id (for example -1001234567890)');
    }
    const now = nowIso();
    const info = insertChannelById.run(
      normalized.chatId,
      normalized.username,
      title ?? normalized.username,
      inviteLink ?? normalized.inviteLink,
      requireAll ? 1 : 0,
      now,
    );
    return db.prepare('SELECT * FROM channels WHERE id = ?').get(info.lastInsertRowid);
  }

  function removeChannel(id) {
    const channel = db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
    deleteChannel.run(id);
    return channel;
  }

  function setEnabled(id, enabled) {
    toggleChannel.run(enabled ? 1 : 0, id);
  }

  function setRequireAllById(id, required) {
    setRequireAll.run(required ? 1 : 0, id);
  }

  function markError(id, error) {
    setChannelError.run(error ? String(error).slice(0, 500) : null, nowIso(), id);
  }

  function channelLink(channel) {
    if (channel.invite_link) return channel.invite_link;
    if (channel.username) return `https://t.me/${channel.username}`;
    if (/^-?\d+$/.test(channel.chat_id)) return `https://t.me/c/${String(channel.chat_id).replace(/^-100/, '')}`;
    return null;
  }

  async function notifyConfigError(channel, errorInfo) {
    const key = `${channel.id}:${errorInfo.description}`;
    const last = lastNotified.get(key) ?? 0;
    if (Date.now() - last < NOTIFY_INTERVAL_MS) return;
    if (lastNotified.size > 200) {
      const oldest = lastNotified.keys().next().value;
      if (oldest !== undefined) lastNotified.delete(oldest);
    }
    lastNotified.set(key, Date.now());
    logger.error(
      { channelId: channel.id, chatId: channel.chat_id, errorCode: errorInfo.code, description: errorInfo.description },
      'subscription channel configuration error',
    );
    if (notifyAdmins) {
      await notifyAdmins('adminAlerts.channelCheckFailed', {
        channel: channel.title || channel.chat_id,
        error: errorInfo.description || `HTTP ${errorInfo.code}`,
      }).catch((error) => logger.warn({ err: error }, 'failed to notify admins about channel error'));
    }
  }

  async function checkChannel(userId, channel, { force }) {
    const cached = getCache.get(userId, channel.id);
    const now = Date.now();
    if (!force && cached && now - Number(cached.checked_at) < config.subscriptionCacheTtlMs) {
      return {
        channel,
        ok: Boolean(cached.ok),
        cached: true,
        unavailable: false,
        error: cached.error,
      };
    }

    try {
      const member = await api.getChatMember(channel.chat_id, userId);
      const status = String(member?.status ?? '');
      const ok = MEMBER_STATUSES.has(status);
      upsertCache.run(userId, channel.id, ok ? 1 : 0, null, now);
      setChannelError.run(null, nowIso(), channel.id);
      return { channel, ok, cached: false, unavailable: false, status };
    } catch (error) {
      const info = classifyError(error);
      if (info.kind === 'not_member') {
        upsertCache.run(userId, channel.id, 0, null, now);
        return { channel, ok: false, cached: false, unavailable: false };
      }
      if (info.kind === 'configuration') {
        setChannelError.run(info.description || `HTTP ${info.code}`, nowIso(), channel.id);
        await notifyConfigError(channel, info);
        return { channel, ok: false, cached: false, unavailable: true, configurationError: true, errorInfo: info };
      }
      logger.warn(
        { channelId: channel.id, errorCode: info.code, description: info.description },
        'subscription check temporarily unavailable',
      );
      return { channel, ok: false, cached: false, unavailable: true, configurationError: false, errorInfo: info };
    }
  }

  /**
   * Check the user's access to all enabled subscription channels.
   *
   * A channel with require_all=1 is mandatory. If no channel is mandatory,
   * membership in at least one enabled channel is enough.
   */
  async function check(userId, { force = false } = {}) {
    const channels = listChannels({ enabledOnly: true });
    if (channels.length === 0) {
      return {
        ok: false,
        noChannels: true,
        missing: [],
        optionalMissing: [],
        requiredMissing: [],
        unavailable: false,
        failOpen: false,
        channels: [],
      };
    }

    const results = [];
    for (const channel of channels) {
      results.push(await checkChannel(userId, channel, { force }));
    }

    const joined = results.filter((result) => result.ok);
    const missing = results.filter((result) => !result.ok && !result.unavailable);
    const unavailable = results.filter((result) => result.unavailable);
    const required = results.filter((result) => Boolean(result.channel.require_all));
    const requiredMissing = required.filter((result) => !result.ok && !result.unavailable);
    const optionalMissing = missing.filter((result) => !result.channel.require_all);

    let ok;
    if (required.length > 0) {
      ok = requiredMissing.length === 0;
    } else {
      ok = joined.length > 0;
    }

    const hasUnavailable = unavailable.length > 0;
    const failOpen = hasUnavailable && (settings.get('fail_open') || config.subscriptionFailOpen);
    if (ok && hasUnavailable && required.length > 0) {
      // An unavailable mandatory channel is allowed only under fail-open.
      ok = failOpen;
    } else if (!ok && hasUnavailable && failOpen) {
      ok = true;
    }

    return {
      ok,
      noChannels: false,
      missing: missing.map((result) => result.channel),
      optionalMissing: optionalMissing.map((result) => result.channel),
      requiredMissing: requiredMissing.map((result) => result.channel),
      unavailable: hasUnavailable,
      failOpen: Boolean(failOpen && hasUnavailable),
      configurationError: unavailable.some((result) => result.configurationError),
      channels: results.map((result) => ({
        id: result.channel.id,
        title: result.channel.title,
        chatId: result.channel.chat_id,
        link: channelLink(result.channel),
        ok: result.ok,
        unavailable: result.unavailable,
      })),
    };
  }

  function clearUserCache(userId) {
    clearCache.run(userId);
  }

  function cleanExpiredCache() {
    cleanCache.run(Date.now() - config.subscriptionCacheTtlMs * 2);
  }

  return {
    listChannels,
    ensureDefaultChannels,
    addChannel,
    removeChannel,
    setEnabled,
    setRequireAll: setRequireAllById,
    markError,
    channelLink,
    check,
    clearUserCache,
    cleanExpiredCache,
  };
}
