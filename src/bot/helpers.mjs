import { escapeHtml, formatDuration } from '../utils/text.mjs';
import { subscriptionKeyboard } from './keyboards/index.mjs';

const AUDIO_VIDEO_EXTENSIONS =
  /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|wma|amr|mp4|m4v|mkv|webm|mov|avi|3gp|mpeg|mpg|ts|flv)$/i;

export function getMediaDescriptor(message, { maxMb, maxDurationMin }) {
  if (!message) return null;
  const maxBytes = maxMb * 1024 * 1024;
  const maxSeconds = maxDurationMin * 60;
  const candidates = [];

  if (message.voice) {
    candidates.push({
      kind: 'voice',
      ...message.voice,
      file_name: `voice-${message.voice.file_unique_id}.oga`,
      mime_type: message.voice.mime_type ?? 'audio/ogg',
      duration: message.voice.duration,
    });
  }
  if (message.audio) {
    candidates.push({ kind: 'audio', ...message.audio });
  }
  if (message.video) {
    candidates.push({ kind: 'video', ...message.video });
  }
  if (message.video_note) {
    candidates.push({
      kind: 'video_note',
      ...message.video_note,
      file_name: `video-note-${message.video_note.file_unique_id}.mp4`,
      mime_type: message.video_note.mime_type ?? 'video/mp4',
      duration: message.video_note.duration,
    });
  }
  if (message.document) {
    const document = message.document;
    const mime = String(document.mime_type ?? '').toLowerCase();
    const name = String(document.file_name ?? '');
    const looksAudioVideo =
      mime.startsWith('audio/') || mime.startsWith('video/') || AUDIO_VIDEO_EXTENSIONS.test(name);
    if (looksAudioVideo) candidates.push({ kind: 'document', ...document });
  }

  if (candidates.length === 0) return null;
  // Telegram can attach a document to an audio message; prefer the richest match.
  const media = candidates.find((item) => item.kind !== 'document') ?? candidates[0];
  if (!media.file_id) return null;

  const size = Number(media.file_size) || 0;
  const duration = Number(media.duration) || 0;
  return {
    kind: media.kind,
    fileId: media.file_id,
    fileUniqueId: media.file_unique_id ?? null,
    fileName: media.file_name ?? `${media.kind}-${media.file_unique_id ?? 'media'}`,
    mimeType: media.mime_type ?? 'application/octet-stream',
    size,
    duration,
    exceedsSize: size > maxBytes,
    exceedsDuration: duration > maxSeconds,
    maxMb,
    maxDurationMin,
  };
}

export function queueEstimate({ position, durationSec, language = 'ar', etaSec, audioAheadSec }) {
  const estimatedSeconds = Number.isFinite(Number(etaSec))
    ? Number(etaSec)
    : Math.max(8, (Number(durationSec) || 60) / 5 + 10 + Math.max(0, Number(position) - 1) * 15);
  const rounded = Math.max(3, Math.ceil(estimatedSeconds / 5) * 5);
  // Keep the audio-ahead value available to callers that show it separately.
  void audioAheadSec;
  return formatDuration(rounded, language);
}

export function isPrivateChat(ctx) {
  return ctx.chat?.type === 'private';
}

export function parseCallbackData(data) {
  const raw = String(data ?? '');
  if (raw.length > 64) return null;
  if (/^lang:(ar|en)$/.test(raw)) return { type: 'lang', language: raw.slice(5) };
  if (/^settings:(language|format|asr)$/.test(raw)) return { type: 'settings', action: raw.slice(9) };
  if (/^settings:setlang:(ar|en)$/.test(raw)) return { type: 'settings', action: 'setlang', value: raw.split(':')[2] };
  if (/^settings:setformat:(text|txt|json|sql|srt|vtt)$/.test(raw)) {
    return { type: 'settings', action: 'setformat', value: raw.split(':')[2] };
  }
  if (/^settings:setasr:(auto|ar|en|fr|de|it|es|pt|el|nl|pl|zh|ja|ko|vi)$/.test(raw)) {
    return { type: 'settings', action: 'setasr', value: raw.split(':')[2] };
  }
  const pickMatch = /^picklang:([a-f0-9]{16}):(auto|ar|en|fr|de|it|es|pt|el|nl|pl|zh|ja|ko|vi)$/.exec(raw);
  if (pickMatch) return { type: 'picklang', token: pickMatch[1], language: pickMatch[2] };
  if (/^sub:check$/.test(raw)) return { type: 'sub' };
  const formatMatch = /^fmt:([A-Za-z0-9_-]{6,64}):(text|txt|json|sql|srt|vtt)$/.exec(raw);
  if (formatMatch) return { type: 'fmt', jobId: formatMatch[1], format: formatMatch[2] };
  const cancelMatch = /^cancel:([A-Za-z0-9_-]{6,64})$/.exec(raw);
  if (cancelMatch) return { type: 'cancel', jobId: cancelMatch[1] };
  const adminMatch = /^admin:([a-z_]{2,32})(?::([A-Za-z0-9_-]{1,40}))?(?::([A-Za-z0-9_-]{1,40}))?$/.exec(raw);
  if (adminMatch) {
    const args = [adminMatch[2], adminMatch[3]].filter((value) => value !== undefined);
    return { type: 'admin', action: adminMatch[1], arg: args[0] ?? null, args };
  }
  return null;
}

