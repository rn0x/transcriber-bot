import { parseCallbackData, sendSubscriptionPrompt } from '../helpers.mjs';
import { subscriptionKeyboard } from '../keyboards/index.mjs';

export function registerCallbackHandlers(bot, deps) {
  const { jobs, subscription, users, i18n, logger, admin } = deps;
  const startHandlers = deps.startHandlers;

  bot.on('callback_query:data', async (ctx) => {
    const parsed = parseCallbackData(ctx.callbackQuery.data);
    if (!parsed) {
      await ctx.answerCallbackQuery({ text: i18n.t(ctx.state.language, 'errors.callbackInvalid'), show_alert: true });
      return;
    }

    if (parsed.type === 'admin') {
      await admin.handleCallback(ctx, parsed);
      return;
    }
    if (parsed.type === 'lang') {
      await startHandlers.handleLanguageCallback(ctx, parsed.language);
      return;
    }
    if (parsed.type === 'settings') {
      await startHandlers.handleSettingsCallback(ctx, parsed);
      return;
    }
    if (parsed.type === 'sub') {
      const user = ctx.state.user;
      const language = user.language;
      const check = await subscription.check(user.id, { force: true });
      if (check.ok) {
        await ctx.answerCallbackQuery({ text: i18n.t(language, 'subscription.passed').replace(/<[^>]+>/g, '') });
        await ctx
          .editMessageText(i18n.t(language, 'subscription.passed'), { reply_markup: undefined })
          .catch(() => {});
        return;
      }
      if (check.unavailable) {
        const key = check.failOpen ? 'subscription.failOpen' : 'subscription.unavailable';
        await ctx.answerCallbackQuery({ text: i18n.t(language, key).replace(/<[^>]+>/g, ''), show_alert: true });
        return;
      }
      const channels = (check.requiredMissing.length ? check.requiredMissing : check.missing)
        .map((channel) => channel.title || channel.chat_id)
        .join('، ');
      await ctx.answerCallbackQuery({
        text: i18n.t(language, 'subscription.stillMissing', { channels }).replace(/<[^>]+>/g, '').slice(0, 190),
        show_alert: true,
      });
      await sendSubscriptionPrompt(ctx.api, i18n, language, check, ctx.chat.id).catch(() => {});
      return;
    }
    if (parsed.type === 'cancel') {
      const result = await jobs.cancel(parsed.jobId, ctx.from.id, { isAdmin: ctx.state.isAdmin });
      if (!result.ok) {
        const key = result.reason === 'not_owner' ? 'errors.notOwner' : 'errors.jobNotFound';
        await ctx.answerCallbackQuery({ text: i18n.t(ctx.state.language, key), show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery({ text: i18n.t(ctx.state.language, 'queue.cancelled') });
      await ctx
        .editMessageText(i18n.t(ctx.state.language, 'queue.cancelled'), { reply_markup: undefined })
        .catch(() => {});
      return;
    }
    if (parsed.type === 'fmt') {
      const job = jobs.get(parsed.jobId);
      if (!job) {
        await ctx.answerCallbackQuery({ text: i18n.t(ctx.state.language, 'errors.jobNotFound'), show_alert: true });
        return;
      }
      if (Number(job.user_id) !== Number(ctx.from.id) && !ctx.state.isAdmin) {
        await ctx.answerCallbackQuery({ text: i18n.t(ctx.state.language, 'errors.notOwner'), show_alert: true });
        return;
      }
      const found = jobs.findResultForJob(parsed.jobId, job.user_id);
      if (!found) {
        await ctx.answerCallbackQuery({ text: i18n.t(ctx.state.language, 'errors.staleJob'), show_alert: true });
        return;
      }
      await ctx.answerCallbackQuery({ text: i18n.t(ctx.state.language, 'format.sent') });
      try {
        await jobs.sendFormat({
          jobId: parsed.jobId,
          userId: job.user_id,
          chatId: ctx.chat.id,
          format: parsed.format,
          language: users.getUser(job.user_id)?.language ?? 'ar',
        });
      } catch (error) {
        logger.error({ err: error, jobId: parsed.jobId, format: parsed.format }, 'format delivery failed');
        await ctx.reply(i18n.t(ctx.state.language, 'errors.processingFailed'), { parse_mode: 'HTML' }).catch(() => {});
      }
      return;
    }

    await ctx.answerCallbackQuery({ text: i18n.t(ctx.state.language, 'errors.callbackInvalid') });
  });
}
