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
    let key = 'errors.rateLimited';
    const params = {};
    if (result.action === 'ban') key = 'errors.rateBanned';
    else if (result.action === 'mute') key = 'errors.rateMuted';
    else if (result.action === 'warn') {
      key = 'errors.rateWarning';
      params.count = result.count;
    }
    const message = i18n.t(language, key, params);
    logger.warn({ userId: ctx.from.id, action: result.action, count: result.count }, 'rate limit blocked update');
    if (ctx.callbackQuery) {
      await ctx
        .answerCallbackQuery({ text: message.replace(/<[^>]+>/g, ''), show_alert: true })
        .catch(() => {});
    } else if (ctx.chat) {
      await ctx.reply(message, { parse_mode: 'HTML' }).catch(() => {});
    }
  };
}
