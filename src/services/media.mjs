import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../utils/errors.mjs';
import { ensureDir } from '../utils/paths.mjs';
import { truncate } from '../utils/text.mjs';

const DANGEROUS_MAGIC = [
  { name: 'ELF', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { name: 'PE', bytes: [0x4d, 0x5a] },
  { name: 'ZIP', bytes: [0x50, 0x4b, 0x03, 0x04] },
  { name: 'RAR', bytes: [0x52, 0x61, 0x72, 0x21] },
  { name: '7Z', bytes: [0x37, 0x7a, 0xbc, 0xaf] },
  { name: 'PDF', bytes: [0x25, 0x50, 0x44, 0x46] },
  { name: 'MACHO', bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { name: 'MACHO64', bytes: [0xcf, 0xfa, 0xed, 0xfe, 0x0c] },
  { name: 'SQLITE', bytes: [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65] },
];

const KNOWN_MEDIA_MAGIC = [
  'RIFF',
  'OggS',
  'fLaC',
  'ID3',
  'ftyp',
  'EBML',
  'FORM',
  'AMR\n',
  '#!AMR',
  'FWS',
  'CWS',
  'MThd',
  'ADIF',
  'MAC ',
];

function startsWithBytes(buffer, bytes) {
  if (buffer.length < bytes.length) return false;
  return bytes.every((byte, index) => buffer[index] === byte);
}

export async function inspectMagicBytes(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buffer, 0, 64, 0);
    const head = buffer.subarray(0, bytesRead);
    const dangerous = DANGEROUS_MAGIC.find((item) => startsWithBytes(head, item.bytes));
    const ascii = head.toString('latin1');
    const knownMedia =
      KNOWN_MEDIA_MAGIC.some((marker) => ascii.includes(marker)) ||
      head[0] === 0xff || // MPEG/ADTS sync
      head[0] === 0x1a; // Matroska/WebM
    const shebang = ascii.startsWith('#!');
    return {
      hex: head.subarray(0, 16).toString('hex'),
      dangerous: dangerous?.name ?? (shebang ? 'SHEBANG' : null),
      knownMedia,
    };
  } finally {
    await handle.close();
  }
}

function runProcess(command, args, { timeoutMs = 120_000, signal, onStdoutLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let stdoutBuffer = '';
    let timer;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(result);
    };

    const onAbort = () => {
      child.kill('SIGKILL');
      finish(new AppError('PROCESS_ABORTED', `${command} cancelled`, { userKey: 'errors.cancelled' }));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(
        new AppError('PROCESS_TIMEOUT', `${command} timed out after ${timeoutMs}ms`, {
          userKey: 'errors.processingTimeout',
        }),
      );
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (stdout.length < 4 * 1024 * 1024) stdout += text;
      if (onStdoutLine) {
        stdoutBuffer += text;
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) onStdoutLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 32 * 1024) stderr = stderr.slice(-32 * 1024);
    });

    child.on('error', (error) => {
      finish(
        new AppError('PROCESS_SPAWN', `Failed to start ${command}: ${error.message}`, {
          cause: error,
          userKey: 'errors.processingFailed',
        }),
      );
    });

    child.on('close', (code, signalName) => {
      if (settled) return;
      if (code === 0) {
        finish(null, { stdout, stderr, code });
        return;
      }
      finish(
        new AppError('PROCESS_FAILED', `${command} exited with code ${code ?? signalName}: ${truncate(stderr, 800)}`, {
          meta: { code, stderr: truncate(stderr, 4000) },
          userKey: 'errors.processingFailed',
        }),
      );
    });
  });
}

export function parseWavHeader(buffer) {
  if (buffer.length < 44) throw new Error('WAV file is too short');
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a RIFF/WAVE file');
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      channels = buffer.readUInt16LE(body + 2);
      sampleRate = buffer.readUInt32LE(body + 4);
      bitsPerSample = buffer.readUInt16LE(body + 14);
    } else if (id === 'data') {
      dataOffset = body;
      dataSize = size;
      break;
    }
    offset = body + size + (size % 2);
  }

  if (!sampleRate || !channels || !bitsPerSample) throw new Error('WAV fmt chunk is missing');
  return { sampleRate, channels, bitsPerSample, dataOffset, dataSize };
}

async function wavInfo(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const header = parseWavHeader(buffer.subarray(0, bytesRead));
    const stat = await handle.stat();
    const dataBytes = Math.min(header.dataSize, Math.max(0, stat.size - header.dataOffset));
    const bytesPerSecond = header.sampleRate * header.channels * (header.bitsPerSample / 8);
    return {
      durationSec: bytesPerSecond > 0 ? dataBytes / bytesPerSecond : 0,
      ...header,
      size: stat.size,
    };
  } finally {
    await handle.close();
  }
}

