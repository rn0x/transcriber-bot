import { nowIso, startOfLocalDayIso } from '../utils/time.mjs';

const LANGUAGES = new Set(['ar', 'en']);
const FORMATS = new Set(['text', 'txt', 'json', 'sql', 'srt', 'vtt']);
export const ASR_LANGUAGES = Object.freeze([
  'auto',
  'ar',
  'en',
  'fr',
  'de',
  'it',
  'es',
  'pt',
  'el',
  'nl',
  'pl',
  'zh',
  'ja',
  'ko',
  'vi',
]);
const ASR_LANGUAGE_SET = new Set(ASR_LANGUAGES);

export function detectLanguage(from, fallback = 'ar') {
  const code = String(from?.language_code ?? '').toLowerCase();
  if (code.startsWith('ar')) return 'ar';
  if (code.startsWith('en')) return 'en';
  return fallback;
}

export function createUsersService(db, config) {
  const selectById = db.prepare('SELECT * FROM users WHERE id = ?');
  const selectByUsername = db.prepare('SELECT * FROM users WHERE lower(username) = lower(?) LIMIT 1');
  const insert = db.prepare(`
    INSERT INTO users (id, username, first_name, language, is_admin, created_at, last_seen_at, onboarded)
    VALUES (@id, @username, @first_name, @language, @is_admin, @created_at, @last_seen_at, 0)
    ON CONFLICT(id) DO UPDATE SET
      username = excluded.username,
      first_name = excluded.first_name,
      is_admin = MAX(users.is_admin, excluded.is_admin),
      last_seen_at = excluded.last_seen_at,
      -- Any update from the user means the bot is reachable again.
      blocked = 0,
      blocked_at = NULL
  `);
  const selectAdmin = db.prepare('SELECT 1 AS ok FROM admins WHERE user_id = ?');
  const insertAdmin = db.prepare('INSERT OR IGNORE INTO admins (user_id, added_by, created_at) VALUES (?, ?, ?)');
  const deleteAdmin = db.prepare('DELETE FROM admins WHERE user_id = ?');
  const updateLanguage = db.prepare('UPDATE users SET language = ? WHERE id = ?');
  const updateFormat = db.prepare('UPDATE users SET output_format = ? WHERE id = ?');
  const updateAsrLanguage = db.prepare('UPDATE users SET asr_language = ? WHERE id = ?');
  const updateBan = db.prepare('UPDATE users SET is_banned = ?, muted_until = NULL WHERE id = ?');
  const updateMute = db.prepare('UPDATE users SET muted_until = ? WHERE id = ?');
  const updateVip = db.prepare('UPDATE users SET is_vip = ? WHERE id = ?');
  const updateDaily = db.prepare('UPDATE users SET daily_minutes = ? WHERE id = ?');
  const updateFreeUsed = db.prepare('UPDATE users SET free_used = free_used + ? WHERE id = ?');
  const grantAttemptsStmt = db.prepare('UPDATE users SET bonus_attempts = bonus_attempts + ? WHERE id = ?');
  const stmtResetFreeUsed = db.prepare('UPDATE users SET free_used = 0, bonus_attempts = 0 WHERE id = ?');
  const stmtMarkOnboarded = db.prepare('UPDATE users SET onboarded = 1 WHERE id = ?');
  const stmtSetBlocked = db.prepare('UPDATE users SET blocked = ?, blocked_at = ? WHERE id = ?');
  const countNewToday = db.prepare('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?');
  const countActiveToday = db.prepare('SELECT COUNT(*) AS n FROM users WHERE last_seen_at >= ?');
  const countAll = db.prepare('SELECT COUNT(*) AS n FROM users');
  const countBanned = db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_banned = 1');
  const countBlocked = db.prepare('SELECT COUNT(*) AS n FROM users WHERE blocked = 1');
  const listRecent = db.prepare('SELECT * FROM users ORDER BY last_seen_at DESC LIMIT ?');
  const listPageStmt = db.prepare('SELECT * FROM users ORDER BY last_seen_at DESC LIMIT ? OFFSET ?');
  const search = db.prepare(`
    SELECT * FROM users
    WHERE CAST(id AS TEXT) LIKE ? OR lower(COALESCE(username, '')) LIKE ?
    ORDER BY last_seen_at DESC LIMIT 20
  `);
  const listAdminsStmt = db.prepare('SELECT user_id FROM admins');

  function ensureUser(from, { language } = {}) {
    if (!from || !Number.isInteger(from.id)) throw new Error('Invalid Telegram user');
    const existing = selectById.get(from.id);
    const isEnvAdmin = config.adminIds.includes(from.id);
    const chosenLanguage = existing?.language ?? (language && LANGUAGES.has(language) ? language : detectLanguage(from));

    insert.run({
      id: from.id,
      username: from.username ?? null,
      first_name: from.first_name ?? null,
      language: chosenLanguage,
      is_admin: isEnvAdmin ? 1 : 0,
      created_at: existing?.created_at ?? nowIso(),
      last_seen_at: nowIso(),
    });

    if (isEnvAdmin) insertAdmin.run(from.id, from.id, nowIso());
    return selectById.get(from.id);
  }

  function getUser(id) {
    return selectById.get(Number(id));
  }

  function getUserByUsername(username) {
    return selectByUsername.get(String(username).replace(/^@/, ''));
  }

  function findUser(query) {
    const raw = String(query ?? '').trim().replace(/^@/, '');
    if (/^\d+$/.test(raw)) return getUser(Number(raw));
    return getUserByUsername(raw);
  }

  function isAdmin(userOrId) {
    const id = typeof userOrId === 'object' ? Number(userOrId?.id) : Number(userOrId);
    if (!Number.isInteger(id) || id <= 0) return false;
    if (config.adminIds.includes(id)) return true;
    const user = selectById.get(id);
    if (user?.is_admin) return true;
    return Boolean(selectAdmin.get(id));
  }

  function addAdmin(userId, addedBy = null) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid user id');
    insertAdmin.run(id, addedBy, nowIso());
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(id);
  }

  function removeAdmin(userId) {
    const id = Number(userId);
    deleteAdmin.run(id);
    db.prepare('UPDATE users SET is_admin = 0 WHERE id = ?').run(id);
  }

  function setLanguage(userId, language) {
    if (!LANGUAGES.has(language)) throw new Error('Unsupported language');
    updateLanguage.run(language, userId);
  }

  function setOutputFormat(userId, format) {
    if (!FORMATS.has(format)) throw new Error('Unsupported output format');
    updateFormat.run(format, userId);
  }

  function setAsrLanguage(userId, language) {
    if (language !== null && !ASR_LANGUAGE_SET.has(language)) {
      throw new Error('Unsupported ASR language');
    }
    updateAsrLanguage.run(language, userId);
  }

  function setBanned(userId, banned) {
    updateBan.run(banned ? 1 : 0, userId);
  }

  function mute(userId, untilMs) {
    updateMute.run(untilMs, userId);
  }

  function setVip(userId, vip) {
    updateVip.run(vip ? 1 : 0, userId);
  }

  function setDailyMinutes(userId, minutes) {
    const value = minutes === null || minutes === undefined ? null : Number(minutes);
    if (value !== null && (!Number.isInteger(value) || value < 0)) throw new Error('Invalid daily minutes');
    updateDaily.run(value, userId);
  }

  function addFreeUsed(userId, amount = 1) {
    updateFreeUsed.run(amount, userId);
  }

  function resetFreeUsed(userId) {
    stmtResetFreeUsed.run(userId);
  }

  function markOnboarded(userId) {
    stmtMarkOnboarded.run(userId);
  }

  function setBlocked(userId, blocked) {
    stmtSetBlocked.run(blocked ? 1 : 0, blocked ? nowIso() : null, userId);
  }

  function grantAttempts(userId, count = 1) {
    const amount = Math.max(1, Math.min(1000, Number(count) || 1));
    grantAttemptsStmt.run(amount, userId);
  }

  function stats(now = new Date()) {
    const since = startOfLocalDayIso(now, config.timezone);
    return {
      total: countAll.get().n,
      banned: countBanned.get().n,
      blocked: countBlocked.get().n,
      newToday: countNewToday.get(since).n,
      activeToday: countActiveToday.get(since).n,
    };
  }

  function recent(limit = 10) {
    return listRecent.all(limit);
  }

  function page(offset = 0, limit = 10) {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10));
    const safeOffset = Math.max(0, Number(offset) || 0);
    return listPageStmt.all(safeLimit, safeOffset);
  }

  function searchUsers(query) {
    const like = `%${String(query).trim().replace(/^@/, '')}%`;
    return search.all(like, like);
  }

  function adminIds() {
    return [...new Set([...config.adminIds, ...listAdminsStmt.all().map((row) => row.user_id)])].sort(
      (a, b) => a - b,
    );
  }

  return {
    ensureUser,
    getUser,
    getUserByUsername,
    findUser,
    isAdmin,
    addAdmin,
    removeAdmin,
    setLanguage,
    setOutputFormat,
    setAsrLanguage,
    setBanned,
    mute,
    setVip,
    setDailyMinutes,
    addFreeUsed,
    resetFreeUsed,
    markOnboarded,
    setBlocked,
    grantAttempts,
    stats,
    recent,
    page,
    searchUsers,
    adminIds,
    languages: LANGUAGES,
    formats: FORMATS,
    asrLanguages: ASR_LANGUAGES,
  };
}
