import { InlineKeyboard, Keyboard } from 'grammy';

export function mainReplyKeyboard(i18n, language, isAdmin = false) {
  const keyboard = new Keyboard()
    .text(i18n.t(language, 'start.buttons.settings'))
    .text(i18n.t(language, 'start.buttons.account'))
    .row()
    .text(i18n.t(language, 'start.buttons.help'))
    .row()
    .text(i18n.t('ar', 'languages.ar'))
    .text(i18n.t('en', 'languages.en'))
    .resized()
    .persistent();
  if (isAdmin) keyboard.row().text(i18n.t(language, 'start.buttons.admin'));
  return keyboard;
}

export function languageKeyboard(i18n, language) {
  const keyboard = new InlineKeyboard();
  for (const code of i18n.supported) {
    keyboard.text(i18n.t(language, `languages.${code}`), `lang:${code}`).row();
  }
  return keyboard;
}

export function settingsFormatKeyboard(i18n, language, current) {
  const keyboard = new InlineKeyboard();
  const formats = ['text', 'txt', 'json', 'sql', 'srt', 'vtt'];
  formats.forEach((format, index) => {
    const label = i18n.t(language, `formats.${format}`);
    keyboard.text(`${format === current ? '✓ ' : ''}${label}`, `settings:format:${format}`);
    if (index % 2 === 1) keyboard.row();
  });
  return keyboard;
}

export function settingsKeyboard(i18n, language) {
  return new InlineKeyboard()
    .text(i18n.t(language, 'start.buttons.language'), 'settings:language')
    .row()
    .text(i18n.t(language, 'start.buttons.format'), 'settings:format')
    .row()
    .text(i18n.t(language, 'settings.asrLanguage'), 'settings:asr');
}

export function asrLanguageKeyboard(i18n, language, current) {
  const keyboard = new InlineKeyboard();
  const codes = ['auto', 'ar', 'en', 'zh', 'ja', 'ko', 'fr', 'de', 'es', 'it', 'pt', 'el', 'nl', 'pl', 'vi'];
  codes.forEach((code, index) => {
    const label = i18n.t(language, `asrLanguages.${code}`);
    keyboard.text(`${code === current ? '✓ ' : ''}${label}`, `settings:setasr:${code}`);
    if (index % 2 === 1) keyboard.row();
  });
  return keyboard;
}

export function cancelKeyboard(i18n, language, jobId) {
  return new InlineKeyboard().text(i18n.t(language, 'queue.cancelButton'), `cancel:${jobId}`);
}

export function subscriptionKeyboard(i18n, language, check) {
  const keyboard = new InlineKeyboard();
  for (const channel of check.channels ?? []) {
    if (channel.ok) continue;
    if (channel.link) {
      keyboard.url(i18n.t(language, 'subscription.join', { channel: channel.title || channel.chatId }), channel.link);
      keyboard.row();
    }
  }
  keyboard.text(i18n.t(language, 'subscription.check'), 'sub:check');
  return keyboard;
}

export function languagePickKeyboard(i18n, language, token, current = 'auto') {
  const keyboard = new InlineKeyboard();
  const codes = ['auto', 'ar', 'en', 'zh', 'ja', 'ko', 'fr', 'de', 'es', 'it', 'pt', 'el', 'nl', 'pl', 'vi'];
  codes.forEach((code, index) => {
    const label = i18n.t(language, `asrLanguages.${code}`);
    keyboard.text(`${code === current ? '✓ ' : ''}${label}`, `picklang:${token}:${code}`);
    if (index % 2 === 1) keyboard.row();
  });
  return keyboard;
}

export function resultFormatKeyboard(i18n, language, jobId, currentFormat) {
  const keyboard = new InlineKeyboard();
  const formats = ['text', 'txt', 'json', 'sql', 'srt', 'vtt'].filter((format) => format !== currentFormat);
  formats.forEach((format, index) => {
    keyboard.text(i18n.t(language, `formats.${format}`), `fmt:${jobId}:${format}`);
    if (index % 2 === 1) keyboard.row();
  });
  return keyboard;
}

export function adminPanelKeyboard(i18n, language) {
  return new InlineKeyboard()
    .text(i18n.t(language, 'admin.buttons.stats'), 'admin:stats')
    .text(i18n.t(language, 'admin.buttons.system'), 'admin:system')
    .row()
    .text(i18n.t(language, 'admin.buttons.queue'), 'admin:queue')
    .text(i18n.t(language, 'admin.buttons.users'), 'admin:users')
    .row()
    .text(i18n.t(language, 'admin.buttons.channels'), 'admin:channels')
    .text(i18n.t(language, 'admin.buttons.settings'), 'admin:settings')
    .row()
    .text(i18n.t(language, 'admin.buttons.broadcast'), 'admin:broadcast')
    .text(i18n.t(language, 'admin.buttons.logs'), 'admin:logs');
}

