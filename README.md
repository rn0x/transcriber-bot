# Telegram Audio/Video → Text Bot | بوت تفريغ الصوت والفيديو

![Transcriber Bot — local speech-to-text social preview](assets/social-preview.png)

Production-ready Telegram bot that transcribes voice, audio, video and
video notes **locally** with [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp)
GGUF models — no cloud ASR, no audio leaves your server.

Repository: <https://github.com/rn0x/transcriber-bot>

Social preview: [`assets/social-preview.png`](assets/social-preview.png) (1280×640,
generated from `assets/social-preview.html`). To activate it on GitHub, open
**Settings → Social preview → Edit** and upload the PNG.

بوت تيليجرام إنتاجي يفرّغ الرسائل الصوتية والملفات الصوتية والمرئية إلى نص
**محليًا** باستخدام موديلات GGUF عبر transcribe.cpp، دون إرسال الصوت إلى أي
خدمة سحابية.

---

## العربية

### المزايا

- تفريغ عربي/إنجليزي محلي بسرعة ≈8–11× الزمن الحقيقي على CPU (موديل nano Q8_0).
- Voice، Audio، Video، Video Note، وملفات الصوت/الفيديو والمحوّلة.
- يعمل في الدردشة الخاصة فقط؛ المجموعات والقنوات تُتجاهل تمامًا حتى لأوامر المدير.
- اختيار لغة التفريغ عند كل ملف: Auto أو العربية/الإنجليزية/الصينية وغيرها (14 لغة).
- طابور عادل في SQLite مع استعادة بعد إعادة التشغيل، إلغاء فوري، ونقاط
  استئناف للمقاطع (checkpoints).
- حصة مجانية (`FREE_ATTEMPTS`) ثم بوابة اشتراك بقنوات قابلة للإدارة.
- حصة يومية للمشتركين بالدقائق (`DAILY_MINUTES`) وVIP بلا حد.
- مخرجات: نص في المحادثة، TXT، JSON، SQL، SRT، VTT.
- كاش نتائج 24 ساعة لكل مستخدم؛ إعادة إرسال الصيغ دون معالجة أو خصم.
- لوحة مدير كاملة داخل البوت: إحصاءات، مستخدمون، قنوات، إعدادات، بث، سجل.
- بث جماعي مع احترام 429 واستئناف بعد إعادة التشغيل.
- عربي/إنجليزي، RTL، أزرار ورسائل مترجمة بالكامل.
- أمان: تحقق magic bytes + ffprobe، بث للملفات إلى القرص، منع المسارات،
  حدود معدل، حظر تلقائي، وسجل تدقيق.
- Docker + Local Bot API لرفع حد التنزيل إلى 2GB.

### المتطلبات

