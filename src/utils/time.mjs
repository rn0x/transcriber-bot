export function localDay(date = new Date(), timeZone = 'Asia/Riyadh') {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function nowIso() {
  return new Date().toISOString();
}

function timeZoneOffsetMs(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const get = (type) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - date.getTime();
}

/** UTC ISO instant of local midnight for the day containing `date`. */
export function startOfLocalDayIso(date = new Date(), timeZone = 'Asia/Riyadh') {
  const day = localDay(date, timeZone);
  const [year, month, dayNumber] = day.split('-').map(Number);
  const guess = new Date(Date.UTC(year, month - 1, dayNumber, 12, 0, 0));
  let start = Date.UTC(year, month - 1, dayNumber, 0, 0, 0) - timeZoneOffsetMs(guess, timeZone);
  if (localDay(new Date(start), timeZone) !== day) {
    start = Date.UTC(year, month - 1, dayNumber, 1, 0, 0) - timeZoneOffsetMs(guess, timeZone);
  }
  return new Date(start).toISOString();
}

export function isoFromMs(ms) {
  return new Date(ms).toISOString();
}

export function secondsBetween(startIso, endIso = nowIso()) {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, (end - start) / 1000);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

export function formatIsoForUser(iso, timeZone = 'Asia/Riyadh', locale = 'ar') {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-SA' : 'en-US', {
    timeZone,
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}
