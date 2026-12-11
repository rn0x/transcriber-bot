import { AppError } from '../../utils/errors.mjs';
import { formatDuration } from '../../utils/text.mjs';
import { getMediaDescriptor, queueEstimate, sendSubscriptionPrompt } from '../helpers.mjs';
import { cancelKeyboard } from '../keyboards/index.mjs';

export function registerMediaHandlers(bot, deps) {
  const { jobs, users, quota, subscription, settings, rateLimiter, i18n, logger, audit, config } = deps;

  function mediaLimitOptions() {
    return {
      maxMb: settings.get('max_file_mb'),
      maxDurationMin: settings.get('max_duration_min'),
    };
  }

  async function rejectRateLimit(ctx, result) {
    const language = ctx.state.language;
    let key = 'errors.rateLimited';
    if (result.action === 'ban') key = 'errors.rateBanned';
    else if (result.action === 'mute') key = 'errors.rateMuted';
    else if (result.action === 'warn') key = 'errors.rateWarning';
    const params = result.action === 'warn' ? { count: result.count } : {};
    await ctx.reply(i18n.t(language, key, params), { parse_mode: 'HTML' });
  }

  bot.on('message', async (ctx) => {
    const message = ctx.message;
    if (!message || message.text) return;
    const user = ctx.state.user;
    const language = ctx.state.language;

    const limits = mediaLimitOptions();
    const descriptor = getMediaDescriptor(message, limits);
    if (!descriptor) {
      // Photos, stickers and unsupported documents land here.
      await ctx.reply(i18n.t(language, 'media.unsupported'), { parse_mode: 'HTML' });
      return;
    }
    if (ctx.chat.type !== 'private') {
      await ctx.reply(i18n.t(language, 'media.privateOnly'), { parse_mode: 'HTML' });
      return;
    }
    if (descriptor.exceedsSize) {
      await ctx.reply(i18n.t(language, 'media.tooLarge', { maxMb: limits.maxMb }), { parse_mode: 'HTML' });
      return;
    }
    if (descriptor.exceedsDuration) {
      await ctx.reply(i18n.t(language, 'media.durationTooLong', { maxDurationMin: limits.maxDurationMin }), {
        parse_mode: 'HTML',
      });
      return;
    }

    const cached = jobs.findCachedResult(descriptor.fileUniqueId, user.id);
    if (cached) {
      await ctx.reply(i18n.t(language, 'queue.cacheHit'), { parse_mode: 'HTML' });
      await jobs.sendCachedResult({
        chatId: ctx.chat.id,
        messageId: null,
        user,
        cached,
        sourceJob: { id: cached.payload.job_id ?? 'cached' },
      });
      return;
    }

    const privileged = user.is_vip || ctx.state.isAdmin;
    let subscribed = false;
    if (!privileged && quota.freeAttemptsExhausted(user)) {
      const check = await subscription.check(user.id);
      if (!check.ok) {
        if (check.unavailable && check.failOpen) {
          await ctx.reply(i18n.t(language, 'subscription.failOpen'), { parse_mode: 'HTML' });
          subscribed = true;
        } else if (check.unavailable) {
          await ctx.reply(i18n.t(language, 'subscription.unavailable'), { parse_mode: 'HTML' });
          return;
        } else {
          await sendSubscriptionPrompt(ctx.api, i18n, language, check, ctx.chat.id);
          return;
        }
      } else {
        subscribed = true;
      }
    }

    if (!privileged) {
      const durationSec = descriptor.duration || 0;
      if (durationSec > 0) {
        const quotaCheck = quota.check(user, durationSec, { subscribed });
        if (!quotaCheck.ok) {
          await ctx.reply(
            i18n.t(language, 'quota.insufficient', {
              duration: formatDuration(durationSec, language),
              remaining: formatDuration(quotaCheck.remainingSec, language),
            }),
            { parse_mode: 'HTML' },
          );
          return;
        }
      }
    }

    const jobRate = rateLimiter.checkJob(user.id);
    if (!jobRate.allowed) {
      await rejectRateLimit(ctx, jobRate);
      return;
    }

    let created;
    try {
      created = jobs.enqueue({
        user,
        chatId: ctx.chat.id,
        messageId: null,
        media: descriptor,
        outputFormat: user.output_format ?? 'text',
      });
    } catch (error) {
      const languageNow = ctx.state.language;
      if (error instanceof AppError && error.userKey?.startsWith('queue.')) {
        await ctx.reply(i18n.t(languageNow, error.userKey), { parse_mode: 'HTML' });
      } else if (error instanceof AppError && error.code === 'QUEUE_FULL') {
        await ctx.reply(i18n.t(languageNow, 'queue.full', { max: config.maxQueue }), {
          parse_mode: 'HTML',
        });
      } else {
        logger.error({ err: error, userId: user.id }, 'failed to enqueue job');
        await ctx.reply(i18n.t(languageNow, 'errors.generic', { errorId: 'enqueue' }), { parse_mode: 'HTML' });
      }
      return;
    }

    const { job } = created;
    const position = Math.max(1, jobs.activeCount() + 1);
    const estimate = queueEstimate({ position, durationSec: descriptor.duration, language });
    let statusMessage;
    try {
      statusMessage = await ctx.reply(
        i18n.t(language, 'queue.queued', {
          position,
          estimate,
        }),
        {
          parse_mode: 'HTML',
          reply_markup: cancelKeyboard(i18n, language, job.id),
        },
      );
      jobs.markMessage(job.id, statusMessage.message_id);
    } catch (error) {
      logger.warn({ err: error, jobId: job.id }, 'failed to send queued message');
    }
    created.start();
    audit.record(user.id, 'job_enqueued', job.id, {
      kind: descriptor.kind,
      size: descriptor.size,
      duration: descriptor.duration,
    });
    logger.info(
      { jobId: job.id, userId: user.id, kind: descriptor.kind, size: descriptor.size, duration: descriptor.duration },
      'job enqueued',
    );
  });
}
