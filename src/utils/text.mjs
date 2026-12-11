const HTML_ESCAPES = new Map([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
]);

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"]/g, (char) => HTML_ESCAPES.get(char));
}

export function stripControl(value) {
  // Keep newlines and tabs, remove other C0/C1 controls.
  return String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');
}

export function truncate(value, max = 200) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function normalizeWhitespace(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const SENTENCE_BOUNDARY = /[.!?؟।…。！？]+[\s"'»”’)\]]*\n?|\n+/g;

/**
 * Split text into chunks no larger than maxLength, preferring sentence ends,
 * then word boundaries. A single overlong token is hard-split.
 * @returns {string[]}
 */
export function splitText(text, maxLength = 3800) {
  const input = normalizeWhitespace(text);
  if (!input) return [''];
  if (input.length <= maxLength) return [input];

  const chunks = [];
  let cursor = 0;

  while (cursor < input.length) {
    const remaining = input.length - cursor;
    if (remaining <= maxLength) {
      chunks.push(input.slice(cursor).trim());
      break;
    }

    const window = input.slice(cursor, cursor + maxLength);
    let cut = -1;

    // Prefer the last sentence boundary that leaves a reasonably-sized chunk.
    for (const match of window.matchAll(SENTENCE_BOUNDARY)) {
      const end = match.index + match[0].length;
      if (end >= Math.floor(maxLength * 0.35)) cut = end;
    }

    if (cut <= 0) {
      const lastSpace = window.lastIndexOf(' ');
      const lastNewline = window.lastIndexOf('\n');
      cut = Math.max(lastSpace, lastNewline);
    }

    if (cut <= 0) cut = maxLength;
    const piece = input.slice(cursor, cursor + cut).trim();
    if (piece) chunks.push(piece);
    cursor += cut;
    while (cursor < input.length && /\s/.test(input[cursor])) cursor += 1;
  }

  return chunks.length ? chunks : [''];
}

export function formatDuration(seconds, locale = 'ar') {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const intlLocale = locale === 'ar' ? 'ar' : 'en-US';
  const unit = (name, value) =>
    new Intl.NumberFormat(intlLocale, { style: 'unit', unit: name, unitDisplay: 'short' }).format(value);
  if (hours > 0) return `${unit('hour', hours)} ${unit('minute', minutes)} ${unit('second', secs)}`;
  if (minutes > 0) return `${unit('minute', minutes)} ${unit('second', secs)}`;
  return unit('second', secs);
}

export function formatBytes(bytes, locale = 'en') {
  const value = Number(bytes) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  const formatted = size >= 100 || index === 0 ? size.toFixed(0) : size.toFixed(1);
  return `${formatted} ${units[index]}`;
}

export function formatClock(ms) {
  const totalSeconds = Math.max(0, Math.floor(Number(ms) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatSrtTime(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(
    2,
    '0',
  )},${String(millis).padStart(3, '0')}`;
}

export function formatVttTime(ms) {
  return formatSrtTime(ms).replace(',', '.');
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Produce a safe human-readable file stem. Never returns a path.
 */
export function safeFileStem(value, fallback = 'transcript') {
  let stem = String(value ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/\.[^.]{1,10}$/, '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 80)
    .trim();

  if (!stem || stem === '.' || stem === '..' || WINDOWS_RESERVED.test(stem)) stem = fallback;
  return stem;
}

export function sqlQuote(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  return `'${String(value).replace(/\u0000/g, '').replace(/'/g, "''")}'`;
}
