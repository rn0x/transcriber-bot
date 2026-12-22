# AGENTS.md — Engineering Guide

## Purpose

A production Telegram bot that transcribes voice/audio/video locally with
`transcribe-cpp` (GGUF), persists jobs in SQLite, survives restarts, enforces
free/daily/subscription limits, and ships an in-bot admin panel and broadcast
system.

## Runtime and environment (verified)

| Item | Value |
| --- | --- |
| Node.js (development machine) | v26.10.0 (satisfies `>=24`; Docker pins `node:24-bookworm-slim`) |
| npm | 11.19.1 |
| git | 2.55.0 |
| ffmpeg / ffprobe | 9.1-full_build |
| CPU | Intel i5-12450H, 8 cores / 12 threads |
| RAM | 24 GB (≈15 GB free during checks) |
| OS | Windows (development); Linux x86_64 is the deployment target |
| Docker | 29.1.3 in WSL Ubuntu 26.04; image `transcriber-bot:local` builds and runs |

## Commands

```bash
npm ci                  # install exact dependency tree
npm run check           # node --check for every .mjs file
npm test                # unit + integration + real-ASR + soak tests
npm run test:soak       # 100-job RSS stability test only
npm run download:models # download nano Q8_0 (default)
npm run download:models -- --profile all   # nano + accuracy model
npm start               # production long polling
npm run dev             # watch mode
npm run system:info     # print auto-tuned hardware/pool configuration
```

`npm start` requires a valid `.env` and `models/cohere-transcribe-2.0-nano-Q8_0.gguf`.
The process exits with a clear fatal log if the model or ffmpeg is missing.

## File layout

```text
src/
  index.mjs                 process lifecycle, heartbeat, safe shutdown
  config.mjs                dotenv + zod validation, absolute paths
  db/index.mjs              better-sqlite3, PRAGMAs, migration runner
  db/migrations/            001-008 schema migrations (checkpoints in 008)
  bot/index.mjs             assembles services, middleware order, handlers
  bot/helpers.mjs           media extraction, callback parser, admin notifier
  bot/middlewares/          state init, dedupe, auth, rate limit, error handler
  bot/handlers/             start/settings/account, media, admin, callbacks
  bot/keyboards/            reply + inline keyboards
  services/                 users, settings, audit, quota, subscription,
                            download, media, transcribe, system-profile,
                            job-queue, jobs, format, broadcast, cleanup,
                            rate-limit, i18n, logger
  workers/asr.worker.mjs    worker_threads + transcribe-cpp, one model per worker
  utils/                    errors, text/path/time helpers
  locales/                  ar.json + en.json (all user-facing strings)
scripts/                    model download, syntax check, healthcheck
test/                       node:test suites + Telegram mock + jfk fixture
Dockerfile, docker-compose.yml, .env.example, PLAN.md, README.md
```

## Processing flow

1. Update → dedupe (`update_id`, max 1000) → ensure user → ban/mute/
   maintenance checks → rate limit.
2. Media descriptor extracted from voice/audio/video/video_note/document.
   Early size/duration rejection.
3. The user is shown a per-file language picker (Auto + 14 languages) and the
   job is created only after a choice. The pending selection is in-memory with a
   10-minute TTL and a 200-entry cap.
4. Result cache `(file_unique_id, user_id)` is checked first; a hit is sent
   without consuming quota and without creating a job or language picker.
5. Subscription gate runs only after free attempts are exhausted (unless
   admin/VIP). Membership checks are cached 10 minutes; job start forces a
   fresh check.
6. Daily quota is checked for subscribed users (and VIPs are unlimited).
7. Job row is inserted as `queued`; the bot sends one queue message, then
   starts the p-queue task (so `message_id` is always known before edits).
8. Download streams straight to `data/tmp/<jobId>` with a hard byte cap.
9. ffprobe validates magic bytes, audio stream, duration. ffmpeg converts to
   16 kHz mono s16le WAV segments of 10 minutes.
10. A reused worker thread loads the GGUF once, transcribes segments with
    `backend=cpu`, the selected language (`auto` omits the prompt),
    `transcriptStyle=clean`, `timestamps=word`, and returns text/segments/words.
    The worker is recycled after `WORKER_RECYCLE_JOBS` tasks or after timeout.
11. Timestamps are offset per segment and merged. Result is stored in the
    `results` table for 24h, delivered, then free_used/usage_daily are updated.
