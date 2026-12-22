import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { getConfig } from './config.mjs';
import { openDatabase, closeDatabase } from './db/index.mjs';
import { createLogger } from './services/logger.mjs';
import { createI18n } from './services/i18n.mjs';
import { createBot } from './bot/index.mjs';
import { ensureDir } from './utils/paths.mjs';
import { nowIso } from './utils/time.mjs';

async function commandAvailable(command, args = ['-version']) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(false);
    }, 5000);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

async function writeHeartbeat(filePath, payload) {
  const directory = path.dirname(filePath);
  await ensureDir(directory);
  const temp = `${filePath}.${process.pid}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(payload), 'utf8');
  await fsp.rename(temp, filePath);
}

async function main() {
  const config = getConfig();
  await ensureDir(path.dirname(config.dbPath));
  await ensureDir(config.tmpDir);
  const logger = createLogger(config);
  logger.info(
    {
      node: process.version,
      platform: process.platform,
      timezone: config.timezone,
      queueConcurrency:
        config.queueConcurrency > 0
          ? config.queueConcurrency
          : config.runtimeProfile?.tuning?.pipelineConcurrency,
      model: path.basename(config.asrModelPath),
      accurateModel: path.basename(config.asrAccurateModelPath),
      autoTune: config.runtimeProfile?.tuning,
      detected: config.runtimeProfile?.detected,
    },
    'starting transcription bot',
  );

  if (!fs.existsSync(config.asrModelPath)) {
    logger.fatal({ modelPath: config.asrModelPath }, 'ASR model file is missing; run npm run download:models');
    process.exitCode = 1;
    return;
  }
  if (!(await commandAvailable(config.ffmpegPath)) || !(await commandAvailable(config.ffprobePath))) {
    logger.fatal('ffmpeg and ffprobe must be installed and available on PATH');
    process.exitCode = 1;
    return;
  }

  const db = openDatabase(config.dbPath);
  logger.info({ dbPath: config.dbPath }, 'database opened');
  const i18n = await createI18n({ logger });
  const { bot, shutdown } = await createBot({ config, db, logger, i18n });

  const startedAt = nowIso();
  const heartbeat = () =>
    writeHeartbeat(config.heartbeatFile, {
      pid: process.pid,
      startedAt,
      updatedAt: nowIso(),
      status: 'running',
    }).catch((error) => logger.warn({ err: error }, 'heartbeat write failed'));

  await heartbeat();
  const heartbeatTimer = setInterval(heartbeat, 30_000);
  heartbeatTimer.unref?.();

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutdown requested');
    const force = setTimeout(() => {
      logger.error('graceful shutdown timed out; forcing exit');
      process.exit(1);
    }, (config.jobDrainMs ?? 12_000) + 10_000);
    force.unref?.();
    try {
      await bot.stop().catch((error) => logger.warn({ err: error }, 'bot.stop failed'));
      await shutdown({ timeoutMs: config.jobDrainMs ?? 12_000 });
      await writeHeartbeat(config.heartbeatFile, { pid: process.pid, startedAt, updatedAt: nowIso(), status: 'stopped' });
    } catch (error) {
      logger.error({ err: error }, 'shutdown error');
    } finally {
      clearInterval(heartbeatTimer);
      closeDatabase(db);
      clearTimeout(force);
      logger.info('shutdown complete');
      process.exit(0);
    }
  };

  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('unhandledRejection', (error) => logger.error({ err: error }, 'unhandled rejection'));
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'uncaught exception');
    stop('uncaughtException');
  });

  logger.info({ botId: bot.botInfo?.id, username: bot.botInfo?.username }, 'bot connected');
  await bot.start({
    allowed_updates: ['message', 'callback_query'],
    onStart: (info) => logger.info({ username: info.username }, 'long polling started'),
  });
  if (!stopping) await stop('bot-stopped');
}

main().catch((error) => {
  // The logger may not exist yet (invalid .env); stderr is acceptable here.
  console.error('Fatal startup error:', error.message);
  process.exit(1);
});
