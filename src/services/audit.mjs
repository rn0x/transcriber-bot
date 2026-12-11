import { nowIso } from '../utils/time.mjs';

export function createAuditService(db, logger) {
  const insert = db.prepare(`
    INSERT INTO audit_log (actor_id, action, target, details, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const recentStmt = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?');
  const forActorStmt = db.prepare('SELECT * FROM audit_log WHERE actor_id = ? ORDER BY id DESC LIMIT ?');
  const countByAction = db.prepare(`
    SELECT action, COUNT(*) AS n FROM audit_log
    WHERE created_at >= ? GROUP BY action ORDER BY n DESC
  `);

  function record(actorId, action, target = null, details = null) {
    const detailsJson = details === null || details === undefined ? null : JSON.stringify(details);
    const info = insert.run(
      actorId === null || actorId === undefined ? null : Number(actorId),
      String(action),
      target === null || target === undefined ? null : String(target),
      detailsJson,
      nowIso(),
    );
    logger.info({ auditId: info.lastInsertRowid, actorId, action, target }, 'audit event');
    return info.lastInsertRowid;
  }

  function recent(limit = 20) {
    return recentStmt.all(Math.max(1, Math.min(200, Number(limit) || 20)));
  }

  function forActor(actorId, limit = 20) {
    return forActorStmt.all(actorId, Math.max(1, Math.min(100, Number(limit) || 20)));
  }

  function countsSince(iso) {
    return Object.fromEntries(countByAction.all(iso).map((row) => [row.action, row.n]));
  }

  return { record, recent, forActor, countsSince };
}
