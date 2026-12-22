import fs from 'node:fs/promises';
import path from 'node:path';
import { dirAge, listDirs, removeDir } from '../utils/paths.mjs';
import { nowIso } from '../utils/time.mjs';
import { logMemory } from './logger.mjs';

export function createCleanupService({ db, config, logger, subscription, rateLimiter }) {
  const activeJobs = db.prepare("SELECT id FROM jobs WHERE status IN ('queued', 'processing')");
  const deleteExpiredResults = db.prepare('DELETE FROM results WHERE expires_at < ?');
  const deleteOrphanedSegments = db.prepare(`
    DELETE FROM job_segments
    WHERE created_at < ?
      AND job_id NOT IN (SELECT id FROM jobs WHERE status IN ('queued', 'processing'))
  `);
  const deleteOldRateViolations = db.prepare('DELETE FROM rate_violations WHERE created_at < ?');
  const deleteOldAudit = db.prepare('DELETE FROM audit_log WHERE created_at < ?');
  let tempTimer = null;
  let memoryTimer = null;
  let running = false;

  async function cleanupNow() {
    if (running) return { skipped: true };
    running = true;
    const started = Date.now();
    const stats = { dirs: 0, results: 0, violations: 0 };
    try {
      const active = new Set(activeJobs.all().map((row) => row.id));
      const dirs = await listDirs(config.tmpDir);
      for (const dir of dirs) {
        const name = path.basename(dir);
        if (active.has(name)) continue;
        if ((await dirAge(dir)) > config.tmpMaxAgeMs) {
          await removeDir(dir);
          stats.dirs += 1;
        }
      }

      stats.results = deleteExpiredResults.run(nowIso()).changes;
      deleteOrphanedSegments.run(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
      stats.violations = deleteOldRateViolations.run(
        new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
      ).changes;
      stats.audit = deleteOldAudit.run(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString()).changes;
      subscription.cleanExpiredCache();
      rateLimiter.cleanup();

      // Remove stale heartbeat-adjacent temp files, but never follow symlinks.
      const entries = await fs.readdir(config.tmpDir).catch(() => []);
      for (const entry of entries) {
        if (!entry.endsWith('.part')) continue;
        const full = path.join(config.tmpDir, entry);
        if ((await dirAge(full)) > config.tmpMaxAgeMs) {
          await fs.rm(full, { force: true }).catch(() => {});
        }
      }
      logger.debug({ ...stats, ms: Date.now() - started }, 'cleanup completed');
    } catch (error) {
      logger.error({ err: error }, 'cleanup failed');
    } finally {
      running = false;
    }
    return stats;
  }

  function start() {
    tempTimer = setInterval(() => {
      cleanupNow().catch((error) => logger.error({ err: error }, 'cleanup timer failed'));
    }, 10 * 60 * 1000);
    tempTimer.unref?.();

    memoryTimer = setInterval(() => logMemory(logger), 5 * 60 * 1000);
    memoryTimer.unref?.();
  }

  function stop() {
    if (tempTimer) clearInterval(tempTimer);
    if (memoryTimer) clearInterval(memoryTimer);
    tempTimer = null;
    memoryTimer = null;
  }

  return { cleanupNow, start, stop };
}