- Node.js **24 LTS** أو أحدث (تم الاختبار على v26.10.0).
- ffmpeg و ffprobe على `PATH`.
- ذاكرة: ≈1GB للموديل السريع، و≈2GB لوضع الدقة.
- مساحة: الموديل 0.5GB (سريع) / 1.4GB (دقة).
- توكن من [@BotFather](https://t.me/BotFather).
- لملفات أكبر من 20MB: Local Bot API (يحتاج `api_id` و`api_hash` من
  [my.telegram.org](https://my.telegram.org)).

> **مهم:** بدون Local Bot API، تيليجرام يحدّ تنزيل ملفات البوت إلى **20MB**.
> البوت يدعم حتى 2GB عند تشغيل `telegram-bot-api` المحلي.

### التثبيت السريع (بدون Docker)

```bash
git clone <repo-url> transcriber-bot
cd transcriber-bot
npm ci
cp .env.example .env
# عدّل .env: BOT_TOKEN و ADMIN_IDS
npm run download:models
npm start
```

### إعداد `.env`

الحد الأدنى:

```dotenv
BOT_TOKEN=123456789:AA...
ADMIN_IDS=123456789
```

القيم الافتراضية الآمنة موجودة في `.env.example`. أهمها:

| المتغير | الافتراضي | الوصف |
| --- | --- | --- |
| `DB_PATH` | `./data/bot.db` | قاعدة SQLite |
| `ASR_MODEL_PATH` | `./models/cohere-transcribe-2.0-nano-Q8_0.gguf` | الموديل السريع |
| `ASR_ACCURATE_MODEL_PATH` | `./models/cohere-transcribe-2.0-Q4_K_M.gguf` | وضع الدقة |
| `AUTO_DOWNLOAD_MODELS` | `all` | تنزيل الموديلات الناقصة داخل Docker: all/fast/false |
| `AUTO_TUNE` | `true` | يكشف الأنوية/الرام/حدود cgroup ويضبط أحجام المجمعات تلقائيًا |
| `ACCURATE_MODE_DEFAULT` | `true` | وضع الدقة Q4_K_M مفعّل افتراضيًا |
| `LONG_FAST_THRESHOLD_MIN` | `0` | `0` = معطل (كل الملفات بالنموذج الدقيق)؛ عند تعيينه، الملفات الأطول من هذا الحد بالدقائق تستخدم النموذج الأخف |
| `ASR_THREADS` | `0` | `0` = تلقائي حسب أنوية السيرفر؛ قيمة صريحة = تجاوز يدوي |
| `ASR_ACCURATE_POOL_SIZE` | `0` | `0` = تلقائي؛ عدد workers للنموذج الدقيق |
| `ASR_FAST_POOL_SIZE` | `0` | `0` = تلقائي؛ عدد workers للنموذج السريع |
| `ASR_LANGUAGE` | `ar` | لغة التفريغ: `ar`, `en`, `zh`, ... أو `auto` للكشف التلقائي |
| `SEGMENT_SECONDS` | `300` | طول المقطع الصوتي (ثوانٍ) |
| `QUEUE_CONCURRENCY` | `0` | `0` = تلقائي؛ قيمة صريحة = تجاوز يدوي |
| `PREPARE_CONCURRENCY` | `0` | `0` = تلقائي؛ توازي التحميل وffmpeg |
| `WORKER_RECYCLE_JOBS` | `100` | إعادة تدوير worker بعد هذا العدد من القطع |
| `WORKER_IDLE_TTL_MS` | `600000` | تحرير الـ workers الزائدة بعد خمولها |
| `ETA_UPDATE_MS` | `60000` | فترة تحديث رسالة الانتظار/ETA |
| `DELIVERY_MAX_ATTEMPTS` | `4` | محاولات إرسال تيليجرام عند 429/أخطاء الشبكة |
| `JOB_DRAIN_MS` | `20000` | مدة الإيقاف الآمن قبل إعادة جدولة الوظائف |
| `MAX_QUEUE` | `50` | أقصى طول طابور |
| `FREE_ATTEMPTS` | `5` | المحاولات المجانية |
| `DAILY_MINUTES` | `120` | حصة المشترك اليومية |
| `MAX_FILE_MB` | `2000` | حد الحجم |
| `MAX_DURATION_MIN` | `180` | حد المدة |
| `SUBSCRIPTION_FAIL_OPEN` | `false` | السماح عند تعذر فحص الاشتراك |
| `TZ` | `Asia/Riyadh` | توقيت تصفير الحصة |
| `LOG_LEVEL` | `info` | مستوى السجل |

### الموديلات

داخل Docker، يقوم الـ entrypoint تلقائيًا بتنزيل الموديلات الناقصة عند أول تشغيل:

```dotenv
# all = الموديلان، fast = السريع فقط، false = يدوي
AUTO_DOWNLOAD_MODELS=all
```

التنزيل يتم من GitHub Release أولًا ثم Hugging Face كبديل، مع التحقق من SHA-256.
أول تشغيل قد يستغرق عدة دقائق حسب سرعة السيرفر (≈1.8GB).

داخل Docker تُحفظ الموديلات في volume مستقل اسمه `models-data`، وليس داخل مجلد
المشروع، حتى لا تُحذف عند إعادة نشر المشروع من aaPanel.

```bash
docker compose exec bot ls -lh /app/models
docker volume ls | grep models-data
```

للتنزيل اليدوي/المسبق:

```bash
# السريع (مطلوب افتراضيًا، ~528MB)
npm run download:models

# السريع + الدقة (~1.4GB إضافية)
npm run download:models -- --profile all

# أو نزّل من أصول GitHub Release
npm run download:models -- --source github
```

رابط الإصدار: https://github.com/rn0x/transcriber-bot/releases/tag/models-v1
(كل موديل أصل Release منفصل، مع SHA-256 داخل الملاحظات).

المصدر الرسمي: `handy-computer/cohere-transcribe-2.0-nano-gguf` و
`handy-computer/cohere-transcribe-2.0-gguf` على Hugging Face. الموديل يعمل
على WAV أحادي 16kHz، والبوت يحوّل تلقائيًا عبر ffmpeg. تم تنزيل الموديلين
واختبارهما محليًا؛ الموديل الدقيق ≈1.34GB وسرعته ≈4.6× وذاكرته ≈1.5GB.
ملفات GGUF لا تُرفع إلى git؛ نزّلها بالأمر أعلاه.

### Local Bot API (اختياري لكن مطلوب لـ 2GB)

1. احصل على `api_id` و`api_hash` من my.telegram.org.
2. ضعهما في `.env`:

```dotenv
TELEGRAM_API_ID=123456
TELEGRAM_API_HASH=abcdef...
```

3. شغّل Docker Compose (يبدأ الخدمتين تلقائيًا):

```bash
docker compose up -d --build
```

`docker-compose.yml` يضبط `TELEGRAM_API_ROOT=http://telegram-bot-api:8081`
ويحفظ ملفات الخدمة في volume دائم، ويشارك نفس volume مع البوت للقراءة المباشرة
للملفات الكبيرة (مع fallback إلى HTTP). يعمل البوت بـ uid/gid 101 (نفس مستخدم
صورة telegram-bot-api) حتى يستطيع قراءة الملفات المملوكة له.

إذا لم يكن لديك `api_id`/`api_hash` بعد، شغّل البوت مباشرة بـ `npm start`
(حد التنزيل 20MB)، أو احذف خدمة `telegram-bot-api` وتجاوز
`TELEGRAM_API_ROOT` من ملف compose.

### القنوات والاشتراك

عند أول تشغيل يُنشئ البوت القناتين:

- https://t.me/i8xApp
- https://t.me/tqw24h

**أضف البوت أدمنًا في كل قناة** (أو عضوًا على الأقل للقنوات العامة) حتى يستطيع
استدعاء `getChatMember`. من لوحة المدير:

```text
/channels
/addchannel @username
/addchannel -1001234567890 https://t.me/+invite
/testchannel 1
/togglechannel 1
/requireall 1 on
/delchannel 1
```

`require_all=1` يعني قناة إلزامية. إذا كانت كل القنوات غير إلزامية يكفي الانضمام
إلى واحدة. عند تعذر الفحص يُنبّه المديرون مرة كل ساعة، ولا تُخصم حصة المستخدم.

### التشغيل

```bash
npm start
```

- فحص الصحة: `npm run healthcheck`.
- السجل: JSON على stdout، أو ملف `LOG_FILE` مع تدوير.
- الإيقاف الآمن: `Ctrl+C` / `SIGTERM` — يوقف التحديثات، يكمل أو يعيد جدولة
  الوظائف، يغلق القاعدة خلال 15 ثانية.

### الاختبار

```bash
npm run check     # node --check لكل الملفات
npm test          # 81 اختبارًا: وحدات + تكامل + ASR حقيقي + auto-tune/pool + موثوقية + إحصاءات + soak
npm run test:soak # 100 وظيفة متتالية ومراقبة RSS
```

يستخدم الاختبار خادم Telegram وهميًا لمحاكاة `getMe`, `getFile`,
`getChatMember`, `sendMessage`, `copyMessage`, `callback_query`، إلخ. اختبار
ASR الحقيقي يستخدم `test/fixtures/jfk.wav` وموديل nano.

تم بناء صورة Docker والتحقق منها: الموديلان يُحمّلان على Linux CPU، والتفريغ
الفعلي داخل الصورة أنتج نص JFK الصحيح (11 ثانية → 2.6 ثانية).

### أوامر المستخدم

```text
/start     البداية
/help      المساعدة والحدود
/settings  اللغة وصيغة المخرجات ولغة التفريغ الافتراضية
/account   الاستخدام والحصة
/cancel    إلغاء الوظيفة الحالية
```

> ملاحظة: `/settings` للمستخدم العادي. إعدادات البوت العامة (ومنها النماذج
> والأزرار التي في الصورة) تكون من لوحة المدير `/admin` ← زر **الإعدادات**.

### أوامر المدير

```text
/adminhelp               شرح جميع أوامر المدير
/admin                   لوحة المدير
/stats                   إحصاءات البوت
/system                  حالة النظام والـ workers والطابور والعتاد المكتشف
/queue [page]            طابور المعالجة بالتفصيل مع صفحات
/user <id|@username>     عرض ملف مستخدم
/ban <id|@username>      حظر مستخدم
/unban <id|@username>    فك الحظر
/mute <id|@username> [دقائق]  كتم مؤقت
/unmute <id|@username>   فك الكتم
/grant <id|@username> [عدد]   منح محاولات إضافية
/setquota <id|@username> <دقائق|off>  حصة يومية مخصصة
/resetusage <id|@username>    تصفير استخدام اليوم
/resetfree <id|@username>     تصفير المحاولات المجانية
/vip <id|@username> on|off    عضوية VIP
/addadmin <id|@username>      ترقية إلى مدير
/deladmin <id|@username>      إزالة صلاحية المدير
/channels                عرض قنوات الاشتراك
/addchannel <@username|id> [رابط دعوة]  إضافة قناة
/delchannel <id>         حذف قناة
/togglechannel <id>      تفعيل/تعطيل قناة
/requireall <id> on|off  جعل القناة إلزامية
/testchannel <id>        اختبار صلاحية البوت
/set <key> <value>       free_attempts, daily_minutes,
                         max_file_mb, max_duration_min,
                         maintenance, fail_open, accurate_mode,
                         long_fast_threshold_min (0 = off; long files
                         above this many minutes use the lighter model),
                         asr_language (ar/en/zh/.../auto)
/broadcast               بث رسالة لكل المستخدمين
/logs                    آخر الأحداث
```

### إعدادات المدير واختيار النموذج (الأدق / الأخف)

يدخل المدير إلى لوحة الإعدادات من `/admin` ثم زر **الإعدادات**، وتظهر الأزرار
التالية:

- **الصيانة: مفعل/معطل** — إيقاف البوت مؤقتًا عن المستخدمين (المدير لا يتأثر).
- **السماح عند تعذر الفحص: مفعل/معطل** — السماح بالمرور إذا فشل فحص قنوات الاشتراك.
- **وضع الدقة: مفعل/معطل** (`accurate_mode`) — عند التفعيل (الافتراضي) يكون
  النموذج الأدق `cohere-transcribe-2.0-Q4_K_M` هو الأساس. عند التعطيل تُفرَّغ
  كل الملفات بالنموذج الأخف `nano Q8_0`.
- **أزرار «الطويل»** (`long_fast_threshold_min`) — تحدد الحد الزمني الذي تبدأ
  عنده الملفات الطويلة باستخدام النموذج الأخف بينما تبقى الملفات القصيرة على
  النموذج الأدق. علامة ✓ تدل على الاختيار المفعّل حاليًا:
  - **الطويل: إيقاف** = `0` (الافتراضي) — الميزة معطلة، وكل الملفات تستخدم النموذج الأدق.
  - **الطويل > 30 د / 60 د / 90 د / 120 د** — مثال: عند اختيار «الطويل > 30 د»
    فإن الملف الأطول من 30 دقيقة يستخدم النموذج الأخف، والملف الأقصر أو
    المساوي لـ 30 دقيقة يبقى على النموذج الأدق.
  - يمكن تعيين أي حد آخر بالأمر:
    ```text
    /set long_fast_threshold_min 45
    /set long_fast_threshold_min 0
    ```
  - عند تعطيل «وضع الدقة» تصبح كل الملفات على النموذج الأخف بغض النظر عن هذا الحد.
  - في `.env` يمكن ضبط الافتراضي عند أول تشغيل عبر `LONG_FAST_THRESHOLD_MIN`
    و `ACCURATE_MODE_DEFAULT` (القيم المخزّنة من لوحة المدير تبقى بعد إعادة التشغيل).

بقية الإعدادات القابلة للتغيير عبر `/set <key> <value>`:

| المفتاح | الافتراضي | الوصف |
| --- | --- | --- |
| `free_attempts` | `5` | عدد المحاولات المجانية قبل بوابة الاشتراك |
| `daily_minutes` | `120` | الحصة اليومية للمشتركين بالدقائق |
| `max_file_mb` | `2000` | أقصى حجم ملف بالميجابايت |
| `max_duration_min` | `180` | أقصى مدة ملف بالدقائق |
| `maintenance` | `off` | وضع الصيانة |
| `fail_open` | `off` | السماح عند تعذر فحص الاشتراك |
| `accurate_mode` | `on` | استخدام النموذج الأدق افتراضيًا |
| `long_fast_threshold_min` | `0` | حد استخدام النموذج الأخف للملفات الطويلة (0 = معطل) |
| `asr_language` | `auto` | لغة التفريغ الافتراضية العامة |

### لغة التفريغ

بعد إرسال أي Voice/Audio/Video/ملف تظهر أزرار اختيار اللغة قبل بدء المعالجة:

- **كشف تلقائي** — 14 لغة
- العربية، الإنجليزية، الصينية، اليابانية، الكورية، الفرنسية، الألمانية،
  الإسبانية، الإيطالية، البرتغالية، اليونانية، الهولندية، البولندية، الفيتنامية

يمكنك تحديد لغة افتراضية من `/settings`، لكن الاختيار يظهر لكل ملف على حدة.
المدير يمكنه تغيير الافتراضي العام عبر `/set asr_language auto`.

### الصيغ والمخرجات

- `text`: النص داخل المحادثة مقسمًا على حدود الجمل (≤3800 حرف) مع «جزء 1/N».
- `txt`: ملف UTF-8 بفقرات مرقمة.
- `json`: `{job_id,user_id,file_name,duration_sec,language,model,created_at,text,segments[],words[]}`.
- `sql`: `CREATE TABLE IF NOT EXISTS transcripts` + `INSERT` بقيم مهربة.
- `srt` / `vtt`: ترجمة من طوابع الكلمات.

### النشر على سيرفر Linux 16GB بدون GPU

```bash
sudo apt update
sudo apt install -y git docker.io docker-compose-plugin ffmpeg
git clone <repo-url> /opt/transcriber-bot
cd /opt/transcriber-bot
cp .env.example .env && nano .env
# الموديلات تُنزّل تلقائيًا عند أول تشغيل (AUTO_DOWNLOAD_MODELS=all)
docker compose up -d --build
docker compose logs -f bot
```

لنقل صورة مبنية مسبقًا بدل البناء على السيرفر:

```bash
# على جهاز البناء
docker save rn0x/transcriber-bot:latest | gzip > transcriber-bot.tar.gz
# ارفع الملف عبر مدير ملفات aaPanel ثم:
gunzip -c transcriber-bot.tar.gz | docker load
cd /opt/transcriber-bot
docker compose up -d --no-build
```

تقدير الموارد (CPU 8 أنوية حديثة):

| الوضع | RAM | السرعة | 30 دقيقة |
| --- | --- | --- | --- |
| nano Q8_0 | ≈0.7–1.0GB/worker | ≈8–11× | ≈3–4 دقائق |
| 2B Q4_K_M | ≈1.5–1.8GB/worker | ≈3–4× أبطأ | ≈10–12 دقيقة |

**وضع الدقة Q4_K_M هو الافتراضي.** عند تشغيل `AUTO_TUNE=true` يكتشف البوت
الأنوية الفعلية وحدود cgroup (CPU/RAM) ومساحة القرص وحجم الموديلات، ثم يوزع
threads وworkers تلقائيًا مع هامش أمان. على سيرفر 8 أنوية و16GB مثلًا يختار
عادة 2–3 workers للنموذج الدقيق مع 2–3 threads لكل worker؛ الـ workers الزائدة
تُنشأ عند الطلب وتُحرر عند الخمول. أي قيمة صريحة في `.env` تتجاوز الاختيار
التلقائي. يمكن مشاهدة الإعداد المختار وسبب القرار من `/system` في لوحة المدير.

الطابور يدعم ملفات قصيرة وطويلة معًا: الجدولة تُفضّل القصيرة مع aging يمنع
تجويع الطويلة، وتُوزّع مقاطع الملف الطويل على أكثر من worker. الملفات المؤقتة
تُحذف فور انتهاء الوظيفة، وتُحفظ نقاط تقدم المقاطع في SQLite للاستئناف بعد
إعادة التشغيل.

### استكشاف الأخطاء

| المشكلة | الحل |
| --- | --- |
| `ASR model file is missing` | `npm run download:models` |
| `ffmpeg and ffprobe must be installed` | ثبّت ffmpeg وأضفه إلى PATH |
| `Invalid configuration` | راجع `.env`؛ التوكن يجب أن يشبه `123:ABC` |
| فشل التحقق من القناة | أضف البوت أدمن، وتأكد من المعرّف |
| ملف أكبر من 20MB لا يُنزَّل | شغّل Local Bot API واضبط `TELEGRAM_API_ROOT` |
| `Cannot find module better-sqlite3` | استخدم Node 24 وأعد `npm ci` |
| الذاكرة ترتفع | راقب `WORKER_RECYCLE_JOBS` و`ASR_THREADS` |

### الأمان

لا ترفع `.env` أو `models/` أو `data/` إلى git. البوت لا يسجّل التوكن أو
المسارات الحساسة، يتحقق من كل زر إداري من الخادم، ويعزل كل ملف داخل مجلد
وظيفته. راجع `AGENTS.md` للممنوعات الكاملة.

---

## English

### Features

- Fully local Arabic/English transcription with transcribe.cpp GGUF models.
- Auto language detection across 14 languages, or an explicit `asr_language`
  (`ar`, `en`, `zh`, `ja`, ...).
- Voice, audio, video, video notes, forwarded media, and audio/video documents.
- Private chats only: groups, supergroups and channels are ignored completely,
  including admin commands.
- Per-file language picker: Auto or 14 languages (Arabic, English, Chinese,
  Japanese, Korean, French, German, Spanish, Italian, Portuguese, Greek, Dutch,
  Polish, Vietnamese).
- Persistent SQLite job queue, restart recovery, immediate cancellation.
- Free attempts → subscription gate; daily minute quota for subscribers; VIP
  unlimited.
- Outputs: in-chat text, TXT, JSON, SQL, SRT, VTT.
- 24-hour per-user result cache (no reprocessing, no quota charge).
- Complete in-bot admin panel: stats, users, channels, settings, broadcast, logs.
- Broadcast with rate limiting, 429 retry, and restart resume.
- Arabic/English UI, RTL-safe, all strings from locale files.
- Security: magic-byte + ffprobe validation, streamed downloads, path sandboxing,
  rate limits, auto-ban, audit log.
- Docker + local Bot API for the 2 GB download limit.

### Requirements

- Node.js **24 LTS+** (tested on v26.10.0).
- `ffmpeg` and `ffprobe` on `PATH`.
- RAM ≈1 GB (fast model) / ≈2 GB (accuracy model).
- Bot token from [@BotFather](https://t.me/BotFather).
- `api_id`/`api_hash` from [my.telegram.org](https://my.telegram.org) if you
  need the local Bot API.

> **Important:** without a local Bot API server, Telegram limits bot downloads
> to **20 MB**. The local server raises this to 2 GB.

### Quick start

```bash
git clone <repo-url> transcriber-bot
cd transcriber-bot
npm ci
cp .env.example .env
# edit BOT_TOKEN and ADMIN_IDS
npm run download:models
npm start
```

Both models were downloaded and verified locally: nano Q8_0 (503 MB, ≈10.8×)
and the accuracy model Q4_K_M (1.34 GB, ≈4.6×, ≈1.5 GB RSS). The GGUF files
are intentionally not committed; download them with the command above.

GitHub release assets:
<https://github.com/rn0x/transcriber-bot/releases/tag/models-v1>

```bash
npm run download:models -- --source github
```

The Docker entrypoint automatically downloads missing models on first start
(`AUTO_DOWNLOAD_MODELS=all` by default; use `fast` for nano only or `false`
for manual/offline provisioning). Models live in the `models-data` Docker
volume, not inside the project directory, so aaPanel redeploys do not delete
them.

```bash
docker compose exec bot ls -lh /app/models
docker volume ls | grep models-data
```

### Docker (recommended for production)

```bash
cp .env.example .env
# edit BOT_TOKEN, ADMIN_IDS, TELEGRAM_API_ID, TELEGRAM_API_HASH
# models are downloaded automatically on first start (AUTO_DOWNLOAD_MODELS=all)
docker compose up -d --build
docker compose logs -f bot
```

To transfer a prebuilt image instead of building on the server:

```bash
# on the build machine
docker save rn0x/transcriber-bot:latest | gzip > transcriber-bot.tar.gz
# upload via aaPanel File Manager, then on the server:
gunzip -c transcriber-bot.tar.gz | docker load
cd /opt/transcriber-bot
docker compose up -d --no-build
```

Compose runs the bot plus `aiogram/telegram-bot-api` with a persistent volume,
shares that volume read-only with the bot for direct large-file reads (HTTP
fallback), sets `TELEGRAM_API_ROOT=http://telegram-bot-api:8081`, and runs the
bot as uid/gid 101 to match the Bot API server's file ownership.

If you do not have `api_id`/`api_hash` yet, run the bot directly with
`npm start` (20 MB download limit), or remove the `telegram-bot-api` service
and the `TELEGRAM_API_ROOT` override from compose.

### Channels

On first run the bot seeds `https://t.me/i8xApp` and `https://t.me/tqw24h`.
**Add the bot as an administrator** in each channel (or as a member for public
channels). Manage them from `/admin` or with `/addchannel`, `/testchannel`,
`/togglechannel`, `/requireall`, `/delchannel`.

`require_all=1` marks a channel mandatory. If no channel is mandatory, joining
any one is enough. Configuration errors are reported to admins once per hour
and never consume a user's quota.

### Admin commands and model routing

Use `/admin` to open the admin panel (`/adminhelp` lists every command):

```text
/admin                   admin panel (stats, system, queue, users, channels, settings, broadcast, logs)
/adminhelp               full admin command reference
/stats                   comprehensive bot statistics (all-time + today)
/system                  hardware, ASR pools, ETA and active jobs
/queue [page]            paginated queue with contact links, media type, duration, stage and cancel buttons
/user <id|@username>     show a user profile
/ban /unban <id|@username>
/mute /unmute <id|@username> [minutes]
/grant <id|@username> [count]
/setquota <id|@username> <minutes|off>
/resetusage <id|@username>
/resetfree <id|@username>
/vip <id|@username> on|off
/addadmin /deladmin <id|@username>
/channels /addchannel /delchannel /togglechannel /requireall /testchannel
/set <key> <value>       change a global setting
/broadcast               broadcast a message to all users
/logs                    recent admin events
```

The admin panel **Settings** page controls:

- **maintenance** — block user requests while admins still have access.
- **fail_open** — allow access when the subscription channel check is unavailable.
- **accurate_mode** — when on (default) the accurate `Q4_K_M` model is the base;
  when off every file uses the lighter `nano Q8_0` model.
- **Long files** (`long_fast_threshold_min`) — chooses when long files switch to
  the lighter model while shorter files stay on the accurate model. The ✓ marks
  the active choice:
  - **Long: off** (`0`, default) — feature disabled, all files use the accurate model.
  - **Long > 30m / 60m / 90m / 120m** — files strictly longer than that many
    minutes use the lighter model; shorter or equal files use the accurate model.
  - Any other threshold: `/set long_fast_threshold_min 45` (and `0` to turn off).
  - If `accurate_mode` is off, all files use the lighter model regardless of this threshold.
  - `.env` defaults are `LONG_FAST_THRESHOLD_MIN=0` and `ACCURATE_MODE_DEFAULT=true`;
    changes saved from the admin panel persist in SQLite across restarts.

Other `/set` keys: `free_attempts`, `daily_minutes`, `max_file_mb`,
`max_duration_min`, `maintenance`, `fail_open`, `accurate_mode`,
`long_fast_threshold_min`, `asr_language`.

### Testing

```bash
npm run check
npm test
npm run test:soak
```

`npm test` runs config, migrations, quotas, formatting, subscription, rate-limit,
broadcast, media probing/segmentation, real ASR when the model/fixture exist,
auto-tune/pool/scheduler/ETA/resilience tests, the mock Telegram integration
suite, and the 100-job soak/restart recovery tests. Update the count printed by
the runner when reporting results.

The Docker image was built and verified: both models load on Linux CPU, and
real inference inside the image produced the correct JFK text (11s → 2.6s).

### Transcription language

After you send any voice/audio/video/file, the bot shows language buttons before
processing starts:

- **Auto detect** — 14 languages
- Arabic, English, Chinese, Japanese, Korean, French, German, Spanish, Italian,
  Portuguese, Greek, Dutch, Polish, Vietnamese

You can set a default in `/settings`; the picker still appears for every file.
Admins can change the global default with `/set asr_language auto`.

### Output formats

`text` (split at sentence boundaries, 3800 chars max, part numbering), `txt`,
`json`, `sql`, `srt`, `vtt`. Documents use sanitized file names and are sent
as Telegram documents.

### Production sizing and auto-tuning (Linux, no GPU)

| Mode | RAM | Speed | 30 min audio |
| --- | --- | --- | --- |
| nano Q8_0 | ≈0.7–1.0 GB per worker | ≈8–11× realtime | ≈3–4 min |
| 2B Q4_K_M | ≈1.5–1.8 GB per worker | ≈3–4× slower | ≈10–12 min |

**Accurate Q4_K_M mode is the default.** With `AUTO_TUNE=true` the bot detects
physical cores, CPU/RAM cgroup quotas (Docker), free disk and model sizes, then
picks pool sizes and threads per worker automatically with safety headroom. On
an 8-core / 16 GB host it typically selects 2–3 accurate workers × 2–3 threads;
extra workers scale up on demand and idle workers are released. Explicit `.env`
values (`ASR_THREADS`, `ASR_ACCURATE_POOL_SIZE`, `QUEUE_CONCURRENCY`, ...)
override auto-tuning. Check the chosen configuration live with `/system` in the
admin panel.

Short and long files share the queue fairly: short jobs are preferred while
aging prevents starvation, and long files split across multiple workers. Per-
segment checkpoints in SQLite let interrupted jobs resume after restarts, and
temporary WAV files are deleted when each job finishes. Telegram delivery uses
bounded retry/backoff (including 429 `retry_after`) and keeps the cached result
if delivery still fails so no transcript is lost.

### Troubleshooting

| Symptom | Fix |
| --- | --- |
| Missing ASR model | `npm run download:models` |
| ffmpeg/ffprobe missing | install ffmpeg and put it on PATH |
| Config validation error | check `.env`; token looks like `123:ABC` |
| Channel verification fails | add the bot as channel admin and verify the id |
| Files >20 MB fail | run the local Bot API and set `TELEGRAM_API_ROOT` |
| `better-sqlite3` load error | use Node 24 and rerun `npm ci` |
| High memory | inspect `/system`; lower `ASR_ACCURATE_POOL_SIZE` or raise `AUTO_TUNE_RESERVE_MB` |
| Slow queue | inspect `/system` pools/ETA; keep `AUTO_TUNE=true` or raise workers if RAM allows |

### Security

Never commit `.env`, `models/`, or `data/`. All admin actions are re-authorized
on the server, callback payloads are whitelisted, user files stay inside their
job directory, transcripts are HTML-escaped, and the token is never logged.
See `AGENTS.md` for the full policy.

---

## License / الترخيص

Application code: MIT. The GGUF model weights are distributed by their authors
under their own licenses (Cohere Transcribe 2 is Apache-2.0). transcribe.cpp is
MIT.
