import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

const LOCALES = path.resolve('src/locales');
const ar = JSON.parse(fs.readFileSync(path.join(LOCALES, 'ar.json'), 'utf8'));
const en = JSON.parse(fs.readFileSync(path.join(LOCALES, 'en.json'), 'utf8'));

function flatten(object, prefix = '', out = new Map()) {
  for (const [key, value] of Object.entries(object)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) flatten(value, full, out);
    else out.set(full, String(value));
  }
  return out;
}

const arFlat = flatten(ar);
const enFlat = flatten(en);

test('Arabic and English locales have identical keys and non-empty values', () => {
  assert.deepEqual([...arFlat.keys()].sort(), [...enFlat.keys()].sort());
  for (const [key, value] of arFlat) assert.ok(value.trim().length > 0, `empty Arabic value: ${key}`);
  for (const [key, value] of enFlat) assert.ok(value.trim().length > 0, `empty English value: ${key}`);
});

test('locale placeholders match between languages', () => {
  const placeholders = (value) => [...value.matchAll(/\{\{([^}]+)\}\}/g)].map((match) => match[1]).sort();
  for (const key of arFlat.keys()) {
    assert.deepEqual(placeholders(arFlat.get(key)), placeholders(enFlat.get(key)), `placeholder mismatch: ${key}`);
  }
});

function walk(directory, files = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(full);
  }
  return files;
}

test('statically referenced translation keys exist', () => {
  const namespaces = new Set(['common', 'languages', 'commands', 'formats', 'start', 'help', 'settings', 'media', 'queue', 'progress', 'result', 'subscription', 'quota', 'errors', 'admin', 'adminAlerts', 'broadcast', 'format']);
  const pattern = /(['"`])([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+)\1/g;
  const missing = new Set();
  const files = [...walk(path.resolve('src')), path.resolve('scripts')];
  for (const file of files) {
    if (!fs.existsSync(file) || !file.endsWith('.mjs')) continue;
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(pattern)) {
      const key = match[2];
      const root = key.split('.')[0];
      if (!namespaces.has(root)) continue;
      if (key.includes('${')) continue;
      if (!arFlat.has(key)) missing.add(key);
    }
  }
  assert.deepEqual([...missing].sort(), [], `missing translation keys: ${[...missing].join(', ')}`);
});
