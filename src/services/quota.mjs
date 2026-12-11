import { nowIso, localDay } from '../utils/time.mjs';

export function createQuotaService(db, config, settings) {
  const selectUsage = db.prepare('SELECT seconds, jobs FROM usage_daily WHERE user_id = ? AND day = ?');
  const addUsageStmt = db.prepare(`
    INSERT INTO usage_daily (user_id, day, seconds, jobs) VALUES (?, ?, ?, 1)
    ON CONFLICT(user_id, day) DO UPDATE SET
      seconds = usage_daily.seconds + excluded.seconds,
      jobs = usage_daily.jobs + 1
  `);
  const resetUsageStmt = db.prepare('DELETE FROM usage_daily WHERE user_id = ?');
  const todayJobsStmt = db.prepare('SELECT COUNT(*) AS n FROM usage_daily WHERE day = ?');
  const todaySecondsStmt = db.prepare('SELECT COALESCE(SUM(seconds), 0) AS s FROM usage_daily WHERE day = ?');

  function currentDay(now = new Date()) {
    return localDay(now, config.timezone);
  }

  function getUsage(userId, now = new Date()) {
    const day = currentDay(now);
    const row = selectUsage.get(userId, day) ?? { seconds: 0, jobs: 0 };
    return { day, seconds: Number(row.seconds) || 0, jobs: Number(row.jobs) || 0 };
  }

  function dailyLimitSeconds(user) {
    if (!user) return 0;
    if (user.is_vip) return Number.POSITIVE_INFINITY;
    const custom = user.daily_minutes;
    const minutes = custom === null || custom === undefined ? settings.get('daily_minutes') : custom;
    return Math.max(0, Number(minutes) || 0) * 60;
  }

  /**
   * Daily quota applies to subscribed users (and VIPs). Free attempts are
   * governed by users.free_used instead, so a new user is never blocked by the
   * daily minute quota before using their free attempts.
   */
  function quotaApplies(user, { subscribed }) {
    return Boolean(subscribed || user.is_vip);
  }

  function check(user, durationSec, { subscribed }) {
    const usage = getUsage(user.id);
    const limit = dailyLimitSeconds(user);
    if (user.is_vip) {
      return { ok: true, unlimited: true, usage, limitSec: Number.POSITIVE_INFINITY, remainingSec: Number.POSITIVE_INFINITY };
    }
    if (!quotaApplies(user, { subscribed })) {
      return { ok: true, unlimited: false, usage, limitSec: null, remainingSec: null };
    }
    const remaining = Math.max(0, limit - usage.seconds);
    const requested = Math.max(0, Number(durationSec) || 0);
    return {
      ok: requested <= remaining + 0.5,
      unlimited: false,
      usage,
      limitSec: limit,
      remainingSec: remaining,
      requestedSec: requested,
    };
  }

  function addUsage(userId, seconds, now = new Date()) {
    const value = Math.max(0, Number(seconds) || 0);
    addUsageStmt.run(userId, currentDay(now), value);
  }

  function resetUsage(userId) {
    resetUsageStmt.run(userId);
  }

  function globalStats(now = new Date()) {
    const day = currentDay(now);
    return {
      day,
      jobs: todayJobsStmt.get(day).n,
      seconds: Number(todaySecondsStmt.get(day).s) || 0,
    };
  }

  function freeAttemptsRemaining(user) {
    const limit = settings.get('free_attempts') + Number(user.bonus_attempts || 0);
    return Math.max(0, limit - Number(user.free_used || 0));
  }

  function freeAttemptsExhausted(user) {
    return Number(user.free_used || 0) >= settings.get('free_attempts') + Number(user.bonus_attempts || 0);
  }

  return {
    getUsage,
    dailyLimitSeconds,
    check,
    addUsage,
    resetUsage,
    globalStats,
    currentDay,
    freeAttemptsRemaining,
    freeAttemptsExhausted,
    quotaApplies,
  };
}
