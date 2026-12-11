import { AppError } from '../../utils/errors.mjs';
import {
  channelStatusLines,
  parseCallbackData,
  queueEstimate,
  rateLimitMessage,
  sendSubscriptionPrompt,
} from '../helpers.mjs';
import { cancelKeyboard, subscriptionKeyboard } from '../keyboards/index.mjs';

export function registerCallbackHandlers(bot, deps) {
  const { jobs, subscription, users, i18n, logger, admin, config, mediaPicker, rateLimiter } = deps;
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
    if (parsed.type === 'picklang') {
      const user = users.getUser(ctx.from.id);
      const language = user?.language ?? 'ar';
      const picked = mediaPicker.take(parsed.token, ctx.from.id);
      if (!picked.ok) {
        const key = picked.reason === 'not_owner' ? 'errors.notOwner' : 'languagePick.expired';
        await ctx.answerCallbackQuery({ text: i18n.t(language, key), show_alert: true });
        return;
      }
      if (!user || user.is_banned) {
        await ctx.answerCallbackQuery({ text: i18n.t(language, 'errors.banned'), show_alert: true });
        return;
      }
      const selectedLabel = i18n.t(language, `asrLanguages.${parsed.language}`);
      await ctx.answerCallbackQuery({
        text: i18n.t(language, 'languagePick.selected', { language: selectedLabel }),
      });
      const promptMessageId = ctx.callbackQuery.message?.message_id;
      const cached = jobs.findCachedResult(
        picked.item.descriptor.fileUniqueId,
        user.id,
        parsed.language,
      );
      if (cached) {
        try {
          await jobs.sendCachedResult({
            chatId: picked.item.chatId,
            messageId: promptMessageId ?? null,
            user,
            cached,
            sourceJob: { id: cached.payload.job_id ?? 'cached' },
          });
        } catch (error) {
          logger.error({ err: error, userId: user.id }, 'cached result delivery failed');
          await ctx
            .editMessageText(i18n.t(language, 'errors.processingFailed'), { parse_mode: 'HTML' })
            .catch(() => {});
        }
        return;
      }
      try {
        const jobRate = rateLimiter.checkJob(user.id);
        if (!jobRate.allowed) {
          const message = rateLimitMessage(i18n, language, jobRate);
          await ctx
            .editMessageText(message, { parse_mode: 'HTML', reply_markup: undefined })
            .catch(() => {});
          return;
        }
        const created = jobs.enqueue({
          user,
          chatId: picked.item.chatId,
          messageId: promptMessageId ?? null,
          media: picked.item.descriptor,
          outputFormat: user.output_format ?? 'text',
          asrLanguage: parsed.language,
        });
        const { job } = created;
        const position = Math.max(1, jobs.activeCount() + 1);
        const estimate = queueEstimate({
          position,
          durationSec: picked.item.descriptor.duration,
          language,
        });
        const queuedText = i18n.t(language, 'queue.queued', { position, estimate });
        let statusMessageId = promptMessageId;
        try {
          await ctx.editMessageText(queuedText, {
            parse_mode: 'HTML',
            reply_markup: cancelKeyboard(i18n, language, job.id),
          });
        } catch {
          const statusMessage = await ctx.reply(queuedText, {
            parse_mode: 'HTML',
            reply_markup: cancelKeyboard(i18n, language, job.id),
          });
          statusMessageId = statusMessage.message_id;
        }
        jobs.markMessage(job.id, statusMessageId);
        created.start();
        logger.info(
          { jobId: job.id, userId: user.id, asrLanguage: parsed.language },
          'job enqueued after language selection',
        );
      } catch (error) {
        let text = i18n.t(language, 'errors.generic', { errorId: 'enqueue' });
        if (error instanceof AppError && error.userKey?.startsWith('queue.')) {
          text = i18n.t(language, error.userKey);
        } else if (error instanceof AppError && error.code === 'QUEUE_FULL') {
          text = i18n.t(language, 'queue.full', { max: config.maxQueue });
        } else {
          logger.error({ err: error, userId: user.id }, 'failed to enqueue picked job');
        }
        await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: undefined }).catch(() => {});
      }
      return;
    }
    if (parsed.type === 'sub') {
      const user = ctx.state.user;
      const language = user.language;
      const check = await subscription.check(user.id, { force: true });
      if (check.ok) {
        const text = [i18n.t(language, 'subscription.passed'), ...channelStatusLines(i18n, language, check)].join(
          '\n',
        );
        await ctx.answerCallbackQuery({ text: i18n.t(language, 'subscription.passed').replace(/<[^>]+>/g, '') });
        await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: undefined }).catch(() => {});
        return;
      }
      if (check.unavailable) {
        const key = check.failOpen ? 'subscription.failOpen' : 'subscription.unavailable';
        await ctx.answerCallbackQuery({ text: i18n.t(language, key).replace(/<[^>]+>/g, ''), show_alert: true });
        return;
      }
      const missing = (check.requiredMissing.length ? check.requiredMissing : check.missing)
        .map((channel) => channel.title || channel.chat_id)
        .join('، ');
      await ctx.answerCallbackQuery({
        text: i18n.t(language, 'subscription.stillMissing', { channels: missing }).replace(/<[^>]+>/g, '').slice(0, 190),
        show_alert: true,
      });
      const bodyKey = check.requiredMissing?.length ? 'subscription.bodyRequired' : 'subscription.bodyOptional';
      const text = [
        i18n.t(language, 'subscription.title'),
        '',
        i18n.t(language, bodyKey),
        ...channelStatusLines(i18n, language, check),
      ].join('\n');
      const options = {
        parse_mode: 'HTML',
        reply_markup: subscriptionKeyboard(i18n, language, check),
        disable_web_page_preview: true,
      };
      await ctx.editMessageText(text, options).catch(() =>
        sendSubscriptionPrompt(ctx.api, i18n, language, check, ctx.chat.id, { showStatus: true }).catch(() => {}),
      );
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
