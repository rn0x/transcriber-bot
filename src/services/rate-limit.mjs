import { nowIso } from '../utils/time.mjs';

const WINDOW_MS = 60_000;
const MESSAGE_MIN_INTERVAL_MS = 2_000;
const MESSAGE_MAX_PER_MINUTE = 10;
const JOB_MIN_INTERVAL_MS = 30_000;
const VIOLATION_WINDOW_HOURS = 24;
const MUTE_MS = 10 * 60 * 1000;
const BAN_AFTER = 10;

export function createRateLimiter({ db, users, audit, config, logger }) {
  const buckets = new Map();
  const MAX_BUCKETS = 5000;
  const insertViolation = db.prepare('INSERT INTO rate_violations (user_id, kind, created_at) VALUES (?, ?, ?)');
  const countViolations = db.prepare('SELECT COUNT(*) AS n FROM rate_violations WHERE user_id = ? AND created_at >= ?');
  const deleteOld = db.prepare('DELETE FROM rate_violations WHERE created_at < ?');
  let lastCleanup = Date.now();

  function pruneBucket(times, now) {
    const cutoff = now - WINDOW_MS;
    while (times.length > 0 && times[0] < cutoff) times.shift();
    return times;
  }

  function getBucket(userId, kind, now) {
    const key = `${userId}:${kind}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      if (buckets.size >= MAX_BUCKETS) {
        // Evict the oldest insertion; Map preserves insertion order.
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
      bucket = [];
      buckets.set(key, bucket);
    }
    return pruneBucket(bucket, now);
  }

  function cleanup(now = Date.now()) {
    if (now - lastCleanup < 5 * 60_000) return;
    lastCleanup = now;
    const cutoff = now - WINDOW_MS;
    for (const [key, times] of buckets) {
      pruneBucket(times, now);
      if (times.length === 0) buckets.delete(key);
    }
    deleteOld.run(new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString());
  }

  function recordViolation(userId, kind) {
    insertViolation.run(userId, kind, nowIso());
    const since = new Date(Date.now() - VIOLATION_WINDOW_HOURS * 60 * 60 * 1000).toISOString();
    const count = countViolations.get(userId, since).n;
    let action = 'warn';
    if (count >= BAN_AFTER) {
      users.setBanned(userId, true);
      action = 'ban';
      audit.record(userId, 'rate_limit_ban', String(userId), { kind, count });
      logger.warn({ userId, kind, count }, 'auto-banned after repeated rate-limit violations');
    } else if (count >= 3) {
      const until = Date.now() + MUTE_MS;
      users.mute(userId, until);
      action = 'mute';
      audit.record(userId, 'rate_limit_mute', String(userId), { kind, count, until });
      logger.warn({ userId, kind, count, until }, 'muted after rate-limit violations');
    } else {
      audit.record(userId, 'rate_limit_warning', String(userId), { kind, count });
    }
    return { action, count };
  }

  function checkKind(userId, kind, minIntervalMs, maxPerWindow, { countViolation = true } = {}) {
    if (users.isAdmin(userId)) return { allowed: true, admin: true };
    const now = Date.now();
    cleanup(now);
    const times = getBucket(userId, kind, now);
    const sinceLast = times.length > 0 ? now - times[times.length - 1] : Number.POSITIVE_INFINITY;
    const tooFast = sinceLast < minIntervalMs;
    const tooMany = times.length >= maxPerWindow;
    if (tooFast || tooMany) {
      const reason = tooMany ? 'too_many' : 'too_fast';
      const retryAfterMs = tooMany
        ? Math.max(0, WINDOW_MS - (now - times[0]))
        : Math.max(0, minIntervalMs - sinceLast);
      if (!countViolation) {
        return { allowed: false, reason, kind, retryAfterMs, action: 'wait' };
      }
      const violation = recordViolation(userId, kind);
      return { allowed: false, reason, kind, retryAfterMs, ...violation };
    }
    times.push(now);
    return { allowed: true, remaining: Math.max(0, maxPerWindow - times.length) };
  }

  function checkMessage(userId) {
    return checkKind(userId, 'message', MESSAGE_MIN_INTERVAL_MS, MESSAGE_MAX_PER_MINUTE);
  }

  function checkJob(userId) {
    // Pacing a second file is normal behavior, not abuse: wait without a
    // violation, mute, or ban.
    return checkKind(userId, 'job', JOB_MIN_INTERVAL_MS, Number.MAX_SAFE_INTEGER, {
      countViolation: false,
    });
  }

  function isMuted(user) {
    return Boolean(user?.muted_until && Number(user.muted_until) > Date.now());
  }

  function stats() {
    return { buckets: buckets.size };
  }

  return { checkMessage, checkJob, isMuted, cleanup, stats };
}
