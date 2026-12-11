import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from '../utils/errors.mjs';
import { ensureDir, removeFile, safeChild } from '../utils/paths.mjs';
import { safeFileStem } from '../utils/text.mjs';
const MAX_REDIRECTS = 5;

function requestStream(url, { signal, inactivityTimeoutMs = 120_000 }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'http:' ? http : https;
    const request = client.get(
      parsed,
      {
        headers: { 'user-agent': 'transcriber-bot/1.0', accept: '*/*' },
        signal,
      },
      (response) => resolve({ response, request }),
    );
    request.setTimeout(inactivityTimeoutMs, () => {
      request.destroy(new Error('Telegram file download timed out (inactivity)'));
    });
    request.on('error', reject);
  });
}

async function downloadUrl(url, destination, { maxBytes, signal, redirects = 0, expectedSize = 0 }) {
  if (redirects > MAX_REDIRECTS) throw new AppError('DOWNLOAD_REDIRECT', 'Too many redirects');
  const { response, request } = await requestStream(url, { signal });
  const status = Number(response.statusCode ?? 0);
  if (status >= 300 && status < 400 && response.headers.location) {
    response.resume();
    request.destroy();
    const next = new URL(response.headers.location, url).toString();
    return downloadUrl(next, destination, { maxBytes, signal, redirects: redirects + 1, expectedSize });
  }
  if (status !== 200) {
    response.resume();
    request.destroy();
    throw new AppError('DOWNLOAD_HTTP', `Telegram file endpoint returned HTTP ${status}`, {
      meta: { status },
      userKey: 'errors.downloadFailed',
    });
  }

  const contentLength = Number(response.headers['content-length'] ?? 0);
  if (contentLength > maxBytes) {
    response.resume();
    request.destroy();
    throw new AppError('FILE_TOO_LARGE', 'File exceeds the configured size limit', {
      meta: { contentLength, maxBytes },
      userKey: 'errors.fileTooLarge',
    });
  }

  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) {
        callback(
          new AppError('FILE_TOO_LARGE', 'File exceeded the size limit while downloading', {
            meta: { received, maxBytes },
            userKey: 'errors.fileTooLarge',
          }),
        );
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(response, limiter, fs.createWriteStream(destination, { flags: 'wx' }));
  } catch (error) {
    response.destroy();
    request.destroy();
    if (error?.name === 'AbortError' || signal?.aborted) {
      throw new AppError('DOWNLOAD_ABORTED', 'Download cancelled', { cause: error, userKey: 'errors.cancelled' });
    }
    if (error instanceof AppError) throw error;
    throw new AppError('DOWNLOAD_FAILED', `File download failed: ${error.message}`, {
      cause: error,
      userKey: 'errors.downloadFailed',
    });
  }

  if (expectedSize > 0 && received !== expectedSize) {
    // Telegram occasionally reports stale sizes; only fail if the body is empty.
    if (received === 0) {
      throw new AppError('DOWNLOAD_EMPTY', 'Downloaded file is empty', { userKey: 'errors.invalidMedia' });
    }
  }
  return { bytes: received, contentLength };
}

function fileUrl(root, token, filePath) {
  const normalized = String(filePath);
  // A local Bot API returns an absolute path. Preserve it so the server can
  // resolve the file; the relative branch is the standard cloud API layout.
  if (path.isAbsolute(normalized)) {
    return `${root}/file/bot${token}${normalized.replace(/\\/g, '/')}`;
  }
  return `${root}/file/bot${token}/${normalized.replace(/^\/+/, '')}`;
}

