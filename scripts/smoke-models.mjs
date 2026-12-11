import fs from 'node:fs';
import path from 'node:path';
import { TranscribeModel } from 'transcribe-cpp';

const defaultDir =
  process.env.MODELS_DIR || (fs.existsSync('/app/models') ? '/app/models' : path.resolve('models'));
const files =
  process.argv.length > 2
    ? process.argv.slice(2)
    : [
        'cohere-transcribe-2.0-nano-Q8_0.gguf',
        'cohere-transcribe-2.0-Q4_K_M.gguf',
      ].map((file) => path.join(defaultDir, file));

let failed = 0;
for (const file of files) {
  if (!fs.existsSync(file)) {
    console.error(`MISSING ${file}`);
    failed += 1;
    continue;
  }
  try {
    const started = Date.now();
    const model = await TranscribeModel.load(file, { backend: 'cpu' });
    console.log(
      `OK ${path.basename(file)} arch=${model.arch} variant=${model.variant} backend=${model.backend} loadMs=${Date.now() - started}`,
    );
    model.dispose();
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${path.basename(file)}: ${error.message}`);
  }
}
if (failed > 0) process.exit(1);