export function createMediaService({ config, logger }) {
  async function probe(filePath, { maxDurationSec } = {}) {
    const magic = await inspectMagicBytes(filePath);
    if (magic.dangerous) {
      throw new AppError('UNSAFE_FILE', `Rejected file with ${magic.dangerous} magic bytes`, {
        userKey: 'errors.unsupportedMedia',
      });
    }

    let parsed;
    try {
      const { stdout } = await runProcess(
        config.ffprobePath,
        [
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          '-i',
          filePath,
        ],
        { timeoutMs: 60_000 },
      );
      parsed = JSON.parse(stdout || '{}');
    } catch (error) {
      if (error instanceof AppError && error.code === 'PROCESS_ABORTED') throw error;
      throw new AppError('PROBE_FAILED', `ffprobe could not read the media: ${error.message}`, {
        cause: error,
        userKey: 'errors.invalidMedia',
      });
    }

    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const audioStreams = streams.filter(
      (stream) =>
        stream.codec_type === 'audio' &&
        stream.disposition?.attached_pic !== 1 &&
        !(stream.codec_name === 'mjpeg' || stream.codec_name === 'png'),
    );
    if (audioStreams.length === 0) {
      throw new AppError('NO_AUDIO', 'The file does not contain an audio stream', {
        userKey: 'errors.noAudio',
      });
    }

    const durationCandidates = [
      Number(parsed.format?.duration),
      ...audioStreams.map((stream) => Number(stream.duration)),
      ...streams.map((stream) => Number(stream.duration)),
    ].filter((value) => Number.isFinite(value) && value > 0);
    const durationSec = durationCandidates.length ? Math.max(...durationCandidates) : 0;

    if (!Number.isFinite(durationSec) || durationSec < 0.2) {
      throw new AppError('INVALID_DURATION', 'Media duration is zero or unreadable', {
        userKey: 'errors.invalidMedia',
      });
    }
    if (maxDurationSec && durationSec > maxDurationSec + 1) {
      throw new AppError('DURATION_TOO_LONG', 'Media duration exceeds the configured limit', {
        meta: { durationSec, maxDurationSec },
        userKey: 'errors.durationTooLong',
      });
    }

    const formatName = String(parsed.format?.format_name ?? '');
    if (formatName.includes('image2')) {
      throw new AppError('NOT_MEDIA', 'Still images are not supported', { userKey: 'errors.unsupportedMedia' });
    }

    return {
      durationSec,
      formatName,
      size: Number(parsed.format?.size) || 0,
      bitRate: Number(parsed.format?.bit_rate) || 0,
      audioStreams: audioStreams.map((stream) => ({
        index: stream.index,
        codec: stream.codec_name,
        sampleRate: Number(stream.sample_rate) || 0,
        channels: Number(stream.channels) || 0,
        language: stream.tags?.language ?? null,
      })),
      magic,
    };
  }

  async function convertToSegments(inputPath, outputDir, { segmentSeconds, signal, onProgress, durationSec } = {}) {
    await ensureDir(outputDir);
    const base = path.join(outputDir, 'segment-%05d.wav');
    let lastReported = 0;
    const total = Number(durationSec) > 0 ? Number(durationSec) : 0;

    const args = [
      '-hide_banner',
      '-nostdin',
      '-y',
      '-loglevel',
      'error',
      '-i',
      inputPath,
      '-map',
      '0:a:0',
      '-vn',
      '-sn',
      '-dn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_s16le',
      '-f',
      'segment',
      '-segment_time',
      String(segmentSeconds),
      '-reset_timestamps',
      '1',
      '-progress',
      'pipe:1',
      '-nostats',
      base,
    ];

    try {
      await runProcess(config.ffmpegPath, args, {
        timeoutMs: Math.max(120_000, (total || 600) * 5_000),
        signal,
        onStdoutLine: (line) => {
          if (!onProgress || !total) return;
          const match = /^out_time_(?:ms|us)=(\d+)$/.exec(line.trim());
          if (!match) return;
          const seconds = Number(match[1]) / 1_000_000;
          const percent = Math.max(0, Math.min(100, (seconds / total) * 100));
          if (percent - lastReported >= 5) {
            lastReported = percent;
            onProgress(percent);
          }
        },
      });
    } catch (error) {
      if (error instanceof AppError && error.code === 'PROCESS_ABORTED') throw error;
      const detail = String(error.meta?.stderr ?? error.message);
      if (/does not contain any stream|invalid data found|no such stream/i.test(detail)) {
        throw new AppError('INVALID_MEDIA', 'ffmpeg could not decode the audio', {
          cause: error,
          userKey: 'errors.invalidMedia',
        });
      }
      throw new AppError('CONVERT_FAILED', `Audio conversion failed: ${truncate(detail, 500)}`, {
        cause: error,
        userKey: 'errors.processingFailed',
      });
    }

    const files = (await fsp.readdir(outputDir))
      .filter((file) => /^segment-\d+\.wav$/.test(file))
      .sort((a, b) => a.localeCompare(b));
    if (files.length === 0) {
      throw new AppError('NO_SEGMENTS', 'ffmpeg produced no audio segments', { userKey: 'errors.processingFailed' });
    }

    const segments = [];
    let offsetSec = 0;
    for (const file of files) {
      const fullPath = path.join(outputDir, file);
      const info = await wavInfo(fullPath);
      if (!info.durationSec || info.durationSec < 0.05) continue;
      segments.push({
        index: segments.length,
        path: fullPath,
        fileName: file,
        durationSec: info.durationSec,
        offsetSec,
        sampleRate: info.sampleRate,
        channels: info.channels,
        bitsPerSample: info.bitsPerSample,
      });
      offsetSec += info.durationSec;
    }

    if (segments.length === 0) {
      throw new AppError('NO_SEGMENTS', 'Audio segments are empty', { userKey: 'errors.processingFailed' });
    }

    if (total > 0 && Math.abs(offsetSec - total) > Math.max(3, total * 0.02)) {
      logger.warn({ total, converted: offsetSec, segments: segments.length }, 'converted duration differs from probe');
    }

    return { segments, totalDurationSec: offsetSec, outputDir };
  }

  async function cleanupSegments(segments) {
    await Promise.all((segments ?? []).map((segment) => fsp.rm(segment.path, { force: true }).catch(() => {})));
  }

  return { probe, convertToSegments, wavInfo, inspectMagicBytes, cleanupSegments };
}