12. Job directory is always deleted in `finally`.

## Non-obvious decisions

- **`ctx.state` is initialized manually.** grammY (unlike Telegraf) has no
  built-in `ctx.state`; the first middleware sets `ctx.state = {}`.
- **`require_all` semantics.** A channel with `require_all=1` is mandatory.
  If at least one channel is mandatory, all mandatory channels must be joined.
  If no channel is mandatory, membership in at least one enabled channel is
  enough. Default seeded channels are mandatory.
- **One-time onboarding.** New users are inserted with `onboarded=0` and see the
  enabled subscription channels once on their first `/start`, with join links
  and a verify button; the flag is set after the message is sent so it never
  repeats. Existing users were migrated as already onboarded.
- **Verification shows per-channel status.** The subscription prompt requests
  only the channels the user has not joined, and pressing verify lists every
  channel with ✅/❌ (⚠️ on a check error).
- **Blocked users are flagged, not deleted.** A Telegram 403 (blocked bot or
  deactivated account) sets `users.blocked=1`, keeps the row and its usage
  history, skips the user in broadcasts, and does not raise an admin alert. Any
  later update from the user clears the flag.
- **Buttons are emoji-free.** Reply and inline keyboard labels avoid emoji;
  selection markers use a plain `✓`. Message bodies may still use decorative
  emoji.
- **Free attempts vs daily quota.** Free attempts limit users before the
  subscription gate; admins can grant `bonus_attempts`, so effective remaining
  is `base + bonus - free_used`. `DAILY_MINUTES` applies only to subscribed
  users; VIP and admins are unlimited. Usage is recorded for every successful
  job.
- **No charge on failure/cancel/cache hit.** `free_used` and `usage_daily` are
  updated only after successful delivery.
- **Result cache is per user.** The primary key is
  `(file_unique_id, user_id)` so one user's transcript never leaks to another.
- **Job start is separate from enqueue.** `jobs.enqueue()` returns `start()`;
  the handler sends the queued message and stores its id first.
- **Admin priority with fair mixed ordering.** Admins get job priority `-100`.
  Waiting jobs are ordered with shorter-duration preference and aging so long
  files progress and are never starved; duration comes from Telegram metadata
  and a size-based fallback only affects ordering/ETA, never validation.
  Scheduler tests and implementation live in `job-queue.mjs` and `jobs.mjs`.
- **ASR worker pools with auto-tuning.** `transcribe.mjs` keeps a pool per model
  (accurate and fast are independent so switching modes never kills an active
  worker). `system-profile.mjs` detects physical cores, cgroup CPU/RAM limits,
  free disk and model sizes, and derives pool sizes, threads per worker, prepare
  concurrency and pipeline concurrency. Extra workers scale on demand, idle
  workers shrink, OOM removes a worker, and explicit env overrides
  (`ASR_THREADS`, `ASR_ACCURATE_POOL_SIZE`, `ASR_FAST_POOL_SIZE`,
  `QUEUE_CONCURRENCY`) win. `ACCURATE_MODE_DEFAULT=true`, so the accurate model
  is the default.
- **Model routing for long files.** `long_fast_threshold_min` (default `0` =
  off) makes files longer than that many minutes use the lighter/faster model
  while shorter files use the accurate model. It is editable from the admin
  settings panel (preset buttons 0/30/60/90/120) and `/set`. When
  `accurate_mode` is off all files use the fast model regardless.
- **Fair mixed-workload scheduling.** Jobs use `FairJobQueue` (dynamic
  comparator: short jobs preferred, aging prevents starvation, admin priority
  dominant). Segments are dispatched round-robin across batches with a worker
  cap per batch, and long jobs checkpoint each completed segment in
  `job_segments` so restarts/shutdowns resume instead of re-transcribing.
- **Live ETA and queue messages.** `estimateForJob` simulates fair sharing of
  the pool using measured per-worker speed, queued audio durations and running
  progress; waiting messages refresh every `ETA_UPDATE_MS`.
- **Delivery resilience.** Telegram send/edit calls retry bounded 429/5xx/network
  errors with `retry_after`/backoff. A transcript is cached before delivery; if
  final delivery still fails, the job fails without charging quota but the
  cached result stays available so resending the file delivers it. Graceful
  shutdown requeues interrupted jobs instead of cancelling them.