export function createAdminNotifier({ api, users, i18n, logger }) {
  async function sendToAdmins(key, params = {}) {
    const ids = users.adminIds();
    let delivered = 0;
    for (const id of ids) {
      try {
        const language = users.getUser(id)?.language ?? 'ar';
        const text = i18n.t(language, key, params);
        await api.sendMessage(id, text, { parse_mode: 'HTML', disable_web_page_preview: true });
        delivered += 1;
      } catch (error) {
        logger.warn({ err: error, adminId: id }, 'failed to notify admin');
      }
    }
    return delivered;
  }
  return { sendToAdmins };
}

export async function safeEdit(api, chatId, messageId, text, extra = {}) {  if (!messageId) return null;
  try {
    return await api.editMessageText(chatId, messageId, text, {
      parse_mode: 'HTML',
      ...extra,
    });
  } catch (error) {
    const description = String(error?.description ?? error?.message ?? '');
    if (/message is not modified/i.test(description)) return null;
    throw error;
  }
}

export function buildProgressText(i18n, language, { percent, stage, segment, total, eta }) {
  const lines = [i18n.t(language, 'progress.title', { percent: Math.round(percent) })];
  if (stage) lines.push(i18n.t(language, `progress.stage${stage}`));
  if (segment && total) lines.push(i18n.t(language, 'progress.segment', { current: segment, total }));
  if (eta) lines.push(i18n.t(language, 'progress.eta', { eta }));
  return lines.join('\n');
}

export function rateLimitMessage(i18n, language, result) {
  const seconds = Math.max(1, Math.ceil((Number(result.retryAfterMs) || 0) / 1000));
  let key = 'errors.rateMessageTooFast';
  if (result.reason === 'too_many') key = 'errors.rateTooMany';
  else if (result.kind === 'job') key = 'errors.rateJobTooFast';

  const lines = [i18n.t(language, key, { seconds })];
  if (result.action === 'warn') {
    lines.push(i18n.t(language, 'errors.rateWarningCount', { count: result.count }));
  } else if (result.action === 'mute') {
    lines.push(i18n.t(language, 'errors.rateMuteCount', { count: result.count }));
  } else if (result.action === 'ban') {
    lines.push(i18n.t(language, 'errors.rateBanCount', { count: result.count }));
  }
  return lines.join('\n\n');
}

export function channelStatusLines(i18n, language, check) {
  const channels = check.channels ?? [];
  if (channels.length === 0) return [];
  return [
    '',
    i18n.t(language, 'subscription.channelStatus'),
    ...channels.map((channel) => {
      let mark = '❌';
      let statusKey = 'subscription.missing';
      if (channel.unavailable) {
        mark = '⚠️';
        statusKey = 'subscription.error';
      } else if (channel.ok) {
        mark = '✅';
        statusKey = 'subscription.joined';
      }
      return `${mark} ${escapeHtml(channel.title || channel.chatId)} — ${i18n.t(language, statusKey)}`;
    }),
  ];
}

export async function sendSubscriptionPrompt(api, i18n, language, check, chatId, { showStatus = false } = {}) {
  const bodyKey = check.requiredMissing?.length ? 'subscription.bodyRequired' : 'subscription.bodyOptional';
  const lines = [i18n.t(language, 'subscription.title'), '', i18n.t(language, bodyKey)];
  if (showStatus) {
    lines.push(...channelStatusLines(i18n, language, check));
  } else {
    const missing = check.requiredMissing?.length ? check.requiredMissing : (check.missing ?? []);
    if (missing.length > 0) {
      lines.push('', ...missing.map((channel) => `• ${escapeHtml(channel.title || channel.chat_id)}`));
    }
  }
  return api.sendMessage(chatId, lines.join('\n'), {
    parse_mode: 'HTML',
    reply_markup: subscriptionKeyboard(i18n, language, check),
    disable_web_page_preview: true,
  });
}
