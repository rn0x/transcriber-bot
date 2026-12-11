import fsp from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { TranscribeModel } from 'transcribe-cpp';
import { parseWavHeader } from '../services/media.mjs';

let model = null;
let session = null;
let busy = false;
let abortController = null;
let currentTaskId = null;
let completedTasks = 0;

function safeError(error) {
  return {
    code: error?.constructor?.name ?? 'UnknownError',
    name: error?.name ?? 'Error',
    message: String(error?.message ?? error),
    status: Number(error?.status ?? 0) || 0,
    partial: error?.partialResult ?? null,
  };
}

function pcmFromWav(buffer) {
  const header = parseWavHeader(buffer);
  if (header.sampleRate !== 16000 || header.channels !== 1 || header.bitsPerSample !== 16) {
    throw new Error(
      `Unexpected WAV format: ${header.sampleRate}Hz/${header.channels}ch/${header.bitsPerSample}bit`,
    );
  }
  const available = Math.max(0, Math.min(header.dataSize, buffer.length - header.dataOffset));
  const samples = Math.floor(available / 2);
  const pcm = new Float32Array(samples);
  const view = new DataView(buffer.buffer, buffer.byteOffset + header.dataOffset, samples * 2);
  for (let index = 0; index < samples; index += 1) {
    pcm[index] = view.getInt16(index * 2, true) / 32768;
  }
  return pcm;
}

async function ensureModel() {
  if (model) return;
  const started = Date.now();
  model = await TranscribeModel.load(workerData.modelPath, {
    backend: workerData.backend ?? 'cpu',
  });
  session = model.createSession({ nThreads: workerData.threads ?? 4 });
  parentPort.postMessage({
    type: 'ready',
    loadMs: Date.now() - started,
    arch: model.arch,
    variant: model.variant,
    backend: model.backend,
    capabilities: {
      languages: model.capabilities?.languages ?? [],
      maxTimestampKind: model.capabilities?.maxTimestampKind ?? null,
    },
  });
}

async function handleTranscribe(message) {
  if (busy) {
    parentPort.postMessage({
      type: 'result',
      id: message.id,
      ok: false,
      error: { code: 'Busy', message: 'ASR worker is already processing a segment' },
    });
    return;
  }
  busy = true;
  currentTaskId = message.id;
  abortController = new AbortController();
  const requestedLanguage = message.language ?? workerData.language ?? 'ar';
  try {
    await ensureModel();
    const wav = await fsp.readFile(message.wavPath);
    const pcm = pcmFromWav(wav);
    const started = Date.now();
    const runOptions = {
      transcriptStyle: 'clean',
      timestamps: 'word',
      signal: abortController.signal,
    };
    // Omitting the language prompt lets Cohere Transcribe 2 use its built-in
    // 14-language auto-detection. Passing the literal "auto" is invalid.
    if (requestedLanguage !== 'auto') runOptions.language = requestedLanguage;
    const result = await session.run(pcm, runOptions);
    completedTasks += 1;
    parentPort.postMessage({
      type: 'result',
      id: message.id,
      ok: true,
      completedTasks,
      processingMs: Date.now() - started,
      result: {
        text: result.text ?? '',
        rawText: result.rawText ?? '',
        language: result.language || (requestedLanguage === 'auto' ? 'auto' : requestedLanguage),
        timestampKind: result.timestampKind ?? 'word',
        segments: result.segments ?? [],
        words: result.words ?? [],
        timings: result.timings ?? {},
        aborted: Boolean(result.aborted),
        truncated: Boolean(result.truncated),
      },
    });
  } catch (error) {
    if (error?.name === 'Aborted') {
      parentPort.postMessage({
        type: 'result',
        id: message.id,
        ok: false,
        cancelled: true,
        error: safeError(error),
      });
    } else if (error?.partialResult) {
      parentPort.postMessage({
        type: 'result',
        id: message.id,
        ok: true,
        partial: true,
        processingMs: 0,
        error: safeError(error),
        result: {
          text: error.partialResult.text ?? '',
          rawText: error.partialResult.rawText ?? '',
          language: error.partialResult.language || (requestedLanguage === 'auto' ? 'auto' : requestedLanguage),
          timestampKind: error.partialResult.timestampKind ?? 'word',
          segments: error.partialResult.segments ?? [],
          words: error.partialResult.words ?? [],
          timings: error.partialResult.timings ?? {},
          aborted: false,
          truncated: true,
        },
      });
    } else {
      parentPort.postMessage({
        type: 'result',
        id: message.id,
        ok: false,
        error: safeError(error),
      });
    }
  } finally {
    busy = false;
    currentTaskId = null;
    abortController = null;
  }
}

async function handleCancel(message) {
  if (message.id && currentTaskId && message.id !== currentTaskId) return;
  abortController?.abort();
}

async function shutdown() {
  abortController?.abort();
  try {
    session?.dispose?.();
  } catch {
    // Native disposal is best effort during shutdown.
  }
  try {
    model?.dispose?.();
  } catch {
    // Native disposal is best effort during shutdown.
  }
  session = null;
  model = null;
  parentPort.postMessage({ type: 'shutdown-ack' });
  setTimeout(() => process.exit(0), 50).unref?.();
}

parentPort.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'init') {
    ensureModel()
      .then(() => undefined)
      .catch((error) =>
        parentPort.postMessage({ type: 'init-error', error: safeError(error) }),
      );
    return;
  }
  if (message.type === 'transcribe') {
    handleTranscribe(message);
    return;
  }
  if (message.type === 'cancel') {
    handleCancel(message);
    return;
  }
  if (message.type === 'shutdown') {
    shutdown();
  }
});

process.on('uncaughtException', (error) => {
  parentPort.postMessage({ type: 'fatal', error: safeError(error) });
});
process.on('unhandledRejection', (error) => {
  parentPort.postMessage({ type: 'fatal', error: safeError(error) });
});
