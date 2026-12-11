import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import pino from 'pino';

class RotatingFileStream extends Writable {
  constructor(filePath, maxBytes, maxFiles) {
    super({ decodeStrings: true });
    this.filePath = filePath;
    this.maxBytes = maxBytes;
    this.maxFiles = maxFiles;
    this.size = 0;
    this.stream = null;
    this.openStream();
  }

  openStream() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    try {
      this.size = fs.statSync(this.filePath).size;
    } catch {
      this.size = 0;
    }
    this.stream = fs.createWriteStream(this.filePath, { flags: 'a' });
    this.stream.on('error', (error) => this.destroy(error));
  }

  rotate() {
    if (this.stream) {
      this.stream.end();
      this.stream = null;
    }
    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      const source = index === 1 ? this.filePath : `${this.filePath}.${index - 1}`;
      const target = `${this.filePath}.${index}`;
      try {
        fs.renameSync(source, target);
      } catch {
        // Missing older files are expected on first rotations.
      }
    }
    try {
      fs.rmSync(`${this.filePath}.${this.maxFiles}`, { force: true });
    } catch {
      // Best effort pruning.
    }
    this.size = 0;
    this.openStream();
  }

  _write(chunk, _encoding, callback) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.size + buffer.length > this.maxBytes && this.size > 0) {
      try {
        this.rotate();
      } catch (error) {
        callback(error);
        return;
      }
    }
    this.size += buffer.length;
    this.stream.write(buffer, (error) => callback(error ?? null));
  }

  _final(callback) {
    if (!this.stream) return callback();
    this.stream.end(() => callback());
  }

  _destroy(error, callback) {
    if (this.stream) {
      this.stream.destroy();
      this.stream = null;
    }
    callback(error);
  }
}

export function createLogger(config) {
  const options = {
    level: config.logLevel,
    base: { pid: process.pid, app: 'transcriber-bot' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'token',
        'botToken',
        'BOT_TOKEN',
        '*.token',
        '*.botToken',
        'headers.authorization',
        'req.headers.authorization',
        'apiToken',
      ],
      censor: '[redacted]',
    },
    serializers: {
      err: pino.stdSerializers.err,
      error: pino.stdSerializers.err,
    },
  };

  const streams = [{ level: config.logLevel, stream: process.stdout }];
  if (config.logFile) {
    const destination = new RotatingFileStream(
      config.logFile,
      config.logMaxFileMb * 1024 * 1024,
      config.logMaxFiles,
    );
    streams.push({ level: config.logLevel, stream: destination });
  }

  return pino(options, pino.multistream(streams, { dedupe: false }));
}

export function logMemory(logger) {
  const usage = process.memoryUsage();
  logger.debug(
    {
      rssMb: Math.round(usage.rss / 1024 / 1024),
      heapUsedMb: Math.round(usage.heapUsed / 1024 / 1024),
      externalMb: Math.round(usage.external / 1024 / 1024),
    },
    'memory usage',
  );
}