export function adminQueueKeyboard(i18n, language, { page = 1, pages = 1, items = [], startIndex = 0 } = {}) {
  const keyboard = new InlineKeyboard();
  items.forEach((job, index) => {
    const number = startIndex + index + 1;
    keyboard
      .text(
        i18n.t(language, 'admin.queue.cancelButton', { index: number }),
        `admin:canceljob:${job.id}:${page}`,
      )
      .row();
  });
  if (pages > 1 || items.length > 0) {
    if (page > 1) keyboard.text(i18n.t(language, 'admin.buttons.prev'), `admin:queue:${page - 1}`);
    if (items.length > 0) keyboard.text(i18n.t(language, 'common.refresh'), `admin:queue:${page}`);
    if (page < pages) keyboard.text(i18n.t(language, 'admin.buttons.next'), `admin:queue:${page + 1}`);
    keyboard.row();
  }
  keyboard.text(i18n.t(language, 'admin.buttons.back'), 'admin:panel');
  return keyboard;
}

export function adminSystemKeyboard(i18n, language, activeJobs = []) {
  const keyboard = new InlineKeyboard();
  for (const job of activeJobs.slice(0, 5)) {
    const shortId = String(job.id).slice(0, 8);
    keyboard
      .text(
        i18n.t(language, 'admin.system.cancelJobButton', { id: shortId }),
        `admin:canceljob:${job.id}`,
      )
      .row();
  }
  keyboard.text(i18n.t(language, 'admin.buttons.back'), 'admin:panel');
  return keyboard;
}

export function adminUserKeyboard(i18n, language, user) {
  const keyboard = new InlineKeyboard();
  keyboard.text(
    i18n.t(language, user.is_banned ? 'admin.buttons.unbanned' : 'admin.buttons.banned'),
    `admin:${user.is_banned ? 'unban' : 'ban'}:${user.id}`,
  );
  keyboard.text(i18n.t(language, 'admin.buttons.reset'), `admin:reset:${user.id}`);
  keyboard.row();
  keyboard.text(i18n.t(language, 'admin.buttons.grant'), `admin:grant:${user.id}`);
  keyboard.text(i18n.t(language, 'admin.buttons.back'), 'admin:users');
  return keyboard;
}

export function adminUsersKeyboard(i18n, language, page, pages) {
  const keyboard = new InlineKeyboard();
  if (page > 1) keyboard.text(i18n.t(language, 'admin.buttons.prev'), `admin:users:${page - 1}`);
  if (page < pages) keyboard.text(i18n.t(language, 'admin.buttons.next'), `admin:users:${page + 1}`);
  keyboard.row().text(i18n.t(language, 'admin.buttons.back'), 'admin:panel');
  return keyboard;
}

export function adminChannelsKeyboard(i18n, language, channels) {
  const keyboard = new InlineKeyboard();
  for (const channel of channels) {
    const state = channel.enabled ? i18n.t(language, 'common.on') : i18n.t(language, 'common.off');
    keyboard
      .text(`${channel.title || channel.chat_id} (${state})`, `admin:test:${channel.id}`)
      .text(i18n.t(language, 'admin.buttons.toggle'), `admin:toggle:${channel.id}`)
      .text(i18n.t(language, 'admin.buttons.remove'), `admin:remove:${channel.id}`)
      .row();
  }
  keyboard.text(i18n.t(language, 'admin.buttons.back'), 'admin:panel');
  return keyboard;
}

export function adminSettingsKeyboard(i18n, language, settings) {
  const state = (value) => (value ? i18n.t(language, 'common.on') : i18n.t(language, 'common.off'));
  const threshold = Number(settings.long_fast_threshold_min) || 0;
  const preset = (minutes) => {
    const label = minutes === 0
      ? i18n.t(language, 'admin.settings.longFastOffButton')
      : i18n.t(language, 'admin.settings.longFastPreset', { minutes });
    const marked = threshold === minutes ? `✓ ${label}` : label;
    return [marked, `admin:set:long_fast_threshold_min:${minutes}`];
  };
  const keyboard = new InlineKeyboard()
    .text(
      i18n.t(language, 'admin.settings.toggleMaintenance', { state: state(settings.maintenance) }),
      `admin:set:maintenance:${settings.maintenance ? 'off' : 'on'}`,
    )
    .row()
    .text(
      i18n.t(language, 'admin.settings.toggleFailOpen', { state: state(settings.fail_open) }),
      `admin:set:fail_open:${settings.fail_open ? 'off' : 'on'}`,
    )
    .row()
    .text(
      i18n.t(language, 'admin.settings.toggleAccurate', { state: state(settings.accurate_mode) }),
      `admin:set:accurate_mode:${settings.accurate_mode ? 'off' : 'on'}`,
    )
    .row();
  for (const minutes of [0, 30, 60]) {
    const [label, data] = preset(minutes);
    keyboard.text(label, data);
  }
  keyboard.row();
  for (const minutes of [90, 120]) {
    const [label, data] = preset(minutes);
    keyboard.text(label, data);
  }
  keyboard.row().text(i18n.t(language, 'admin.buttons.back'), 'admin:panel');
  return keyboard;
}

export function backKeyboard(i18n, language, target = 'admin:panel') {
  return new InlineKeyboard().text(i18n.t(language, 'admin.buttons.back'), target);
}
