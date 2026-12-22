# PLAN.md — Telegram Audio/Video Transcription Bot

## 1. Verified environment (Phase 0)

| Check | Result |
| --- | --- |
| `node -v` | v26.10.0 (>= 24; Docker uses Node 24 LTS) |
| `npm -v` | 11.19.1 |
| `git --version` | 2.55.0 |
| `ffmpeg -version` | 9.1-full_build |
| `ffprobe -version` | 9.1-full_build |
| CPU | 8 cores / 12 threads |
| RAM | 24 GB total / ≈15 GB free |
| Model | `cohere-transcribe-2.0-nano-Q8_0.gguf` (503 MB actual) loaded and tested |
| Accurate model | `cohere-transcribe-2.0-Q4_K_M.gguf` (1.34 GB) loaded and tested: 11s JFK, 4.56×, RSS 1.5 GB |
| Model distribution | GitHub Release `models-v1` with both GGUF assets and SHA-256 checksums; `npm run download:models -- --source github` |
| ASR smoke test | 11-second JFK WAV → correct text, 22 word timestamps, ≈10.8× realtime |
| 30-minute ASR test | 3×600s segments → 3,600 words, 57 segments in 171s (10.55×), RSS 694 MB |
| Docker image | `transcriber-bot:local` built with Docker 29.1.3 (WSL Ubuntu 26.04); both models load on Linux CPU; nano inference produced the JFK text in 2.6s |
| Docker model bootstrap | Entrypoint auto-downloads missing GGUF files into the `models-data` volume on first start (`AUTO_DOWNLOAD_MODELS=all`), verifies SHA-256, then drops to UID 101 |

Package versions were read from the npm registry and official docs before use:
grammY 1.48, better-sqlite3 13.2, transcribe-cpp 0.6.0, p-queue 10, pino 10.4,
zod 4.6, i18next 27.2. transcribe-cpp API was verified against
`node_modules/transcribe-cpp/dist/index.d.ts` and the official Cohere-v2 model
docs (16 kHz mono PCM, `transcriptStyle`, `timestamps`, 14 languages).

## 2. Final file tree

```text
.
├── .dockerignore
├── .editorconfig
├── .env.example
├── .gitignore
├── AGENTS.md
├── Dockerfile
├── PLAN.md
├── README.md
├── docker-compose.yml
├── package.json / package-lock.json
├── models/ (gitignored; GGUF files)
├── data/ (gitignored; SQLite, tmp, logs, heartbeat)
├── scripts/
│   ├── check-syntax.mjs
│   ├── download-models.mjs
│   └── healthcheck.mjs
├── src/
│   ├── index.mjs
│   ├── config.mjs
│   ├── db/index.mjs + db/migrations/001_init.sql
│   ├── bot/
│   │   ├── index.mjs
│   │   ├── helpers.mjs
│   │   ├── middlewares/{auth,dedupe,rate-limit,error-handler}.mjs
│   │   ├── handlers/{start,transcribe,admin,callbacks}.mjs
│   │   └── keyboards/index.mjs
│   ├── services/
│   │   ├── users.mjs, settings.mjs, audit.mjs, quota.mjs
│   │   ├── subscription.mjs, download.mjs, media.mjs
│   │   ├── transcribe.mjs, jobs.mjs, format.mjs
│   │   ├── broadcast.mjs, cleanup.mjs, rate-limit.mjs
│   │   ├── i18n.mjs, logger.mjs
│   ├── workers/asr.worker.mjs
│   ├── utils/{errors,text,paths,time}.mjs
│   └── locales/{ar,en}.json
└── test/
    ├── *.test.mjs
    ├── fixtures/jfk.wav
    └── helpers/telegram-mock.mjs
```

## 3. Database schema

- `users`: id PK, username, first_name, language (`ar|en`), is_admin,
  is_banned, free_used, bonus_attempts, is_vip, daily_minutes (nullable
  override), output_format, asr_language (nullable per-user default),
  muted_until, created_at, last_seen_at. Indexes: username, last_seen, banned.
- `admins`: user_id PK, added_by, created_at. Union with `ADMIN_IDS`.
- `channels`: id PK, chat_id UNIQUE, username, title, invite_link, enabled,
  require_all, last_error, last_checked_at, created_at. Index: enabled.
