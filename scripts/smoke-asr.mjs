import fs from 'node:fs';
import path from 'node:path';
import { TranscribeModel } from 'transcribe-cpp';
import { parseWavHeader } from '../src/services/media.mjs';

const modelDir = fs.existsSync('/app/models') ? '/app/models' : path.resolve('models');
const fixtureDir = fs.existsSync('/app/fixtures') ? '/app/fixtures' : path.resolve('test/fixtures');
const modelPath =
  process.argv[2] || path.join(modelDir, 'cohere-transcribe-2.0-nano-Q8_0.gguf');
const wavPath = process.argv[3] || path.join(fixtureDir, 'jfk.wav');
const buffer = fs.readFileSync(wavPath);
const header = parseWavHeader(buffer);
if (header.sampleRate !== 16000 || header.channels !== 1 || header.bitsPerSample !== 16) {
  throw new Error('smoke WAV must be 16 kHz mono s16le');
}
const samples = Math.floor(header.dataSize / 2);
const pcm = new Float32Array(samples);
const view = new DataView(buffer.buffer, buffer.byteOffset + header.dataOffset, samples * 2);
for (let index = 0; index < samples; index += 1) pcm[index] = view.getInt16(index * 2, true) / 32768;

const started = Date.now();
const model = await TranscribeModel.load(modelPath, { backend: 'cpu' });
const result = await model.transcribe(pcm, {
  language: 'en',
  transcriptStyle: 'clean',
  timestamps: 'word',
});
console.log(
  JSON.stringify(
    {
      model: model.variant,
      backend: model.backend,
      durationSec: samples / 16000,
      processingSec: (Date.now() - started) / 1000,
      text: result.text,
      words: result.words.length,
    },
    null,
    2,
  ),
);
model.dispose();
