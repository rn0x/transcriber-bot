import { createErrorId, isTelegramBlockedError } from '../../utils/errors.mjs';

export function installErrorHandler(bot, { logger, i18n }) {
  bot.catch(async (botError) => {
    const errorId = createErrorId();
    const ctx = botError.ctx;
    const error = botError.error;
    logger.error(
      {
        errorId,
        updateId: ctx?.update?.update_id,
        chatId: ctx?.chat?.id,
        userId: ctx?.from?.id,
        updateType: ctx?.updateType,
        err: error,
      },
      'unhandled bot error',
    );

    if (!ctx) return;
    if (isTelegramBlockedError(error)) return;

    const language = ctx.state?.language ?? 'ar';
    const text = i18n.t(language, 'errors.generic', { errorId });
    try {
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({ text: text.replace(/<[^>]+>/g, '').slice(0, 190), show_alert: true });
      } else if (ctx.chat) {
        await ctx.reply(text, { parse_mode: 'HTML' });
      }
    } catch {
      // The chat may be gone; the log entry is the source of truth.
    }
  });
}