- `jobs`: id (UUID) PK, user_id FK, chat_id, message_id, status
  (`queued|processing|done|failed|cancelled`), stage, file_unique_id, file_id,
  file_name, mime_type, size_bytes, duration_sec, output_format, asr_language,
  progress, priority, attempts, error_code, error_detail, cancel_requested,
  cache_hit, model, speed, created_at, updated_at, started_at, finished_at.
  Indexes: (user_id,status), (status,updated_at), file_unique_id, created_at.
- `usage_daily`: (user_id, day) PK, seconds, jobs. Index: day.
- `results`: (file_unique_id, user_id) PK, job_id, payload_json, created_at,
  expires_at. Indexes: expires_at, job_id.
- `settings`: key PK, value, updated_at.
- `audit_log`: id PK, actor_id, action, target, details, created_at.
- `subscription_cache`: (user_id, channel_id) PK, ok, error, checked_at.
- `broadcasts`: id, admin_id, source_chat_id, source_message_id, status, total,
  sent, failed, cursor_user_id, error, created_at, updated_at, finished_at.
- `broadcast_failures`: id, broadcast_id FK, user_id, error, created_at.
- `rate_violations`: id, user_id, kind, created_at.
- `schema_migrations`: version PK, applied_at.

PRAGMAs: `journal_mode=WAL`, `synchronous=NORMAL`, `foreign_keys=ON`,
`busy_timeout=5000`, `temp_store=MEMORY`, `mmap_size=128MB`.

## 4. End-to-end flow

1. Deduplicate `update_id`; upsert user; check ban/mute/maintenance/rate limit.
2. Extract media descriptor; reject size/duration early.
3. Serve 24h per-user result cache if present (no quota).
4. Subscription gate when free attempts are exhausted; cached 10 min, forced at
   job start.
5. Daily quota check for subscribers; VIP/admin unlimited.
6. Insert `jobs` row, send queue message with position/estimate, start p-queue.
7. Stream download → ffprobe → WAV 16 kHz mono segments (10 min).
8. Worker thread loads transcribe.cpp model once and transcribes each segment
   with word timestamps. Recycle after 20 tasks.
9. Merge timestamps, build txt/json/sql/text/srt/vtt, store result 24h, deliver.
10. Charge free_used/usage_daily only on success, mark done, delete job files.

## 5. Failure matrix

| Failure | Handling |
| --- | --- |
| Queue full / duplicate / one active job | Clear localized rejection; no quota |
| File too large / too long / no audio / corrupt | Reject before processing; no charge |
| Telegram download error/429/network | Job fails with error id; no charge; retry by user |
| ffmpeg/ffprobe failure | Job fails with translated error; no charge |
| Bot not admin in subscription channel | Channel error stored, admins notified once/hour, user sees unavailable or gate per fail-open |
| Subscription check 429/network | Cached/fail-open policy; no quota deducted |
| Daily quota insufficient | Reject with used/remaining; no job |
| ASR model missing / OOM / timeout | Worker terminated, job failed, admins notified; no charge |
| Worker crash | Pending segment rejected, worker respawns next task |
| Process restart | Every `processing` row is orphaned and requeued at startup; attempts>3 fails with a user notice |
| User cancels | Abort controller, files removed, no charge |
| Broadcast 429 | Honor `retry_after`, retry up to 5 attempts, cursor persisted |
| Shutdown | Stop polling, drain 12s, requeue leftovers, close DB within 15s |

## 6. Test plan and actual results