async function copyLocalFile(sourcePath, destination, { maxBytes, signal }) {
  const stat = await fsp.stat(sourcePath);
  if (!stat.isFile()) throw new Error('Not a regular file');
  if (stat.size === 0) throw new Error('Empty file');
  if (stat.size > maxBytes) {
    throw new AppError('FILE_TOO_LARGE', 'File exceeds the configured size limit', {
      meta: { size: stat.size, maxBytes },
      userKey: 'errors.fileTooLarge',
    });
  }
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) {
        callback(
          new AppError('FILE_TOO_LARGE', 'File exceeded the size limit while copying', {
            meta: { received, maxBytes },
            userKey: 'errors.fileTooLarge',
          }),
        );
        return;
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      fs.createReadStream(sourcePath, { signal }),
      limiter,
      fs.createWriteStream(destination, { flags: 'wx' }),
    );
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) {
      throw new AppError('DOWNLOAD_ABORTED', 'Download cancelled', { cause: error, userKey: 'errors.cancelled' });
    }
    throw error;
  }
  return { bytes: received, contentLength: stat.size };
}

export function createDownloadService({ config, api, logger }) {
  function fileUrlFor(filePath) {
    const root = config.telegramApiRoot || 'https://api.telegram.org';
    return fileUrl(root, config.botToken, filePath);
  }

  /**
   * Download a Telegram file by file_id straight to disk.
   * No Buffer of the whole file is ever created.
   */
  async function downloadFile(fileId, targetDir, { maxBytes, signal, fallbackName = 'media' } = {}) {
    const limit = Number(maxBytes) > 0 ? Number(maxBytes) : config.maxFileMb * 1024 * 1024;
    let file;
    try {
      file = await api.getFile(fileId);
    } catch (error) {
      throw new AppError('GET_FILE_FAILED', `Telegram getFile failed: ${error?.description ?? error?.message}`, {
        cause: error,
        userKey: 'errors.downloadFailed',
      });
    }
    if (!file?.file_path) {
      throw new AppError('GET_FILE_EMPTY', 'Telegram did not return a file path', {
        userKey: 'errors.downloadFailed',
      });
    }
    if (Number(file.file_size) > limit) {
      throw new AppError('FILE_TOO_LARGE', 'Telegram reports a file larger than the limit', {
        meta: { fileSize: Number(file.file_size), limit },
        userKey: 'errors.fileTooLarge',
      });
    }

    await ensureDir(targetDir);
    const extension = path.extname(file.file_path).slice(0, 12).replace(/[^A-Za-z0-9.]/g, '');
    const stem = safeFileStem(path.basename(file.file_path, path.extname(file.file_path)), fallbackName);
    const fileName = `${stem}${extension || ''}`;
    const destination = safeChild(targetDir, `source${extension || ''}`);
    const part = `${destination}.part`;
    await removeFile(part);

    const started = Date.now();
    const absoluteUrl = fileUrlFor(file.file_path);
    logger.debug({ fileId, expectedSize: Number(file.file_size) || 0 }, 'downloading telegram file');
    try {
      let sourceIsLocal = false;
      if (config.telegramApiRoot && path.isAbsolute(String(file.file_path))) {
        sourceIsLocal = await fsp
          .access(file.file_path, fs.constants.R_OK)
          .then(() => true)
          .catch(() => false);
      }
      const result = sourceIsLocal
        ? await copyLocalFile(file.file_path, part, { maxBytes: limit, signal })
        : await downloadUrl(absoluteUrl, part, {
            maxBytes: limit,
            signal,
            expectedSize: Number(file.file_size) || 0,
          });
      void result;
      await fsp.rename(part, destination);
      const stat = await fsp.stat(destination);
      if (stat.size === 0) {
        throw new AppError('DOWNLOAD_EMPTY', 'Downloaded file is empty', { userKey: 'errors.invalidMedia' });
      }
      logger.debug(
        { fileId, bytes: stat.size, ms: Date.now() - started },
        'telegram file downloaded',
      );
      return {
        path: destination,
        size: stat.size,
        fileName,
        telegramFileName: path.basename(file.file_path),
        durationMs: Date.now() - started,
      };
    } catch (error) {
      await removeFile(part).catch(() => {});
      await removeFile(destination).catch(() => {});
      throw error;
    }
  }

  return { downloadFile, fileUrl: fileUrlFor };
}
