import { rateLimitMessage } from '../helpers.mjs';

export function createRateLimitMiddleware({ rateLimiter, i18n, logger }) {
  return async (ctx, next) => {
    if (!ctx.from || ctx.state.isAdmin) return next();
    // Callback presses are not chat messages; the job limiter covers processing.
    if (ctx.callbackQuery) return next();
    // Never block the escape hatch.
    const text = ctx.message?.text ?? '';
    if (text.startsWith('/cancel')) return next();
    const result = rateLimiter.checkMessage(ctx.from.id);
    if (result.allowed) return next();

    const language = ctx.state.language ?? 'ar';
    const message = rateLimitMessage(i18n, language, result);
    logger.warn(
      { userId: ctx.from.id, action: result.action, count: result.count, reason: result.reason },
      'rate limit blocked update',
    );
    if (ctx.chat) {
      await ctx.reply(message, { parse_mode: 'HTML' }).catch(() => {});
    }
  };
}