`npm test` (Node's built-in runner, 64 tests, sequential):

- Config validation, invalid token/timezone, defaults.
- SQLite migrations, WAL for file DB, foreign keys, idempotency.
- Timezone day boundary (`Asia/Riyadh`) and local-midnight ISO calculation.
- Free attempts, daily quota, VIP unlimited, custom quota, reset.
- Formatting: TXT numbering, JSON shape, SQL escaping (`O'Brien`), SRT/VTT,
  text splitting on sentence boundaries, HTML escaping, path traversal names.
- Subscription: defaults, accepted statuses, 10-min cache, force refresh,
  configuration error notification, fail-open, user-not-found classification,
  `require_all` semantics.
- Rate limit: warning → mute → auto-ban, admin bypass, job 30s limit.
- Broadcast: 100 users, one 403 failure, one 429 retry, resume from cursor.
- Media: ffprobe validation, magic-byte rejection, 30-minute input → three
  10-minute WAV segments with correct offsets, zero-length rejection.
- Real ASR: JFK fixture through transcribe.cpp worker, text + 22 words.
- Telegram mock integration: voice → transcript + one free attempt; cache hit;
  subscription gate + “I checked”; duplicate protection; rate-limit ban; admin
  authorization; forged callback rejection; maintenance mode; invalid callback.
- Soak: 100 sequential jobs, queue drained, RSS growth 9.4 MB (final
  process RSS 90 MB).
- Restart recovery: stale processing job requeued and completed.

Actual final result: **64/64 pass, 0 fail**; `node --check` passes 54 files.

## 7. Acceptance criteria mapping

1. `npm ci && npm start` after model download and `.env` — implemented; fatal
   checks for token/model/ffmpeg. A live startup smoke test against a mock
   Telegram API opened the DB, seeded two channels, connected as `mock_bot`,
   started long polling and wrote a running heartbeat.
2. Voice → text + one attempt — integration test passes.
3. Five attempts → subscription gate with both channels — integration test.
4. Non-member blocked; member + “I checked” allowed — integration test.
5. Bot not channel admin → clear user message + admin alert, no crash —
   subscription unit test + localizer.
6. Subscribed user over daily quota → rejection with remaining — quota test.
7. 30-minute file → three segments; TXT/JSON/SQL/text formatter tests — media +
   formatter tests.
8. 20 rapid messages → rate limiter, no crash/quota — rate-limit tests.
9. Restart during job → recovery — soak/recovery test.
10. Broadcast 100 users + 429 + resume — broadcast tests.
11. 100-job soak → stable RSS — soak test.
12. Security: traversal name, wrong magic, forged callback, non-admin command —
    unit + integration tests.
13. `node --check` + `npm test` — pass.

A live Telegram token is the only external requirement for a real device test;
the included mock server exercises the exact Bot API methods.

## 8. Deployment estimate (Linux, 16 GB, no GPU)

- nano Q8_0: ≈0.65–0.97 GB RSS, ≈8–11× realtime on a modern 8-core CPU.
  30-minute audio ≈ 3–4 minutes wall time; 3-hour max ≈ 20–25 minutes.
- Accuracy mode (2B Q4_K_M): ≈1.5–1.8 GB RSS and ≈3–4× slower than nano.
- Node + SQLite + ffmpeg ≈ 150–250 MB baseline; worker heap cap 1.5 GB.
- Disk: model 0.5–1.4 GB, plus up to 3 hours of WAV ≈ 350 MB per active job;
  cleanup removes it immediately after completion.
- Concurrency 1 by default. With 16 GB RAM, 2 concurrent nano jobs are safe
  (≈2–3 GB) if CPU has enough cores; keep 1 for predictable latency.
- Local Bot API adds a second container and a persistent volume
  (`/var/lib/telegram-bot-api`) for the 2 GB download limit.

## 9. Risks / open points

- Without a local Bot API server Telegram limits downloads to 20 MB.
- transcribe-cpp Linux prebuilt expects a Vulkan loader (`libvulkan1`) even
  when using the CPU backend; the Dockerfile installs it.
- `require_all` semantics were ambiguous; documented and tested as “mandatory
  channel” flags (see AGENTS.md).
- Automatic ban after ten rate-limit violations requires ten violations in
  24h; each mute blocks further messages for 10 minutes, so the ban can take
  several mute cycles. This is intentional to avoid punishing a single burst.
- No webhook/multi-instance support; use one bot instance (SQLite + queue are
  process-local apart from the DB).

## 10. v2 upgrades delivered

- Auto-tuned ASR worker pools (`system-profile.mjs`, `transcribe.mjs`) with
  cgroup-aware CPU/RAM/disk detection, accurate Q4_K_M default, independent
  accurate/fast pools, on-demand workers, idle shrink, OOM worker removal and
  segment parallel scheduling with checkpoints (`008_job_checkpoints.sql`).
- Fair mixed-workload queue (`job-queue.mjs`): short jobs preferred, aging
  prevents starvation, prepare concurrency semaphore, adaptive pipeline.
- Live queue ETA based on measured worker speed + simulated fair sharing;
  queued messages refresh periodically; progress includes ETA.
- Resilience: Telegram retry/backoff with `retry_after`, cached transcript kept
  when final delivery fails (no charge), graceful shutdown requeues and resumes.
- Admin `/system` panel, updated locales, `.env.example`, compose grace period,
  and `npm run system:info`.
- Verification: `npm run check` OK; `npm test` 75 tests, 74 pass, 1 skipped
  (real ASR model absent on this dev host), 0 fail.
