import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase, migrate } from '../src/db/index.mjs';

test('migrations create all tables, indexes and foreign keys', () => {
  const db = openDatabase(':memory:');
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  for (const table of [
    'users',
    'admins',
    'channels',
    'jobs',
    'usage_daily',
    'results',
    'settings',
    'audit_log',
    'subscription_cache',
    'broadcasts',
    'broadcast_failures',
    'rate_violations',
    'job_segments',
    'schema_migrations',
  ]) {
    assert.ok(tables.includes(table), `missing table ${table}`);
  }
  assert.ok(['wal', 'memory'].includes(db.pragma('journal_mode', { simple: true })));
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  assert.equal(db.pragma('busy_timeout', { simple: true }), 5000);
  const indexes = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name);
  assert.ok(indexes.includes('idx_jobs_status_updated'));
  assert.ok(indexes.includes('idx_users_username'));
  const migrations = db.prepare('SELECT version FROM schema_migrations').all();
  assert.equal(migrations.length, 9);
  const userColumns = db.prepare('PRAGMA table_info(users)').all().map((column) => column.name);
  assert.ok(userColumns.includes('bonus_attempts'));
  assert.ok(userColumns.includes('asr_language'));
  assert.ok(userColumns.includes('onboarded'));
  assert.ok(userColumns.includes('blocked'));
  const jobColumns = db.prepare('PRAGMA table_info(jobs)').all().map((column) => column.name);
  assert.ok(jobColumns.includes('asr_language'));
  assert.ok(jobColumns.includes('media_kind'));
  const resultColumns = db.prepare('PRAGMA table_info(results)').all().map((column) => column.name);
  assert.ok(resultColumns.includes('asr_language'));
  const segmentColumns = db.prepare('PRAGMA table_info(job_segments)').all().map((column) => column.name);
  assert.ok(segmentColumns.includes('payload_json'));
  db.close();
});

test('migration is idempotent', () => {
  const db = openDatabase(':memory:');
  migrate(db);
  migrate(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n, 9);
  db.close();
});

test('foreign keys are enforced', () => {
  const db = openDatabase(':memory:');
  assert.throws(() => {
    db.prepare(
      "INSERT INTO jobs (id, user_id, chat_id, status, output_format, created_at, updated_at) VALUES ('j', 999, 1, 'queued', 'text', 'x', 'x')",
    ).run();
  }, /FOREIGN KEY/);
  db.close();
});

test('file databases enable WAL mode', async () => {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const directory = path.resolve('test/.tmp/db');
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, 'wal-check.db');
  await fs.rm(file, { force: true });
  await fs.rm(`${file}-wal`, { force: true });
  await fs.rm(`${file}-shm`, { force: true });
  const db = openDatabase(file);
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');
  db.close();
  await fs.rm(file, { force: true });
  await fs.rm(`${file}-wal`, { force: true });
  await fs.rm(`${file}-shm`, { force: true });
});
