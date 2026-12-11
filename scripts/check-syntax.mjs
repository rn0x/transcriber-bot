import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const roots = ['src', 'scripts', 'test'];
const files = [];

function walk(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.js'))) files.push(full);
  }
}

for (const root of roots) walk(root);
files.sort();

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', shell: false });
  if (result.status !== 0) {
    failed += 1;
    console.error(`FAIL ${file}\n${result.stderr || result.stdout}`);
  }
}

if (failed > 0) {
  console.error(`\n${failed} file(s) failed syntax checks.`);
  process.exit(1);
}
console.log(`Syntax OK: ${files.length} JavaScript files.`);
