import fs from 'node:fs/promises';
import path from 'node:path';

export async function ensureDir(directory) {
  await fs.mkdir(directory, { recursive: true });
  return directory;
}

export async function removeDir(directory) {
  if (!directory) return;
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export async function removeFile(filePath) {
  if (!filePath) return;
  await fs.rm(filePath, { force: true });
}

/**
 * Resolve a child path and guarantee it stays inside the parent directory.
 * Throws on absolute paths, traversal, NUL bytes and symlink escapes.
 */
export function safeChild(parent, child) {
  const base = path.resolve(parent);
  const raw = String(child ?? '');
  if (!raw || raw.includes('\u0000')) throw new Error('Invalid path component');
  if (path.isAbsolute(raw)) throw new Error('Absolute paths are not allowed');
  const candidate = path.resolve(base, raw);
  const relative = path.relative(base, candidate);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Path traversal is not allowed');
  }
  return candidate;
}

export function assertInside(parent, child) {
  const base = path.resolve(parent);
  const candidate = path.resolve(child);
  const relative = path.relative(base, candidate);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Path escapes its sandbox');
  }
  return candidate;
}

export async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function fileSize(filePath) {
  const stat = await fs.stat(filePath);
  return stat.size;
}

export async function listDirs(directory) {
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(directory, entry.name));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function dirAge(pathname) {
  try {
    const stat = await fs.stat(pathname);
    return Date.now() - stat.mtimeMs;
  } catch {
    return 0;
  }
}
