import { rateLimitMessage } from '../helpers.mjs';

function navigationTexts(i18n) {
  const texts = new Set();
  for (const language of ['ar', 'en']) {
    texts.add(i18n.t(language, 'start.buttons.settings'));
    texts.add(i18n.t(language, 'start.buttons.account'));
    texts.add(i18n.t(language, 'start.buttons.help'));
    texts.add(i18n.t(language, 'start.buttons.admin'));
    texts.add(`🌐 ${i18n.t(language, 'languages.ar')}`);
    texts.add(`🌐 ${i18n.t(language, 'languages.en')}`);
  }
  return texts;
}

export function createRateLimitMiddleware({ rateLimiter, i18n, logger }) {
  const navigation = navigationTexts(i18n);
  return async (ctx, next) => {
    if (!ctx.from || ctx.state.isAdmin) return next();
    // Callback presses are not chat messages; the job limiter covers processing.
    if (ctx.callbackQuery) return next();
    const text = ctx.message?.text ?? '';
    // Commands and the reply-keyboard navigation buttons are not spam: /start,
    // /help, settings, account, and the language buttons all send messages.
    if (text.startsWith('/') || navigation.has(text)) return next();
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