- **ASR language is chosen per file.** After a media message the bot shows an
  Auto + 14-language inline picker; the chosen code is stored on the job and
  overrides the user/global default. `/settings` stores a per-user default and
  `/set asr_language auto` changes the global default. Auto mode omits the
  language prompt because the literal `"auto"` is not a valid transcribe.cpp
  language code.
- **Graceful shutdown requeues.** After a 12s drain, processing jobs are set back
  to `queued` in SQLite so the next start recovers them. On startup, every
  `processing` row is considered orphaned and requeued (single-instance queue);
  after three attempts it fails with a user notice.
- **Broadcast cursor.** Progress is stored in `broadcasts.cursor_user_id`, so a
  restart resumes exactly after the last processed user. Blocked users count as
  failed and are skipped.
- **Rate-limit callbacks are not throttled.** Chat messages are token-bucketed;
  inline button presses are user actions needed for subscription verification.
  Job creation has its own 30s bucket, but hitting it only returns a wait time
  (no violation/mute/ban). Message spam escalates: warnings, 10-minute mute
  from the 3rd violation, automatic ban at 10 violations in 24 hours.
- **Local Bot API is required for >20 MB.** The downloader uses
  `TELEGRAM_API_ROOT/file/bot<token>/<file_path>`; without a local server
  Telegram caps downloads at 20 MB.
- **Docker auto-provisions models.** `docker-entrypoint.sh` downloads missing
  GGUF files from the GitHub release (Hugging Face fallback) before dropping
  from root to UID 101 and starting Node. Models are stored in the named
  `models-data` volume (not the repo directory) so aaPanel redeploys cannot
  delete them. `AUTO_DOWNLOAD_MODELS=all|fast|false` controls this; the
  healthcheck start period is 30 minutes to allow the first download.

## Security rules (non-negotiable)

- Never hardcode tokens, API hashes, model URLs with secrets, or admin ids.
- Never use `shell: true` or shell string interpolation. All commands use
  `spawn(command, args[])`.
- Never trust callback data, MIME types, extensions, file names, or the UI.
  Every admin action re-checks the database/env admin list.
- Never place a user file outside `data/tmp/<jobId>`; use `safeChild`/`safeEdit`
  and sanitize generated document names.
- Escape every transcript before sending with `parse_mode: HTML`.
- Never expose stack traces to users; log an `errorId` and return a translated
  generic error.
- Never log the bot token, API hash, authorization headers, or file URLs that
  embed the token.
- Reject files whose magic bytes indicate executables/archives/PDFs and files
  without a decodable audio stream.
- Private-chat-only for every feature, including admin commands. Updates from
  groups, supergroups and channels are ignored before any handler or quota
  logic.

## Code conventions

- ESM `.mjs` only, no TypeScript/Babel/build step.
- 2 spaces, semicolons, single quotes, trailing commas.
- Prepared statements only; no string-built SQL except the explicitly escaped
  output `.sql` document.
- Bounded maps: dedupe 1000, rate-limit buckets 5000/5min TTL, admin pending
  states 50/10min TTL.
- Every user-facing string lives in `src/locales/{ar,en}.json`; interpolation
  is HTML-escaped by i18next (`escapeValue: true`).
- Keep services injectable (`overrides` in `createBot`) for tests.

## Testing

- `npm test` runs 81 tests: config, migrations, quotas/timezone, formatting,
  subscription cache/errors, rate-limit escalation, 100-user broadcast with 429,
  media probing and segmentation, auto-tune profile/pool scheduling/ETA,
  short-job priority, all-time/media/error statistics, paginated admin queue,
  checkpoints and delivery retry resilience, real transcribe.cpp ASR when
  `test/fixtures/jfk.wav` and the model exist, Telegram-mock bot integration,
  100-job soak, restart recovery, and locale/key consistency.
- Latest verified result: 80 passed, 1 skipped (real ASR without local model),
  0 failed.
- The ASR test skips only when the model or fixture is missing.
- Tests use `:memory:` SQLite except the WAL check.

## Known limitations

- A real end-to-end Telegram check requires a BotFather token; the integration
  suite uses a faithful mock Telegram API server.
- No GPU path is used by default; `ASR_BACKEND` can be changed but the deployment
  target is CPU.
- Broadcasts are sequential per user but parallel ×5; throughput is capped by
  `BROADCAST_RATE` (default 25/s) and Telegram's 429 responses.
- No webhook mode; the bot uses long polling, which is appropriate for a single
  instance.
