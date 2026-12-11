import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getConfig, resetConfigForTests } from '../src/config.mjs';
import { createMediaService } from '../src/services/media.mjs';

const TMP = path.resolve('test/.tmp/media');

function logger() {
  return { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
}

async function makeTone(durationSec, name = 'tone.wav') {
  await fsp.mkdir(TMP, { recursive: true });
  const target = path.join(TMP, name);
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${durationSec}:sample_rate=16000`,
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      target,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return target;
}

function setup() {
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ADMIN_IDS: '1',
    DB_PATH: ':memory:',
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
  });
  return { config, media: createMediaService({ config, logger: logger() }) };
}

test('ffprobe validates duration and audio metadata', async () => {
  const { media } = setup();
  const tone = await makeTone(3, 'three.wav');
  const probe = await media.probe(tone, { maxDurationSec: 10 });
  assert.ok(probe.durationSec >= 2.9 && probe.durationSec <= 3.2);
  assert.equal(probe.audioStreams[0].sampleRate, 16000);
  await assert.rejects(() => media.probe(tone, { maxDurationSec: 1 }), (error) => error.code === 'DURATION_TOO_LONG');
});

test('a 30-minute input converts into three 10-minute WAV segments', async () => {
  const { config, media } = setup();
  const tone = await makeTone(1800, 'thirty.wav');
  const probe = await media.probe(tone, { maxDurationSec: 1801 });
  assert.ok(probe.durationSec > 1799);
  const output = path.join(TMP, 'segments-30m');
  await fsp.rm(output, { recursive: true, force: true });
  const conversion = await media.convertToSegments(tone, output, {
    segmentSeconds: 600,
    durationSec: probe.durationSec,
  });
  assert.equal(conversion.segments.length, 3);
  assert.ok(conversion.segments[0].durationSec > 599);
  assert.ok(conversion.segments[1].offsetSec >= 599);
  assert.ok(conversion.segments[2].offsetSec >= 1199);
  assert.ok(Math.abs(conversion.totalDurationSec - 1800) < 3);
  for (const segment of conversion.segments) {
    const info = await media.wavInfo(segment.path);
    assert.equal(info.sampleRate, 16000);
    assert.equal(info.channels, 1);
    assert.equal(info.bitsPerSample, 16);
  }
  await fsp.rm(output, { recursive: true, force: true });
  await fsp.rm(tone, { force: true });
});

test('dangerous magic bytes and non-audio files are rejected', async () => {
  const { media } = setup();
  await fsp.mkdir(TMP, { recursive: true });
  const elf = path.join(TMP, 'evil.ogg');
  await fsp.writeFile(elf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]));
  await assert.rejects(() => media.probe(elf), (error) => error.code === 'UNSAFE_FILE');

  const text = path.join(TMP, 'fake.mp3');
  await fsp.writeFile(text, 'this is not audio at all');
  await assert.rejects(() => media.probe(text), (error) => ['PROBE_FAILED', 'INVALID_DURATION'].includes(error.code));
  await fsp.rm(elf, { force: true });
  await fsp.rm(text, { force: true });
});

test('zero-length files are rejected', async () => {
  const { media } = setup();
  await fsp.mkdir(TMP, { recursive: true });
  const empty = path.join(TMP, 'empty.wav');
  await fsp.writeFile(empty, '');
  await assert.rejects(() => media.probe(empty), (error) => error.code === 'PROBE_FAILED');
  await fsp.rm(empty, { force: true });
});

test('test artifacts are cleaned up', async () => {
  // Keep the fixture directory out of git and avoid unbounded growth.
  const keep = path.join(TMP, 'three.wav');
  if (fs.existsSync(keep)) await fsp.rm(keep, { force: true });
});
