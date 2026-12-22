import { escapeHtml, formatBytes, formatDuration, truncate } from '../../utils/text.mjs';
import { formatIsoForUser } from '../../utils/time.mjs';
import {
  adminChannelsKeyboard,
  adminPanelKeyboard,
  adminQueueKeyboard,
  adminSettingsKeyboard,
  adminSystemKeyboard,
  adminUserKeyboard,
  adminUsersKeyboard,
  backKeyboard,
} from '../keyboards/index.mjs';

const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 50;
const QUEUE_PAGE_SIZE = 6;
const STAGE_KEYS = {
  download: 'progress.stageDownload',
  convert: 'progress.stageConvert',
  transcribe: 'progress.stageTranscribe',
  send: 'progress.stageSend',
};
const KIND_KEYS = {
  voice: 'admin.stats.kindVoice',
  audio: 'admin.stats.kindAudio',
  video: 'admin.stats.kindVideo',
  video_note: 'admin.stats.kindVideoNote',
  document: 'admin.stats.kindDocument',
  other: 'admin.stats.kindOther',
};

export function createAdminHandlers(deps) {
  const { bot, users, settings, subscription, quota, jobs, broadcast, audit, i18n, logger, config } = deps;
  const pending = new Map();
  let botInstance = bot;

  function prunePending() {
    const now = Date.now();
    for (const [key, value] of pending) {
      if (value.expiresAt < now) pending.delete(key);
    }
    while (pending.size > MAX_PENDING) {
      const oldest = pending.keys().next().value;
      pending.delete(oldest);
    }
  }
  setInterval(prunePending, 60_000).unref?.();

  function requireAdmin(ctx) {
    if (ctx.state?.isAdmin || users.isAdmin(ctx.from?.id)) return true;
    return false;
  }

  async function deny(ctx) {
    await ctx.reply(i18n.t(ctx.state?.language ?? 'ar', 'errors.adminOnly'), { parse_mode: 'HTML' }).catch(() => {});
  }

  async function sendOrEdit(ctx, text, keyboard, { edit = false } = {}) {
    const options = { parse_mode: 'HTML', reply_markup: keyboard, disable_web_page_preview: true };
    if (edit) {
      try {
        await ctx.editMessageText(text, options);
        return;
      } catch {
        // Fall back to a fresh message when the original is too old or unchanged.
      }
    }
    await ctx.reply(text, options);
  }

  async function sendPanel(ctx, { edit = false } = {}) {
    const language = ctx.state.language;
    audit.record(ctx.from.id, 'admin_view_panel', null, {});
    await sendOrEdit(ctx, i18n.t(language, 'admin.panel'), adminPanelKeyboard(i18n, language), { edit });
  }

  function profileText(user, language) {
    const usage = quota.getUsage(user.id);
    const limit = user.is_vip ? i18n.t(language, 'common.unlimited') : formatDuration(quota.dailyLimitSeconds(user), language);
    return i18n.t(language, 'admin.users.profile', {
      id: user.id,
      name: user.first_name ?? '-',
      username: user.username ? `@${user.username}` : '-',
      language: i18n.t(language, `languages.${user.language}`),
      admin: user.is_admin ? i18n.t(language, 'common.yes') : i18n.t(language, 'common.no'),
      banned: user.is_banned ? i18n.t(language, 'common.yes') : i18n.t(language, 'common.no'),
      blocked: user.blocked ? i18n.t(language, 'common.yes') : i18n.t(language, 'common.no'),
      vip: user.is_vip ? i18n.t(language, 'common.yes') : i18n.t(language, 'common.no'),
      freeUsed: user.free_used,
      freeLeft: quota.freeAttemptsRemaining(user),
      used: formatDuration(usage.seconds, language),
      limit,
      format: i18n.t(language, `formats.${user.output_format}`),
      lastSeen: formatIsoForUser(user.last_seen_at, config.timezone, language),
    });
  }

  async function sendUserProfile(ctx, user, { edit = false } = {}) {
    const language = ctx.state.language;
    audit.record(ctx.from.id, 'admin_view_user', String(user.id), {});
    await sendOrEdit(ctx, profileText(user, language), adminUserKeyboard(i18n, language, user), { edit });
  }

  function resolveUser(query) {
    if (!query) return null;
    return users.findUser(query);
  }

  function parseTargetAndCount(match) {
    const parts = String(match ?? '').trim().split(/\s+/).filter(Boolean);
    return { target: parts[0], rest: parts.slice(1) };
  }

  async function sendStats(ctx, { edit = false } = {}) {
    const language = ctx.state.language;
    audit.record(ctx.from.id, 'admin_view_stats', null, {});
    const overall = jobs.globalStats();
    const userStats = users.stats();
    const usage = quota.globalStats();
    const notAvailable = i18n.t(language, 'common.notAvailable');
    const firstAt = overall.firstAt
      ? formatIsoForUser(overall.firstAt, config.timezone, language)
      : notAvailable;
    const lastDoneAt = overall.lastDoneAt
      ? formatIsoForUser(overall.lastDoneAt, config.timezone, language)
      : notAvailable;
    const lines = [
      i18n.t(language, 'admin.stats.title'),
      '',
      i18n.t(language, 'admin.stats.overallTitle'),
      i18n.t(language, 'admin.stats.overallLine', {
        total: overall.total,
        done: overall.done,
        failed: overall.failed,
        cancelled: overall.cancelled,
        active: overall.active,
        files: overall.done,
        minutes: Math.round(overall.doneMinutes),
        duration: formatDuration(overall.doneSeconds, language),
        speed: overall.averageSpeed.toFixed(1),
        firstAt,
        lastDoneAt,
      }),
      '',
      i18n.t(language, 'admin.stats.mediaTitle'),
    ];
    const mediaRows = [
      ['voice', 'admin.stats.kindVoice', overall.media.voice, overall.mediaMinutes.voice],
      ['audio', 'admin.stats.kindAudio', overall.media.audio, overall.mediaMinutes.audio],
      ['video', 'admin.stats.kindVideo', overall.media.video, overall.mediaMinutes.video],
      ['video_note', 'admin.stats.kindVideoNote', overall.media.video_note, overall.mediaMinutes.video_note],
      ['document', 'admin.stats.kindDocument', overall.media.document, overall.mediaMinutes.document],
      ['other', 'admin.stats.kindOther', overall.media.other, overall.mediaMinutes.other],
    ];
    const visibleMedia = mediaRows.filter(([, , count]) => count > 0);
    if (visibleMedia.length === 0) {
      lines.push(i18n.t(language, 'common.none'));
    } else {
      for (const [, labelKey, count, minutes] of visibleMedia) {
        lines.push(
          i18n.t(language, 'admin.stats.mediaLine', {
            kind: i18n.t(language, labelKey),
            count,
            duration: formatDuration(minutes * 60, language),
          }),
        );
      }
    }
    lines.push(
      '',
      i18n.t(language, 'admin.stats.usersTitle'),
      i18n.t(language, 'admin.stats.usersLine', {
        total: userStats.total,
        newToday: userStats.newToday,
        activeToday: userStats.activeToday,
        banned: userStats.banned,
        blocked: userStats.blocked,
      }),
      '',
      i18n.t(language, 'admin.stats.todayTitle'),
      i18n.t(language, 'admin.stats.todayLine', {
        jobs: overall.today.total,
        done: overall.today.done,
        failed: overall.today.failed,
        minutes: (usage.seconds / 60).toFixed(1),
      }),
      '',
      i18n.t(language, 'admin.stats.errorsTitle'),
    );
    if (overall.errors.length === 0) {
      lines.push(i18n.t(language, 'admin.stats.errorsEmpty'));
    } else {
      for (const error of overall.errors.slice(0, 5)) {
        lines.push(i18n.t(language, 'admin.stats.errorLine', { code: error.code, count: error.count }));
      }
    }
    await sendOrEdit(ctx, lines.join('\n'), backKeyboard(i18n, language), { edit });
  }

  async function sendSystem(ctx, { edit = false } = {}) {
    const language = ctx.state.language;
    audit.record(ctx.from.id, 'admin_view_system', null, {});
    const stats = jobs.stats();
    const detected = stats.profile?.detected ?? {};
    const tuning = stats.profile?.tuning ?? {};
    const pools = stats.pools ?? [];
    const activeJobs = jobs.listActive ? jobs.listActive(5) : [];
    const stages = jobs.stageCounts ? jobs.stageCounts() : { transcribe: 0, download: 0, convert: 0, send: 0, other: 0 };
    const preparing = (stages.download ?? 0) + (stages.convert ?? 0) + (stages.other ?? 0);
    const transcribing = stages.transcribe ?? 0;
    const totalSpeed = pools
      .reduce((sum, pool) => sum + (Number(pool.speed) || 0) * Math.max(1, Number(pool.maxWorkers) || 1), 0)
      .toFixed(1);
    const totalActive = (stats.active ?? 0) + (stats.waiting ?? 0);
    const moreActive = Math.max(0, totalActive - activeJobs.length);
    const notAvailable = i18n.t(language, 'common.notAvailable');
    const memoryUsage = process.memoryUsage();
    const textParts = [
      i18n.t(language, 'admin.system.title'),
      '',
      i18n.t(language, 'admin.system.body', {
        cpu: detected.effectiveCpus ?? '?',
        physical: detected.physicalCpus ?? '?',
        quota: detected.cgroupCpuCores ?? notAvailable,
        memory: detected.effectiveMemMb ?? '?',
        memLimit: detected.cgroupMemLimitMb ?? notAvailable,
        disk: detected.diskFreeMb ?? notAvailable,
        workers: tuning.accurateWorkers ?? 1,
        threads: tuning.accurateThreads ?? 4,
        fastWorkers: tuning.fastWorkers ?? 1,
        fastThreads: tuning.fastThreads ?? 4,
        prepare: tuning.prepareConcurrency ?? 1,
        pipeline: tuning.pipelineConcurrency ?? stats.concurrency ?? 1,
        mode: tuning.mode ?? 'auto',
        concurrency: stats.concurrency ?? 1,
        queue: stats.waiting ?? 0,
        active: stats.active ?? 0,
        transcribing,
        preparing,
        totalSpeed,
        rss: Math.round(memoryUsage.rss / 1024 / 1024),
      }),
    ];
    if (pools.length > 0) {
      textParts.push('', i18n.t(language, 'admin.system.poolTitle'));
      for (const pool of pools) {
        textParts.push(
          i18n.t(language, 'admin.system.poolLine', {
            model: pool.model,
            threads: pool.threads,
            workers: pool.workers,
            maxWorkers: pool.maxWorkers,
            busy: pool.busy,
            idle: pool.idle,
            queued: pool.queuedSegments,
            speed: pool.speed,
          }),
        );
      }
    }
    textParts.push('', i18n.t(language, 'admin.system.activeTitle'));
    if (activeJobs.length === 0) {
      textParts.push(i18n.t(language, 'admin.system.activeEmpty'));
    } else {
      for (const job of activeJobs) {
        textParts.push(
          i18n.t(language, 'admin.system.jobLine', {
            id: String(job.id).slice(0, 8),
            userId: job.user_id,
            status: job.status,
            stage: job.stage ?? '-',
            progress: job.progress ?? 0,
          }),
        );
      }
      if (moreActive > 0) {
        textParts.push(i18n.t(language, 'admin.system.moreActive', { count: moreActive }));
      }
    }
    await sendOrEdit(ctx, textParts.join('\n'), adminSystemKeyboard(i18n, language, activeJobs), { edit });
  }

  function stageLabel(language, stage) {
    const key = STAGE_KEYS[stage];
    return key ? i18n.t(language, key) : i18n.t(language, 'common.notAvailable');
  }

  function kindLabel(language, kind) {
    const key = KIND_KEYS[kind] ?? KIND_KEYS.other;
    return i18n.t(language, key);
  }

  function contactHtml(language, requestUser) {
    if (!requestUser) {
      return `<code>?</code> — ${escapeHtml(i18n.t(language, 'admin.queue.userFallback'))}`;
    }
    const userId = Number(requestUser.id);
    const displayName = String(requestUser.first_name ?? '').trim() || i18n.t(language, 'admin.queue.userFallback');
    const escapedName = escapeHtml(displayName);
    const namePart = Number.isSafeInteger(userId) && userId > 0
      ? `<a href="tg://user?id=${userId}">${escapedName}</a>`
      : escapedName;
    const rawUsername = String(requestUser.username ?? '').replace(/^@/, '');
    const usernamePart = /^[A-Za-z0-9_]{3,32}$/.test(rawUsername)
      ? ` (<a href="https://t.me/${rawUsername}">@${escapeHtml(rawUsername)}</a>)`
      : '';
    const idPart = Number.isSafeInteger(userId) && userId > 0 ? ` — ID: <code>${userId}</code>` : '';
    return `${namePart}${usernamePart}${idPart}`;
  }

  async function sendQueue(ctx, { edit = false, page = 1 } = {}) {
    const language = ctx.state.language;
    audit.record(ctx.from.id, 'admin_view_queue', null, { page });
    const summary = jobs.queueSummary();
    const pages = Math.max(1, Math.ceil(summary.total / QUEUE_PAGE_SIZE));
    const current = Math.min(pages, Math.max(1, Number(page) || 1));
    const offset = (current - 1) * QUEUE_PAGE_SIZE;
    const items = summary.total > 0 ? jobs.listQueuePage(QUEUE_PAGE_SIZE, offset) : [];
    const parts = [i18n.t(language, 'admin.queue.title')];
    if (summary.total === 0) {
      parts.push('', i18n.t(language, 'admin.queue.empty'));
    } else {
      parts.push(
        i18n.t(language, 'admin.queue.summary', {
          page: current,
          pages,
          total: summary.total,
          duration: formatDuration(summary.seconds, language),
        }),
      );
      for (let index = 0; index < items.length; index += 1) {
        const job = items[index];
        const number = offset + index + 1;
        const duration = Number(job.duration_sec) > 0
          ? formatDuration(job.duration_sec, language)
          : i18n.t(language, 'common.unknown');
        const size = Number(job.size_bytes) > 0
          ? formatBytes(job.size_bytes, language)
          : i18n.t(language, 'common.unknown');
        const status = i18n.t(
          language,
          job.status === 'processing' ? 'common.processing' : 'common.queued',
        );
        parts.push(
          '',
          `${i18n.t(language, 'admin.queue.jobHeader', {
            index: number,
            id: String(job.id).slice(0, 8),
          })} — ${contactHtml(language, users.getUser(job.user_id))}`,
          i18n.t(language, 'admin.queue.jobMeta', {
            kind: kindLabel(language, job.effective_kind ?? job.media_kind),
            duration,
            size,
          }),
          i18n.t(language, 'admin.queue.jobState', {
            status,
            stage: stageLabel(language, job.stage),
            progress: job.progress ?? 0,
            createdAt: formatIsoForUser(job.created_at, config.timezone, language),
          }),
        );
      }
    }
    await sendOrEdit(ctx, parts.join('\n'), adminQueueKeyboard(i18n, language, {
      page: current,
      pages,
      items,
      startIndex: offset,
    }), { edit });
  }

  async function sendChannels(ctx, { edit = false } = {}) {
    const language = ctx.state.language;
    audit.record(ctx.from.id, 'admin_view_channels', null, {});
    const channels = subscription.listChannels();
    let text = i18n.t(language, 'admin.channels.title');
    if (channels.length === 0) {
      text = `${text}\n\n${i18n.t(language, 'admin.channels.empty')}`;
    } else {
      const lines = channels.map((channel, index) =>
        i18n.t(language, 'admin.channels.line', {
          index: index + 1,
          title: channel.title || channel.chat_id,
          chatId: channel.chat_id,
          status: channel.enabled ? i18n.t(language, 'common.on') : i18n.t(language, 'common.off'),
          required: channel.require_all ? i18n.t(language, 'common.yes') : i18n.t(language, 'common.no'),
        }),
      );
      text = `${text}\n\n${lines.join('\n')}`;
    }
    await sendOrEdit(ctx, text, adminChannelsKeyboard(i18n, language, channels), { edit });
  }

  async function sendSettings(ctx, { edit = false } = {}) {
    const language = ctx.state.language;
    const values = settings.all();
    const text = [
      i18n.t(language, 'admin.settings.title'),
      '',
      i18n.t(language, 'admin.settings.body', {
        freeAttempts: values.free_attempts,
        dailyMinutes: values.daily_minutes,
        maxFileMb: values.max_file_mb,
        maxDurationMin: values.max_duration_min,
        maintenance: values.maintenance ? i18n.t(language, 'common.on') : i18n.t(language, 'common.off'),
        failOpen: values.fail_open ? i18n.t(language, 'common.on') : i18n.t(language, 'common.off'),
        accurateMode: values.accurate_mode ? i18n.t(language, 'common.on') : i18n.t(language, 'common.off'),
        asrLanguage: values.asr_language,
        longFastMode: values.long_fast_threshold_min > 0
          ? i18n.t(language, 'admin.settings.longFastOn', { minutes: values.long_fast_threshold_min })
          : i18n.t(language, 'admin.settings.longFastOff'),
      }),
    ].join('\n');
    await sendOrEdit(ctx, text, adminSettingsKeyboard(i18n, language, values), { edit });
  }

  async function sendLogs(ctx, { edit = false } = {}) {
    const language = ctx.state.language;
    audit.record(ctx.from.id, 'admin_view_logs', null, {});
    const entries = audit.recent(20);
    const lines = entries.map((entry) =>
      i18n.t(language, 'admin.logs.line', {
        time: formatIsoForUser(entry.created_at, config.timezone, language),
        action: entry.action,
        actor: entry.actor_id ?? '-',
        target: truncate(entry.target ?? '-', 40),
      }),
    );
    const text = [
      i18n.t(language, 'admin.logs.title'),
      '',
      lines.length ? lines.join('\n') : i18n.t(language, 'admin.logs.empty'),
    ].join('\n');
    await sendOrEdit(ctx, text, backKeyboard(i18n, language), { edit });
  }

  async function testChannel(channel) {
    let botId = botInstance.botInfo?.id;
    if (!botId) {
      const me = await botInstance.api.getMe();
      botId = me.id;
    }
    try {
      const member = await botInstance.api.getChatMember(channel.chat_id, botId);
      const status = String(member?.status ?? '');
      // getChatMember for arbitrary users requires the bot to be an
      // administrator; "member" is not enough and causes CHAT_ADMIN_REQUIRED.
      const ok = ['creator', 'administrator'].includes(status);
      if (!ok) {
        subscription.markError(channel.id, `bot status: ${status}; administrator required`);
        return { ok: false, error: `bot status: ${status}; administrator required` };
      }
      subscription.markError(channel.id, null);
      return { ok: true, status };
    } catch (error) {
      const description = String(error?.description ?? error?.message ?? 'unknown');
      subscription.markError(channel.id, description);
      return { ok: false, error: description };
    }
  }

  bot.command('admin', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    await sendPanel(ctx);
  });

  bot.command('adminhelp', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const language = ctx.state.language;
    await ctx.reply(`${i18n.t(language, 'admin.help.title')}\n\n${i18n.t(language, 'admin.help.body')}`, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  });

  bot.command('stats', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    await sendStats(ctx);
  });

  bot.command('system', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    await sendSystem(ctx);
  });

  bot.command('queue', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const page = Number(String(ctx.match ?? '').trim()) || 1;
    await sendQueue(ctx, { page });
  });

  bot.command('user', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const { target } = parseTargetAndCount(ctx.match);
    if (!target) {
      pending.set(ctx.from.id, { action: 'lookup', expiresAt: Date.now() + PENDING_TTL_MS });
      await ctx.reply(i18n.t(ctx.state.language, 'admin.users.prompt'), { parse_mode: 'HTML' });
      return;
    }
    const user = resolveUser(target);
    if (!user) {
      await ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
      return;
    }
    await sendUserProfile(ctx, user);
  });

  bot.command('ban', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const user = resolveUser(parseTargetAndCount(ctx.match).target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    users.setBanned(user.id, true);
    const active = jobs.findActiveForUser(user.id);
    if (active) await jobs.cancel(active.id, user.id, { isAdmin: true });
    audit.record(ctx.from.id, 'admin_ban', String(user.id), {});
    await ctx.reply(i18n.t(ctx.state.language, 'admin.users.banned'), { parse_mode: 'HTML' });
  });

  bot.command('unban', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const user = resolveUser(parseTargetAndCount(ctx.match).target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    users.setBanned(user.id, false);
    audit.record(ctx.from.id, 'admin_unban', String(user.id), {});
    await ctx.reply(i18n.t(ctx.state.language, 'admin.users.unbanned'), { parse_mode: 'HTML' });
  });

  bot.command('grant', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const { target, rest } = parseTargetAndCount(ctx.match);
    const user = resolveUser(target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    const count = Math.max(1, Math.min(1000, Number(rest[0]) || 1));
    users.grantAttempts(user.id, count);
    audit.record(ctx.from.id, 'admin_grant', String(user.id), { count });
    await ctx.reply(i18n.t(ctx.state.language, 'admin.users.granted', { count }), { parse_mode: 'HTML' });
  });

  bot.command('setquota', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const { target, rest } = parseTargetAndCount(ctx.match);
    const user = resolveUser(target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    const value = rest[0];
    try {
      const minutes = value === 'off' || value === undefined ? null : Number(value);
      users.setDailyMinutes(user.id, minutes);
      audit.record(ctx.from.id, 'admin_setquota', String(user.id), { minutes });
      await ctx.reply(i18n.t(ctx.state.language, 'admin.users.quotaSet', { minutes: minutes ?? i18n.t(ctx.state.language, 'common.none') }), { parse_mode: 'HTML' });
    } catch {
      await ctx.reply(i18n.t(ctx.state.language, 'admin.settings.invalid', { key: 'daily_minutes' }), { parse_mode: 'HTML' });
    }
  });

  bot.command('resetusage', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const user = resolveUser(parseTargetAndCount(ctx.match).target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    quota.resetUsage(user.id);
    audit.record(ctx.from.id, 'admin_reset_usage', String(user.id), {});
    await ctx.reply(i18n.t(ctx.state.language, 'admin.users.reset'), { parse_mode: 'HTML' });
  });

  bot.command('resetfree', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const user = resolveUser(parseTargetAndCount(ctx.match).target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    users.resetFreeUsed(user.id);
    audit.record(ctx.from.id, 'admin_reset_free', String(user.id), {});
    await ctx.reply(i18n.t(ctx.state.language, 'admin.users.reset'), { parse_mode: 'HTML' });
  });

  bot.command('vip', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const { target, rest } = parseTargetAndCount(ctx.match);
    const user = resolveUser(target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    const enabled = ['on', '1', 'true', 'yes'].includes(String(rest[0]).toLowerCase());
    users.setVip(user.id, enabled);
    audit.record(ctx.from.id, enabled ? 'admin_vip_on' : 'admin_vip_off', String(user.id), {});
    await ctx.reply(i18n.t(ctx.state.language, enabled ? 'admin.users.vipOn' : 'admin.users.vipOff'), { parse_mode: 'HTML' });
  });

  bot.command('mute', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const { target, rest } = parseTargetAndCount(ctx.match);
    const user = resolveUser(target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    const minutes = Math.max(1, Math.min(10_080, Number(rest[0]) || 10));
    const until = Date.now() + minutes * 60_000;
    users.mute(user.id, until);
    audit.record(ctx.from.id, 'admin_mute', String(user.id), { minutes });
    await ctx.reply(i18n.t(ctx.state.language, 'admin.users.muted', { minutes }), { parse_mode: 'HTML' });
  });

  bot.command('unmute', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const user = resolveUser(parseTargetAndCount(ctx.match).target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    users.mute(user.id, null);
    audit.record(ctx.from.id, 'admin_unmute', String(user.id), {});
    await ctx.reply(i18n.t(ctx.state.language, 'admin.users.unmuted'), { parse_mode: 'HTML' });
  });

  bot.command('addadmin', async (ctx) => {    if (!requireAdmin(ctx)) return deny(ctx);
    const user = resolveUser(parseTargetAndCount(ctx.match).target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    users.addAdmin(user.id, ctx.from.id);
    audit.record(ctx.from.id, 'admin_add_admin', String(user.id), {});
    await ctx.reply(i18n.t(ctx.state.language, 'admin.users.adminAdded'), { parse_mode: 'HTML' });
  });

  bot.command('deladmin', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const user = resolveUser(parseTargetAndCount(ctx.match).target);
    if (!user) return ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
    if (config.adminIds.includes(user.id)) {
      await ctx.reply(i18n.t(ctx.state.language, 'admin.users.envAdmin'), { parse_mode: 'HTML' });
      return;
    }
    users.removeAdmin(user.id);
    audit.record(ctx.from.id, 'admin_remove_admin', String(user.id), {});
    await ctx.reply(i18n.t(ctx.state.language, 'admin.users.adminRemoved'), { parse_mode: 'HTML' });
  });

  bot.command('set', async (ctx) => {    if (!requireAdmin(ctx)) return deny(ctx);
    const { target: key, rest } = parseTargetAndCount(ctx.match);
    const value = rest.join(' ');
    try {
      const updated = settings.set(key, value);
      audit.record(ctx.from.id, 'admin_setting', key, { value: updated });
      await ctx.reply(i18n.t(ctx.state.language, 'admin.settings.updated', { key, value: String(updated) }), { parse_mode: 'HTML' });
    } catch {
      await ctx.reply(i18n.t(ctx.state.language, 'admin.settings.invalid', { key: key || '?' }), { parse_mode: 'HTML' });
    }
  });

  bot.command('channels', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    await sendChannels(ctx);
  });

  bot.command('addchannel', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const { target, rest } = parseTargetAndCount(ctx.match);
    if (!target) return sendChannels(ctx);
    try {
      const channel = subscription.addChannel(target, { inviteLink: rest[0] ?? null });
      audit.record(ctx.from.id, 'admin_add_channel', channel.chat_id, { title: channel.title });
      await ctx.reply(i18n.t(ctx.state.language, 'admin.channels.added'), { parse_mode: 'HTML' });
      const test = await testChannel(channel);
      if (!test.ok) {
        await ctx.reply(i18n.t(ctx.state.language, 'admin.channels.testFail', { error: test.error }), {
          parse_mode: 'HTML',
        });
      }
      await sendChannels(ctx);
    } catch (error) {
      await ctx.reply(
        i18n.t(ctx.state.language, 'admin.channels.addFailed', { error: truncate(error.message, 300) }),
        { parse_mode: 'HTML' },
      );
    }
  });

  bot.command('delchannel', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const id = Number(parseTargetAndCount(ctx.match).target);
    const channel = subscription.removeChannel(id);
    if (!channel) return ctx.reply(i18n.t(ctx.state.language, 'admin.channels.notFound'), { parse_mode: 'HTML' });
    audit.record(ctx.from.id, 'admin_remove_channel', channel.chat_id, {});
    await ctx.reply(i18n.t(ctx.state.language, 'admin.channels.removed'), { parse_mode: 'HTML' });
  });

  bot.command('togglechannel', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const id = Number(parseTargetAndCount(ctx.match).target);
    const channel = subscription.listChannels().find((item) => item.id === id);
    if (!channel) return ctx.reply(i18n.t(ctx.state.language, 'admin.channels.notFound'), { parse_mode: 'HTML' });
    subscription.setEnabled(id, !channel.enabled);
    audit.record(ctx.from.id, 'admin_toggle_channel', channel.chat_id, { enabled: !channel.enabled });
    await ctx.reply(i18n.t(ctx.state.language, 'admin.channels.toggled'), { parse_mode: 'HTML' });
  });

  bot.command('requireall', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const { target, rest } = parseTargetAndCount(ctx.match);
    const id = Number(target);
    const channel = subscription.listChannels().find((item) => item.id === id);
    if (!channel) return ctx.reply(i18n.t(ctx.state.language, 'admin.channels.notFound'), { parse_mode: 'HTML' });
    const required = ['on', '1', 'true', 'yes'].includes(String(rest[0]).toLowerCase());
    subscription.setRequireAll(id, required);
    audit.record(ctx.from.id, 'admin_requireall_channel', channel.chat_id, { required });
    await ctx.reply(i18n.t(ctx.state.language, 'admin.channels.required'), { parse_mode: 'HTML' });
  });

  bot.command('testchannel', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    const id = Number(parseTargetAndCount(ctx.match).target);
    const channel = subscription.listChannels().find((item) => item.id === id);
    if (!channel) return ctx.reply(i18n.t(ctx.state.language, 'admin.channels.notFound'), { parse_mode: 'HTML' });
    const result = await testChannel(channel);
    const key = result.ok ? 'admin.channels.testOk' : 'admin.channels.testFail';
    await ctx.reply(i18n.t(ctx.state.language, key, { error: result.error ?? '' }), { parse_mode: 'HTML' });
  });

  bot.command('logs', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    await sendLogs(ctx);
  });

  bot.command('broadcast', async (ctx) => {
    if (!requireAdmin(ctx)) return deny(ctx);
    pending.set(ctx.from.id, { action: 'broadcast', expiresAt: Date.now() + PENDING_TTL_MS });
    await ctx.reply(i18n.t(ctx.state.language, 'admin.broadcast.prompt'), { parse_mode: 'HTML' });
  });

  // Admin pending-state middleware must run before the general text/media handlers.
  bot.on('message', async (ctx, next) => {
    if (!ctx.from || !requireAdmin(ctx)) return next();
    const state = pending.get(ctx.from.id);
    if (!state || state.expiresAt < Date.now()) {
      if (state) pending.delete(ctx.from.id);
      return next();
    }
    const text = ctx.message?.text ?? '';
    if (text.startsWith('/cancel')) {
      pending.delete(ctx.from.id);
      await ctx.reply(i18n.t(ctx.state.language, 'admin.broadcast.cancelled'), { parse_mode: 'HTML' });
      return;
    }
    if (state.action === 'lookup') {
      pending.delete(ctx.from.id);
      const user = resolveUser(text.trim());
      if (!user) {
        await ctx.reply(i18n.t(ctx.state.language, 'admin.users.notFound'), { parse_mode: 'HTML' });
        return;
      }
      await sendUserProfile(ctx, user);
      return;
    }
    if (state.action === 'broadcast') {
      pending.delete(ctx.from.id);
      let created;
      try {
        created = broadcast.create(ctx.from.id, ctx.chat.id, ctx.message.message_id);
      } catch (error) {
        logger.error({ err: error, adminId: ctx.from.id }, 'failed to create broadcast');
        await ctx.reply(i18n.t(ctx.state.language, 'errors.generic', { errorId: 'broadcast' }), {
          parse_mode: 'HTML',
        });
        return;
      }
      if (created.alreadyRunning) {
        await ctx.reply(i18n.t(ctx.state.language, 'admin.broadcast.already', { id: created.broadcast.id }), {
          parse_mode: 'HTML',
        });
        broadcast.runPending().catch((error) => logger.error({ err: error }, 'broadcast resume failed'));
        return;
      }
      audit.record(ctx.from.id, 'admin_broadcast', String(created.broadcast.id), {
        total: created.broadcast.total,
      });
      await ctx.reply(
        i18n.t(ctx.state.language, 'admin.broadcast.started', {
          id: created.broadcast.id,
          total: created.broadcast.total,
        }),
        { parse_mode: 'HTML' },
      );
      broadcast.runPending().catch((error) => logger.error({ err: error }, 'broadcast run failed'));
      return;
    }
    pending.delete(ctx.from.id);
    return next();
  });

  async function handleCallback(ctx, parsed) {
    if (!requireAdmin(ctx)) {
      await ctx.answerCallbackQuery({ text: i18n.t(ctx.state.language, 'errors.adminOnly'), show_alert: true });
      return;
    }
    const language = ctx.state.language;
    await ctx.answerCallbackQuery().catch(() => {});
    try {
      switch (parsed.action) {
        case 'panel':
          await sendPanel(ctx, { edit: true });
          return;
        case 'stats':
          await sendStats(ctx, { edit: true });
          return;
        case 'system':
          await sendSystem(ctx, { edit: true });
          return;
        case 'queue': {
          const page = Number(parsed.arg) || 1;
          await sendQueue(ctx, { edit: true, page });
          return;
        }
        case 'canceljob': {
          const job = jobs.get(parsed.arg);
          if (job) {
            await jobs.cancel(job.id, job.user_id, { isAdmin: true });
            audit.record(ctx.from.id, 'admin_cancel_job', job.id, { via: 'button' });
          }
          const returnPage = parsed.args?.[1];
          if (returnPage) await sendQueue(ctx, { edit: true, page: Number(returnPage) || 1 });
          else await sendSystem(ctx, { edit: true });
          return;
        }
        case 'users': {
          const pageSize = 10;
          const total = users.stats().total;
          const pages = Math.max(1, Math.ceil(total / pageSize));
          const page = Math.min(pages, Math.max(1, Number(parsed.arg) || 1));
          const recent = users.page((page - 1) * pageSize, pageSize);
          const list = recent
            .map((user) => `• <code>${user.id}</code> @${user.username ?? '-'} — ${user.is_banned ? '🚫' : '✅'}`)
            .join('\n');
          await sendOrEdit(
            ctx,
            [
              i18n.t(language, 'admin.users.title'),
              i18n.t(language, 'admin.users.page', { page, pages }),
              '',
              list || i18n.t(language, 'common.none'),
              '',
              i18n.t(language, 'admin.users.help'),
            ].join('\n'),
            adminUsersKeyboard(i18n, language, page, pages),
            { edit: true },
          );
          return;
        }
        case 'channels':
          await sendChannels(ctx, { edit: true });
          return;
        case 'settings':
          await sendSettings(ctx, { edit: true });
          return;
        case 'logs':
          await sendLogs(ctx, { edit: true });
          return;
        case 'broadcast':
          pending.set(ctx.from.id, { action: 'broadcast', expiresAt: Date.now() + PENDING_TTL_MS });
          await sendOrEdit(ctx, i18n.t(language, 'admin.broadcast.prompt'), backKeyboard(i18n, language), {
            edit: true,
          });
          return;
        case 'user': {
          const user = users.getUser(parsed.arg);
          if (!user) {
            await ctx.reply(i18n.t(language, 'admin.users.notFound'), { parse_mode: 'HTML' });
            return;
          }
          await sendUserProfile(ctx, user, { edit: true });
          return;
        }
        case 'ban':
        case 'unban': {
          const user = users.getUser(parsed.arg);
          if (!user) return;
          const banned = parsed.action === 'ban';
          users.setBanned(user.id, banned);
          if (banned) {
            const active = jobs.findActiveForUser(user.id);
            if (active) await jobs.cancel(active.id, user.id, { isAdmin: true });
          }
          audit.record(ctx.from.id, banned ? 'admin_ban' : 'admin_unban', String(user.id), { via: 'button' });
          const updated = users.getUser(user.id);
          await sendUserProfile(ctx, updated, { edit: true });
          return;
        }
        case 'reset': {
          const user = users.getUser(parsed.arg);
          if (!user) return;
          quota.resetUsage(user.id);
          audit.record(ctx.from.id, 'admin_reset_usage', String(user.id), { via: 'button' });
          await sendUserProfile(ctx, user, { edit: true });
          return;
        }
        case 'grant': {
          const user = users.getUser(parsed.arg);
          if (!user) return;
          users.grantAttempts(user.id, 1);
          audit.record(ctx.from.id, 'admin_grant', String(user.id), { count: 1, via: 'button' });
          await sendUserProfile(ctx, user, { edit: true });
          return;
        }
        case 'toggle': {
          const id = Number(parsed.arg);
          const channel = subscription.listChannels().find((item) => item.id === id);
          if (!channel) return;
          subscription.setEnabled(id, !channel.enabled);
          audit.record(ctx.from.id, 'admin_toggle_channel', channel.chat_id, { enabled: !channel.enabled });
          await sendChannels(ctx, { edit: true });
          return;
        }
        case 'remove': {
          const id = Number(parsed.arg);
          const channel = subscription.removeChannel(id);
          if (channel) audit.record(ctx.from.id, 'admin_remove_channel', channel.chat_id, { via: 'button' });
          await sendChannels(ctx, { edit: true });
          return;
        }
        case 'test': {
          const id = Number(parsed.arg);
          const channel = subscription.listChannels().find((item) => item.id === id);
          if (!channel) {
            await ctx.reply(i18n.t(language, 'admin.channels.notFound'), { parse_mode: 'HTML' });
            return;
          }
          const result = await testChannel(channel);
          await ctx.reply(
            i18n.t(language, result.ok ? 'admin.channels.testOk' : 'admin.channels.testFail', {
              error: result.error ?? '',
            }),
            { parse_mode: 'HTML' },
          );
          await sendChannels(ctx, { edit: true });
          return;
        }
        case 'set': {
          const [key, value] = parsed.args ?? [];
          if (!['maintenance', 'fail_open', 'accurate_mode', 'long_fast_threshold_min'].includes(key)) {
            await ctx.reply(i18n.t(language, 'admin.settings.unknown'), { parse_mode: 'HTML' });
            return;
          }
          const updated = settings.set(key, value);
          audit.record(ctx.from.id, 'admin_setting', key, { value: updated, via: 'button' });
          await sendSettings(ctx, { edit: true });
          return;
        }
        default:
          await ctx.reply(i18n.t(language, 'errors.callbackInvalid'), { parse_mode: 'HTML' });
      }
    } catch (error) {
      logger.error({ err: error, adminId: ctx.from.id, action: parsed.action }, 'admin callback failed');
      await ctx
        .reply(i18n.t(language, 'errors.generic', { errorId: 'admin' }), { parse_mode: 'HTML' })
        .catch(() => {});
    }
  }

  return { handleCallback, sendPanel, sendStats, sendSystem, sendQueue, sendChannels, sendSettings, sendLogs };
}
