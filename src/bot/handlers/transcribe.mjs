import { formatDuration } from '../../utils/text.mjs';
import { getMediaDescriptor, sendSubscriptionPrompt } from '../helpers.mjs';
import { languagePickKeyboard } from '../keyboards/index.mjs';

export function registerMediaHandlers(bot, deps) {
  const { quota, subscription, settings, i18n, logger, audit, mediaPicker } = deps;

  function mediaLimitOptions() {
    return {
      maxMb: settings.get('max_file_mb'),
      maxDurationMin: settings.get('max_duration_min'),
    };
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

    const privileged = user.is_vip || ctx.state.isAdmin;
    let subscribed = false;
    if (!privileged && quota.freeAttemptsExhausted(user)) {
      const check = await subscription.check(user.id);
      if (!check.ok) {
        if (check.noChannels) {
          await ctx.reply(i18n.t(language, 'subscription.noChannelsBlocked'), { parse_mode: 'HTML' });
          return;
        }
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

    const defaultAsr = user.asr_language || settings.get('asr_language');
    const token = mediaPicker.put(user.id, {
      chatId: ctx.chat.id,
      descriptor,
      outputFormat: user.output_format ?? 'text',
    });

    try {
      await ctx.reply(i18n.t(language, 'languagePick.title'), {
        parse_mode: 'HTML',
        reply_markup: languagePickKeyboard(i18n, language, token, defaultAsr),
      });
    } catch (error) {
      logger.warn({ err: error, userId: user.id }, 'failed to send language picker');
      return;
    }
    audit.record(user.id, 'media_language_prompt', token, {
      kind: descriptor.kind,
      size: descriptor.size,
      duration: descriptor.duration,
    });
    logger.info(
      { userId: user.id, kind: descriptor.kind, size: descriptor.size, duration: descriptor.duration },
      'language picker sent',
    );
  });
}
