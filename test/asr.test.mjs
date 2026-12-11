import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { getConfig, resetConfigForTests } from '../src/config.mjs';
import { createMediaService } from '../src/services/media.mjs';
import { createTranscribeService } from '../src/services/transcribe.mjs';

const MODEL = path.resolve('models/cohere-transcribe-2.0-nano-Q8_0.gguf');
const SAMPLE = path.resolve('test/fixtures/jfk.wav');

test('real transcribe.cpp worker returns text and word timestamps', { timeout: 180_000 }, async (t) => {
  if (!fs.existsSync(MODEL) || !fs.existsSync(SAMPLE)) {
    t.skip('model or jfk fixture is not available');
    return;
  }
  resetConfigForTests();
  const config = getConfig({
    BOT_TOKEN: '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ADMIN_IDS: '1',
    DB_PATH: ':memory:',
    TMP_DIR: './test/.tmp/asr',
    TZ: 'Asia/Riyadh',
    LOG_LEVEL: 'silent',
    ASR_MODEL_PATH: MODEL,
    ASR_THREADS: '4',
    ASR_BACKEND: 'cpu',
  });
  const logger = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
  const media = createMediaService({ config, logger });
  const transcriber = createTranscribeService({ config, logger });
  const probe = await media.probe(SAMPLE);
  assert.ok(probe.durationSec > 10);
  const conversion = await media.convertToSegments(SAMPLE, path.resolve('test/.tmp/asr/wav'), {
    segmentSeconds: 600,
    durationSec: probe.durationSec,
  });
  const progress = [];
  const result = await transcriber.transcribeSegments(conversion.segments, {
    language: 'en',
    onProgress: (event) => progress.push(event),
  });
  assert.match(result.text.toLowerCase(), /country/);
  assert.ok(result.words.length > 10);
  assert.ok(result.segments.length >= 1);
  assert.ok(result.speed > 1);
  assert.equal(result.language, 'en');
  assert.match(result.model, /cohere-transcribe/);
  assert.ok(progress.length >= 2);
  await transcriber.close();
});
