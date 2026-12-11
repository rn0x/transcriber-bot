import fs from 'node:fs';
import process from 'node:process';

const file = process.env.HEARTBEAT_FILE || './data/heartbeat.json';
try {
  const stat = fs.statSync(file);
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ageMs = Date.now() - stat.mtimeMs;
  if (payload.status !== 'running') {
    console.error(`Heartbeat status is ${payload.status}`);
    process.exit(1);
  }
  if (ageMs > 120_000) {
    console.error(`Heartbeat is stale (${Math.round(ageMs / 1000)}s)`);
    process.exit(1);
  }
  console.log(`OK pid=${payload.pid} age=${Math.round(ageMs / 1000)}s`);
} catch (error) {
  console.error(`Heartbeat check failed: ${error.message}`);
  process.exit(1);
}
