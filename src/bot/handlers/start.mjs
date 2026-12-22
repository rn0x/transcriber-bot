import { escapeHtml, formatDuration } from '../../utils/text.mjs';
import { subscriptionKeyboard } from '../keyboards/index.mjs';
import {
  asrLanguageKeyboard,
  languageKeyboard,
  mainReplyKeyboard,
  settingsFormatKeyboard,
  settingsKeyboard,
} from '../keyboards/index.mjs';

export function registerStartHandlers(bot, deps) {
  const { users, quota, subscription, settings, i18n, logger, jobs } = deps;

  async function sendSettings(ctx, { edit = false } = {}) {
    const user = users.getUser(ctx.from.id);
    const language = user.language;
    const effectiveAsr = user.asr_language || settings.get('asr_language');
    const text = [
      `<b>${i18n.t(language, 'settings.title')}</b>`,
      '',
      `${i18n.t(language, 'settings.language')}: <b>${i18n.t(language, `languages.${language}`)}</b>`,
      `${i18n.t(language, 'settings.outputFormat')}: <b>${i18n.t(language, `formats.${user.output_format}`)}</b>`,
      `${i18n.t(language, 'settings.asrLanguage')}: <b>${i18n.t(language, `asrLanguages.${effectiveAsr}`)}</b>`,
    ].join('\n');
    const options = { parse_mode: 'HTML', reply_markup: settingsKeyboard(i18n, language) };
    if (edit) {
      await ctx.editMessageText(text, options).catch(() => ctx.reply(text, options));
    } else {
      await ctx.reply(text, options);
    }
  }

  async function sendOnboarding(ctx, user) {
    const language = user.language;
    const channels = subscription.listChannels({ enabledOnly: true });
    // Nothing to onboard into yet; keep the flag so it appears once a channel
    // is enabled instead of burning the one-time onboarding.
    if (channels.length === 0) return;
    if (!ctx.state.isAdmin && !user.is_vip) {
      const free = quota.freeAttemptsRemaining(user);
      const check = {
        channels: channels.map((channel) => ({
          title: channel.title,
          chatId: channel.chat_id,
          link: subscription.channelLink(channel),
        })),
      };
      const text = [
        i18n.t(language, 'onboarding.title'),
        '',
        i18n.t(language, 'onboarding.body', { count: free }),
        '',
        ...channels.map((channel) => `• ${escapeHtml(channel.title || channel.chat_id)}`),
      ].join('\n');
      try {
        await ctx.reply(text, {
          parse_mode: 'HTML',
          reply_markup: subscriptionKeyboard(i18n, language, check),
          disable_web_page_preview: true,
        });
      } catch (error) {
        logger.warn({ err: error, userId: user.id }, 'failed to send onboarding');
        return;
      }
    }
    users.markOnboarded(user.id);
  }

  async function sendAccount(ctx) {
    const user = users.getUser(ctx.from.id);
    const language = user.language;
    const usage = quota.getUsage(user.id);
    const limitSec = quota.dailyLimitSeconds(user);
    const remaining = Math.max(0, limitSec - usage.seconds);
    let subscriptionText = i18n.t(language, 'common.notAvailable');
    if (user.is_vip) {
      subscriptionText = i18n.t(language, 'settings.vip');
    } else if (!quota.freeAttemptsExhausted(user)) {
      subscriptionText = i18n.t(language, 'common.none');
    } else {
      const check = await subscription.check(user.id).catch(() => ({ ok: false, unavailable: true }));
      if (check.noChannels) subscriptionText = i18n.t(language, 'subscription.noChannels');
      else if (check.unavailable) subscriptionText = i18n.t(language, 'common.notAvailable');
      else subscriptionText = i18n.t(language, check.ok ? 'settings.subscribed' : 'settings.notSubscribed');
    }
    const text = i18n.t(language, 'settings.status', {
      free: quota.freeAttemptsRemaining(user),
      used: formatDuration(usage.seconds, language),
      limit: user.is_vip ? i18n.t(language, 'common.unlimited') : formatDuration(limitSec, language),
      remaining: user.is_vip ? i18n.t(language, 'common.unlimited') : formatDuration(remaining, language),
      subscription: subscriptionText,
    });
    await ctx.reply(text, { parse_mode: 'HTML' });
  }

  async function sendWelcome(ctx) {
    const user = users.getUser(ctx.from.id) ?? ctx.state.user;
    const language = user?.language ?? ctx.state.language ?? 'ar';
    const stats = statsSnapshot();
    const free = user ? quota.freeAttemptsRemaining(user) : 0;
    const text = i18n.t(language, 'start.welcome', {
      name: ctx.from.first_name || ctx.from.username || '',
      maxMb: settings.get('max_file_mb'),
      maxMinutes: settings.get('max_duration_min'),
      files: stats.done,
      minutes: Math.round(stats.doneSeconds / 60),
      users: stats.users,
      active: stats.active,
    });
    const lines = [text];
    if (user && !user.is_vip && free > 0) {
      lines.push('', i18n.t(language, 'start.freeAttempts', { count: free }));
    }
    await ctx.reply(lines.join('\n'), {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: mainReplyKeyboard(i18n, language, ctx.state.isAdmin),
    });
    return user;
  }

  function statsSnapshot() {
    let overall = null;
    try {
      overall = jobs?.globalStats?.() ?? null;
    } catch (error) {
      logger.debug({ err: error }, 'failed to load overall stats');
    }
    const usersTotal = users.stats().total;
    return {
      done: overall?.done ?? 0,
      doneSeconds: overall?.doneSeconds ?? 0,
      active: overall?.active ?? 0,
      users: usersTotal,
    };
  }

  bot.command('start', async (ctx) => {
    const user = await sendWelcome(ctx);
    if (user && !user.onboarded) {
      await sendOnboarding(ctx, user);
    }
  });

  bot.command('help', async (ctx) => {
    await sendWelcome(ctx);
  });

  bot.command('settings', async (ctx) => {
    await sendSettings(ctx);
  });

  bot.command('account', async (ctx) => {
    await sendAccount(ctx);
  });

  bot.command('language', async (ctx) => {
    const requested = String(ctx.match ?? '').trim();
    if (!['ar', 'en'].includes(requested)) {
      await ctx.reply(i18n.t(ctx.state.language, 'settings.chooseLanguage'), {
        reply_markup: languageKeyboard(i18n, ctx.state.language),
      });
      return;
    }
    users.setLanguage(ctx.from.id, requested);
    await ctx.reply(i18n.t(requested, 'settings.saved'), { parse_mode: 'HTML' });
  });

  bot.command('cancel', async (ctx) => {
    const active = deps.jobs.findActiveForUser(ctx.from.id);
    if (!active) {
      await ctx.reply(i18n.t(ctx.state.language, 'common.none'), { parse_mode: 'HTML' });
      return;
    }
    const result = await deps.jobs.cancel(active.id, ctx.from.id);
    if (result.ok) {
      await ctx.reply(i18n.t(ctx.state.language, 'queue.cancelled'), { parse_mode: 'HTML' });
    } else {
      await ctx.reply(i18n.t(ctx.state.language, 'common.none'), { parse_mode: 'HTML' });
    }
  });

  bot.on('message:text', async (ctx) => {
    const text = ctx.message.text.trim();
    const language = ctx.state.language;
    const labels = {
      settings: [i18n.t('ar', 'start.buttons.settings'), i18n.t('en', 'start.buttons.settings')],
      account: [i18n.t('ar', 'start.buttons.account'), i18n.t('en', 'start.buttons.account')],
      help: [i18n.t('ar', 'start.buttons.help'), i18n.t('en', 'start.buttons.help')],
      admin: [i18n.t('ar', 'start.buttons.admin'), i18n.t('en', 'start.buttons.admin')],
      arabic: [i18n.t('ar', 'languages.ar')],
      english: [i18n.t('en', 'languages.en')],
    };
    if (labels.settings.includes(text)) return sendSettings(ctx);
    if (labels.account.includes(text)) return sendAccount(ctx);
    if (labels.help.includes(text)) {
      return sendWelcome(ctx);
    }
    if (labels.admin.includes(text)) {
      if (!ctx.state.isAdmin) {
        await ctx.reply(i18n.t(language, 'errors.adminOnly'), { parse_mode: 'HTML' });
        return;
      }
      return deps.admin.sendPanel(ctx);
    }
    if (labels.arabic.includes(text) || labels.english.includes(text)) {
      const next = labels.arabic.includes(text) ? 'ar' : 'en';
      users.setLanguage(ctx.from.id, next);
      await ctx.reply(i18n.t(next, 'settings.saved'), {
        parse_mode: 'HTML',
        reply_markup: mainReplyKeyboard(i18n, next, ctx.state.isAdmin),
      });
      return;
    }
    if (text.startsWith('/')) {
      await ctx.reply(i18n.t(language, 'errors.unknownCommand'), { parse_mode: 'HTML' });
      return;
    }
    await ctx.reply(i18n.t(language, 'errors.unknownCommand'), { parse_mode: 'HTML' });
  });

  async function handleSettingsCallback(ctx, parsed) {
    const user = users.getUser(ctx.from.id);
    const language = user.language;
    const effectiveAsr = user.asr_language || settings.get('asr_language');
    if (parsed.action === 'language') {
      await ctx
        .editMessageText(i18n.t(language, 'settings.chooseLanguage'), {
          reply_markup: languageKeyboard(i18n, language),
        })
        .catch(() => ctx.reply(i18n.t(language, 'settings.chooseLanguage'), { reply_markup: languageKeyboard(i18n, language) }));
      return;
    }
    if (parsed.action === 'format') {
      await ctx
        .editMessageText(i18n.t(language, 'settings.chooseFormat'), {
          reply_markup: settingsFormatKeyboard(i18n, language, user.output_format),
        })
        .catch(() =>
          ctx.reply(i18n.t(language, 'settings.chooseFormat'), {
            reply_markup: settingsFormatKeyboard(i18n, language, user.output_format),
          }),
        );
      return;
    }
    if (parsed.action === 'asr') {
      await ctx
        .editMessageText(i18n.t(language, 'settings.chooseAsrLanguage'), {
          reply_markup: asrLanguageKeyboard(i18n, language, effectiveAsr),
        })
        .catch(() =>
          ctx.reply(i18n.t(language, 'settings.chooseAsrLanguage'), {
            reply_markup: asrLanguageKeyboard(i18n, language, effectiveAsr),
          }),
        );
      return;
    }
    if (parsed.action === 'setasr') {
      users.setAsrLanguage(ctx.from.id, parsed.value);
      await ctx.answerCallbackQuery({ text: i18n.t(language, 'settings.saved').replace(/<[^>]+>/g, '') });
      await sendSettings(ctx, { edit: true });
      return;
    }
    if (parsed.action === 'setlang') {
      users.setLanguage(ctx.from.id, parsed.value);
      const next = parsed.value;
      await ctx.answerCallbackQuery({ text: i18n.t(next, 'settings.saved').replace(/<[^>]+>/g, '') });
      await ctx.editMessageText(i18n.t(next, 'settings.saved')).catch(() => {});
      await ctx.reply(i18n.t(next, 'settings.title'), {
        reply_markup: mainReplyKeyboard(i18n, next, ctx.state.isAdmin),
      });
      return;
    }
    if (parsed.action === 'setformat') {
      users.setOutputFormat(ctx.from.id, parsed.value);
      await ctx.answerCallbackQuery({ text: i18n.t(language, 'settings.saved').replace(/<[^>]+>/g, '') });
      await sendSettings(ctx, { edit: true });
      return;
    }
  }

  async function handleLanguageCallback(ctx, languageCode) {
    users.setLanguage(ctx.from.id, languageCode);
    await ctx.answerCallbackQuery({ text: i18n.t(languageCode, 'settings.saved').replace(/<[^>]+>/g, '') });
    await ctx.editMessageText(i18n.t(languageCode, 'settings.saved')).catch(() => {});
    await ctx.reply(i18n.t(languageCode, 'settings.title'), {
      reply_markup: mainReplyKeyboard(i18n, languageCode, ctx.state.isAdmin),
    });
  }

  return { sendSettings, sendAccount, handleSettingsCallback, handleLanguageCallback };
}
