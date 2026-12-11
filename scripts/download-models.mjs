import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const MODELS = {
  fast: {
    file: 'cohere-transcribe-2.0-nano-Q8_0.gguf',
    bytes: 527797280,
    sha256: '2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89',
    url: 'https://huggingface.co/handy-computer/cohere-transcribe-2.0-nano-gguf/resolve/main/cohere-transcribe-2.0-nano-Q8_0.gguf',
  },
  accurate: {
    file: 'cohere-transcribe-2.0-Q4_K_M.gguf',
    bytes: 1404711296,
    sha256: '27ce7f9d9a69bf00353e8d69a17a4a79f070fad993a3e836ab76514589da8890',
    url: 'https://huggingface.co/handy-computer/cohere-transcribe-2.0-gguf/resolve/main/cohere-transcribe-2.0-Q4_K_M.gguf',
  },
};

const GITHUB_RELEASE = {
  owner: 'rn0x',
  repo: 'transcriber-bot',
  tag: 'models-v1',
};

function githubUrl(file, tag = GITHUB_RELEASE.tag) {
  return `https://github.com/${GITHUB_RELEASE.owner}/${GITHUB_RELEASE.repo}/releases/download/${tag}/${file}`;
}

function parseArgs(argv) {
  const args = { profile: 'fast', out: path.join(ROOT, 'models'), force: false, source: 'huggingface', tag: GITHUB_RELEASE.tag };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--profile' || arg === '-p') args.profile = argv[++index];
    else if (arg === '--out' || arg === '-o') args.out = path.resolve(argv[++index]);
    else if (arg === '--source' || arg === '-s') args.source = argv[++index];
    else if (arg === '--tag') args.tag = argv[++index];
    else if (arg === '--force') args.force = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function download(url, destination, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) {
      reject(new Error('Too many redirects'));
      return;
    }
    const client = url.startsWith('http:') ? http : https;
    const request = client.get(
      url,
      { headers: { 'user-agent': 'transcriber-bot-model-downloader/1.0' } },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400 && response.headers.location) {
          response.resume();
          const next = new URL(response.headers.location, url).toString();
          download(next, destination, redirects + 1).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new Error(`HTTP ${status} for ${url}`));
          return;
        }
        const total = Number(response.headers['content-length'] ?? 0);
        let received = 0;
        let lastPrint = 0;
        const stream = fs.createWriteStream(destination, { flags: 'wx' });
        response.on('data', (chunk) => {
          received += chunk.length;
          const now = Date.now();
          if (now - lastPrint > 1000) {
            lastPrint = now;
            const percent = total > 0 ? ((received / total) * 100).toFixed(1) : '?';
            process.stdout.write(`\r  ${percent}% — ${(received / 1024 / 1024).toFixed(0)} MB`);
          }
        });
        response.pipe(stream);
        stream.on('finish', () => {
          process.stdout.write('\n');
          resolve({ bytes: received, total });
        });
        stream.on('error', reject);
        response.on('error', reject);
      },
    );
    request.setTimeout(120_000, () => request.destroy(new Error('Download stalled')));
    request.on('error', reject);
  });
}

async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'Usage: node scripts/download-models.mjs [--profile fast|accurate|all] [--source huggingface|github] [--tag models-v1] [--out ./models] [--force]',
    );
    return;
  }
  if (!['huggingface', 'github'].includes(args.source)) {
    throw new Error('Source must be huggingface or github');
  }
  const profiles = args.profile === 'all' ? ['fast', 'accurate'] : [args.profile];
  if (profiles.some((profile) => !MODELS[profile])) {
    throw new Error('Profile must be fast, accurate or all');
  }
  await fsp.mkdir(args.out, { recursive: true });

  for (const profile of profiles) {
    const model = MODELS[profile];
    const target = path.join(args.out, model.file);
    const part = `${target}.part`;
    const sourceUrl = args.source === 'github' ? githubUrl(model.file, args.tag) : model.url;
    const existing = await fsp.stat(target).catch(() => null);
    if (existing && !args.force) {
      const sizeOk = existing.size > model.bytes * 0.8;
      console.log(
        `${sizeOk ? '✓' : '!'} ${model.file} already exists (${(existing.size / 1024 / 1024).toFixed(0)} MB)${
          sizeOk ? '' : ' — size looks wrong, use --force to redownload'
        }`,
      );
      if (sizeOk) continue;
    }
    if (args.force) await fsp.rm(target, { force: true });
    await fsp.rm(part, { force: true });
    console.log(
      `Downloading ${model.file} (~${(model.bytes / 1024 / 1024 / 1024).toFixed(2)} GB) from ${args.source}…`,
    );
    try {
      const result = await download(sourceUrl, part);
      const stat = await fsp.stat(part);
      if (stat.size < model.bytes * 0.5) {
        throw new Error(`Downloaded file is unexpectedly small (${stat.size} bytes)`);
      }
      await fsp.rename(part, target);
      const digest = await sha256File(target);
      if (digest !== model.sha256) {
        await fsp.rm(target, { force: true });
        throw new Error(`SHA-256 mismatch for ${model.file}: got ${digest}`);
      }
      console.log(`✓ ${model.file} saved to ${target} (${(result.bytes / 1024 / 1024).toFixed(0)} MB, SHA-256 OK)`);
    } catch (error) {
      await fsp.rm(part, { force: true }).catch(() => {});
      throw error;
    }
  }
  console.log('Done. Set ASR_MODEL_PATH/ASR_ACCURATE_MODEL_PATH in .env if you changed the output directory.');
}

main().catch((error) => {
  console.error(`Model download failed: ${error.message}`);
  process.exit(1);
});
