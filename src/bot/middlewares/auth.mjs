import { detectLanguage } from '../../services/users.mjs';

export function createAuthMiddleware({ users, settings, i18n, logger }) {
  return async (ctx, next) => {
    if (!ctx.from) return;
    // Private chats only. Groups, supergroups and channels are ignored for
    // every user, including admins. Media processing is private-only by design.
    if (!ctx.chat || ctx.chat.type !== 'private') {
      logger.debug(
        { chatId: ctx.chat?.id, type: ctx.chat?.type, userId: ctx.from.id },
        'ignoring non-private update',
      );
      return;
    }

    const user = users.ensureUser(ctx.from);
    const isAdmin = users.isAdmin(user.id);
    const language = user.language ?? detectLanguage(ctx.from);
    ctx.state.user = user;
    ctx.state.isAdmin = isAdmin;
    ctx.state.language = language;
    ctx.state.t = (key, params = {}) => i18n.t(language, key, params);

    if (!isAdmin && settings.get('maintenance')) {
      await replyLocalized(ctx, i18n, language, 'errors.maintenance');
      return;
    }
    if (!isAdmin && user.is_banned) {
      await replyLocalized(ctx, i18n, language, 'errors.banned');
      return;
    }
    if (!isAdmin && user.muted_until && Number(user.muted_until) > Date.now()) {
      const until = new Intl.DateTimeFormat(language === 'ar' ? 'ar-SA' : 'en-US', {
        timeStyle: 'short',
        dateStyle: 'short',
      }).format(new Date(Number(user.muted_until)));
      await replyLocalized(ctx, i18n, language, 'errors.muted', { until });
      return;
    }

    await next();
  };
}

async function replyLocalized(ctx, i18n, language, key, params = {}) {
  const text = i18n.t(language, key, params);
  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: text.replace(/<[^>]+>/g, ''), show_alert: true }).catch(() => {});
    return;
  }
  if (ctx.chat) {
    await ctx.reply(text, { parse_mode: 'HTML' }).catch(() => {});
  }
}
