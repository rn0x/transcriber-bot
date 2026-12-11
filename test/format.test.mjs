import assert from 'node:assert/strict';
import test from 'node:test';
import {
  safeFileStem,
  splitText,
  sqlQuote,
  formatDuration,
  formatSrtTime,
  escapeHtml,
} from '../src/utils/text.mjs';
import { createFormatterService } from '../src/services/format.mjs';

const payload = {
  job_id: 'job-123456',
  user_id: 42,
  file_name: "O'Brien — تقرير.ogg",
  duration_sec: 125.4,
  language: 'ar',
  model: 'cohere-transcribe-2.0-nano-Q8_0.gguf',
  created_at: '2026-12-11T10:00:00.000Z',
  text: 'السلام عليكم. هذا اختبار للنص. <script>alert(1)</script>',
  segments: [
    { index: 0, text: 'السلام عليكم.', startMs: 0, endMs: 1200 },
    { index: 1, text: 'هذا اختبار للنص.', startMs: 1200, endMs: 3400 },
    { index: 2, text: '<script>alert(1)</script>', startMs: 3400, endMs: 5000 },
  ],
  words: [
    { text: 'السلام', startMs: 0, endMs: 400, segment: 0 },
    { text: 'عليكم', startMs: 400, endMs: 900, segment: 0 },
    { text: 'هذا', startMs: 1200, endMs: 1400, segment: 1 },
    { text: 'اختبار', startMs: 1400, endMs: 1900, segment: 1 },
  ],
};

test('safeFileStem strips traversal and path separators', () => {
  assert.equal(safeFileStem('../../etc/passwd'), 'passwd');
  assert.equal(safeFileStem('C:\\Windows\\system32\\cmd.exe'), 'cmd');
  assert.equal(safeFileStem('..'), 'transcript');
  assert.equal(safeFileStem('CON'), 'transcript');
  assert.ok(!safeFileStem('a/b\\c').includes('/'));
  assert.ok(!safeFileStem('a/b\\c').includes('\\'));
});

test('sqlQuote escapes single quotes and strips NUL', () => {
  assert.equal(sqlQuote("O'Brien"), "'O''Brien'");
  assert.equal(sqlQuote('a\u0000b'), "'ab'");
  assert.equal(sqlQuote(12.5), '12.5');
  assert.equal(sqlQuote(null), 'NULL');
});

test('splitText respects the limit and prefers sentence boundaries', () => {
  const text = `${'الجملة الأولى. '.repeat(300)}النهاية.`;
  const chunks = splitText(text, 3800);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 3800, `chunk length ${chunk.length}`);
  assert.ok(chunks.some((chunk) => chunk.endsWith('.')));
  assert.equal(splitText('short', 3800).length, 1);
});

test('duration and subtitle time formatting', () => {
  assert.match(formatDuration(65, 'ar'), /1 د/);
  assert.match(formatDuration(3665, 'en'), /1h 1m 5s/);
  assert.equal(formatSrtTime(3661001), '01:01:01,001');
  assert.equal(escapeHtml('<b>&"'), '&lt;b&gt;&amp;&quot;');
});

test('formatter produces valid txt, json, sql, srt and vtt documents', () => {
  const formatter = createFormatterService({ config: { maxTelegramMessageLength: 3800 } });
  const txt = formatter.buildDocument('txt', payload);
  assert.match(txt.content, /^1\. /);
  assert.match(txt.filename, /\.txt$/i);
  assert.ok(!txt.filename.includes('/'));

  const json = JSON.parse(formatter.buildDocument('json', payload).content);
  assert.equal(json.job_id, payload.job_id);
  assert.equal(json.duration_sec, payload.duration_sec);
  assert.equal(json.segments.length, 3);
  assert.equal(json.words.length, 4);

  const sql = formatter.buildDocument('sql', payload).content;
  assert.match(sql, /CREATE TABLE IF NOT EXISTS transcripts/);
  assert.match(sql, /O''Brien/);
  assert.match(sql, /INSERT INTO transcripts/);
  assert.ok(!sql.includes('\u0000'));
  assert.ok(!sql.includes("O'Brien"));

  const srt = formatter.buildDocument('srt', payload).content;
  assert.match(srt, /00:00:00,000 --> /);
  assert.match(srt, /^1$/m);
  const vtt = formatter.buildDocument('vtt', payload).content;
  assert.match(vtt, /^WEBVTT/);

  const textChunks = formatter.buildTextChunks(payload, 'ar');
  assert.ok(!textChunks[0].startsWith('جزء'), 'a single chunk has no part label');
  assert.ok(!textChunks.join('').includes('<script>'), 'transcript HTML must be escaped');
  assert.ok(textChunks.join('').includes('&lt;script&gt;'));
});

test('text output splits a long transcript into numbered parts', () => {
  const formatter = createFormatterService({ config: { maxTelegramMessageLength: 3800 } });
  const long = {
    ...payload,
    text: `${'هذه جملة طويلة للاختبار. '.repeat(500)}`,
  };
  const chunks = formatter.buildTextChunks(long, 'en');
  assert.ok(chunks.length > 1);
  assert.match(chunks[0], /^<b>Part 1\//);
  for (const chunk of chunks) assert.ok(chunk.length <= 3900);
});

test('a 30-minute payload produces valid documents in every format', () => {
  const formatter = createFormatterService({ config: { maxTelegramMessageLength: 3800 } });
  const sentence = 'هذه جملة تجريبية لاختبار تفريغ ملف مدته ثلاثون دقيقة. ';
  const text = sentence.repeat(400);
  const words = [];
  const segments = [];
  for (let index = 0; index < 3600; index += 1) {
    words.push({
      text: `كلمة${index}`,
      startMs: index * 500,
      endMs: index * 500 + 400,
      segment: Math.floor(index / 60),
    });
  }
  for (let index = 0; index < 60; index += 1) {
    segments.push({
      index,
      text: sentence,
      startMs: index * 30_000,
      endMs: (index + 1) * 30_000,
    });
  }
  const long = {
    ...payload,
    duration_sec: 1800,
    text,
    segments,
    words,
  };
  const txt = formatter.buildDocument('txt', long);
  assert.match(txt.content, /^1\. /);
  const json = JSON.parse(formatter.buildDocument('json', long).content);
  assert.equal(json.duration_sec, 1800);
  assert.equal(json.words.length, 3600);
  const sql = formatter.buildDocument('sql', long).content;
  assert.match(sql, /INSERT INTO transcripts/);
  assert.match(sql, /1800/);
  const srt = formatter.buildDocument('srt', long).content;
  assert.match(srt, /00:29:5[0-9],[0-9]{3}/);
  const vtt = formatter.buildDocument('vtt', long).content;
  assert.match(vtt, /^WEBVTT/);
  const chunks = formatter.buildTextChunks(long, 'ar');
  assert.ok(chunks.length > 1);
  assert.match(chunks[0], /^<b>جزء 1\//);
  assert.ok(chunks.every((chunk) => chunk.length <= 3900));
});

