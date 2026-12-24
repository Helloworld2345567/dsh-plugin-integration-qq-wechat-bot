# Configuration Reference

[简体中文](../cn/configuration.md) | English

This page documents only configuration read by current code/tests. Setting an unlisted environment variable does not add support for it. The UI supports Chinese and English; personas accept only `schemaVersion: 4`.

## Precedence and general rules

- Personas own prompts and files; each bot stores its model, replies, media, tool and skill permissions. Bots can share personas; switching preserves history, bot settings and session overrides.
- Persona edits in the panel create revisions. Bot settings save independently. These edits apply next turn. Existing bots copy runtime settings once from their V4 persona and retain their own settings after that.
- Under **Bots → Run → Trusted users**, expand **Add from private chats** to choose a user by ID, platform, current session and persona. **Add** and **Remove** update that bot’s trusted list immediately.
- In trusted private chats the main agent can choose a listed chat model, persona, image service or TTS/STS voice to fulfill a task. It honors the user’s named choice and keeps the current selection when it meets the request. A successful switch saves the choice for the session and applies to the next model request or matching media operation in the current turn. Jobs already running keep their original settings.
- Configure image services under Services and select them in bot media settings; other media use managed Service Profiles. Harness credentials owns QQ/WeChat, chat-model and media-analysis credentials.

## Product and runtime directories

Environment variables do not change persona revisions; changes normally require restarting the process that inherits them. Configure paths locally and use placeholders in public reports.

Standalone scripts directly accept only `BOT_HOME`, `BOT_WORKSPACE_ROOT` and `BOT_PYTHON` for operator directory configuration. Children receive fixed `DSH_HOME=BOT_HOME`, `DSH_AGENTS_HOME=BOT_HOME/agents`, `BOT_PERSONAS_ROOT=BOT_HOME/personas`, and `BOT_DATA_HOME=BOT_WORKSPACE_ROOT/.runtime/storages/bot-integration`. External values with those names do not override product layout. Only existing-Harness/direct-plugin launches use their individual defaults.


| Variable/configuration | Default behavior and scope | Restart |
| --- | --- | --- |
| `BOT_HOME` | Product root; defaults to working-directory `.runtime/bot-data`; used by launcher, lifecycle and installation records | Yes |
| `DSH_HOME` | Existing-Harness/direct-plugin data-root fallback; participates in plugin-directory derivation. Standalone fixes it to `BOT_HOME` | Yes |
| `BOT_DATA_HOME` | Existing/direct-plugin SQLite directory, ahead of `DSH_HOME` derivation. Standalone fixes workspace `.runtime/storages/bot-integration` | Yes |
| `BOT_WORKSPACE_ROOT` | Defaults to working-directory `.runtime/workspaces`; first standalone install writes `BOT_HOME/workspace.json`, reused at startup. Sessions, attachments, caches and worker workspaces | Yes |
| `BOT_PERSONAS_ROOT` | Existing/direct-plugin persona root, otherwise derived from plugin data. Standalone fixes `BOT_HOME/personas` | Yes |
| `BOT_PYTHON` | Media interpreter; existing Harness defaults to `python`, standalone to `BOT_HOME/media-venv`. Requires Python 3.12/3.13 and base requirements | Yes |
| `OPENAI_API_KEY`, `GEMINI_API_KEY`, or the variable selected in Services | Credential source for image services; OpenAI reads `openAiKeyEnv`, Google Gemini reads `googleKeyEnv`, defaulting to `OPENAI_API_KEY` and `GEMINI_API_KEY` respectively. ComfyUI does not use a key | After changing the value |
| `BOT_VOICE_MODELS_ROOT` | Initial voice-library root; saved panel settings win. Models/weights/reference audio remain external | Yes, or reopen/refresh service |
| `BREEZE_TTS_URL` | Default Breeze-TTS-2.cpp HTTP address; saved panel address wins | Yes, or reopen/refresh |
| `GPT_SOVITS_ROOT` | Default external GPT-SoVITS startup directory; saved panel value wins. Used only by explicit Start, never automatic | Yes |
| `BREEZE_TTS_ROOT` | Default external Breeze startup directory; saved panel value wins. Explicit Start only | Yes |
| `BREEZE_TTS_VOICES_ROOT` | Default `.breeze` directory; saved panel value wins; refresh discovers saved voices | Yes, or refresh |

The host injects `BOT_ANALYSIS_API_KEY` from Harness credentials per task; the launcher generates `BOT_LAUNCH_TOKEN`; directory-opening actions temporarily inject `BOT_OPEN_DIRECTORY`. Do not set, record or commit these runtime values.

The OpenAI and Google addresses saved in the Services panel must be HTTPS without credentials, query or fragment. The key field stores only an uppercase environment-variable name, never its value. Google defaults to `https://generativelanguage.googleapis.com/v1beta`, model `gemini-2.5-flash-image`, and key variable `GEMINI_API_KEY`. ComfyUI uses the saved local `comfyUiBaseUrl` and API workflow path. Direct script calls use `--protocol`, `--base-url`, `--model` and `--workflow` for the relevant settings; `--api-key-env` selects the credential variable. A missing selected credential fails without trying another variable. See the [image-generation skill](../../skills/image-generation/SKILL.md).

Address, model, protocol and workflow are explicit arguments, without environment fallbacks. OpenAI-compatible and Google requests can set `image_generation.model` for one operation without changing defaults or automatically switching models on failure; ComfyUI models come from the workflow.

### Session image service selection

In trusted private chats, `/image` or `/image list` shows the current-turn and next-turn image services and session override state. Use `/image openai`, `/image comfyui` or `/image google` to choose the service for subsequent messages. Protocol names are case-insensitive.

For a request such as “use ComfyUI to edit the image I quoted,” the model can switch with `bot_image_control` and edit the image with ComfyUI in the same turn. Selection precedence is session override → bot image settings → global Services default. `/image reset` clears the session override.

Overrides survive restarts, new or cleared sessions, and persona switches. Restoring history uses that session's saved selection. Disabled image capabilities prevent setting a service, but queries and clearing overrides remain available. Commands only select existing service configuration: they do not change addresses, keys, models or workflows, probe service health, or automatically switch services after generation failures.

### Direct image generation and editing

With the image skill and tool enabled, the following commands call the image service selected for the turn. A successful request delivers images.

| Example message | Result |
| --- | --- |
| `/draw A rain-soaked street reflecting the neon lights` | Generate from text with the service's default size and count. |
| `/draw --size 1024x768 --n 2 A mountain ridge in a woodcut style` | Request a specific resolution and count. |
| `/edit Change the sky to sunset and keep the person's expression` | Edit images attached to or quoted by this message, or images staged immediately beforehand. |

The Chinese prefixes `生图：` and `生成图片：` select generation. `修图：` and `编辑图片：` select editing. Each accepts either an ASCII or a full-width colon. Ordinary requests in natural language continue through the chat model.

To edit an image the bot just sent, reply to that image message with `/edit` and the requested changes. The host looks up an exact platform message ID within the same channel identity and uses the locally retained image. QQ supplies the ID in its send receipt. WeChat iLink needs matching server IDs in both the send response and the quoted message. If iLink only acknowledged the send, or the stored image has been cleaned up, attach the image again.

Put optional `--size WxH` and `--n count` before the prompt. Use a separate `--` if the prompt itself starts with two hyphens, as in `/draw -- --n is the text on the poster`. Size and count depend on the selected service or workflow. For example, Google may return multiple images from one request and rejects a requested count of two. Use `/draw` with text only. For multiple reference images, `/edit` preserves their order and removes duplicate attachment handles. The selected service determines how many references it accepts.

ComfyUI edits use one reference input. The workflow needs one `LoadImage` connected to the image output, for example through `VAEEncode` into the sampler. If the input cannot be identified, the plugin asks for an editing workflow before uploading.

## Statistics, estimates and task flags

In **Statistics**, compare similar periods with the same bot, model and call category filters. Model details include the provider. Categories distinguish the main agent, subagents, compaction, media, progress notices and session titles. Historical totals use available records only. Calls without a task ID still count toward the overview.

- **Cache hit rate** is weighted by tokens. When the exact native total equals the sum of the disjoint input, output and reported cache counters, omitted cache counters are zero. Inclusive media prompt totals do not establish that. Only calls with known cache reads and a measurable positive input total qualify. Divide total cache reads by total input for those calls, including uncached input, reads and writes. Check the share of measurable calls alongside the rate. The rate is unknown when no calls qualify.
- **Estimated cost** uses the currently configured prices effective at the time of each call, summed separately by currency. Check the share of priced calls. Missing prices, incomplete counters that affect pricing, inconsistent totals and unpriced cache writes leave a call's cost unknown. Totals include known amounts only and exclude charges such as per-image or per-second fees. Check the provider's bill for the actual charge.

Set the variables in the environment that starts Harness and restart it after changes. For standalone installations, restart the entire launcher. The project does not automatically load `.env`. Replace the fictional provider, model and rates in this PowerShell example before use.

```powershell
$env:BOT_TOKEN_RATES_JSON = '[{"provider":"example","model":"sample","currency":"CNY","input":1,"read":0.1,"write":1,"output":2}]'
$env:BOT_TASK_ALERTS_JSON = '{"calls":12,"tokens":100000,"cost":{"CNY":0.5}}'
```

`BOT_TOKEN_RATES_JSON` takes an array of prices. The default `[]` disables estimates.

| Fields per row | Values and scope |
| --- | --- |
| `provider`, `model`, `currency` | Match the first two IDs exactly as recorded on calls. Use three uppercase letters for the currency. |
| `input`, `read`, `write`, `output` | Nonnegative prices **per million tokens** for uncached input, cache reads, cache writes and output respectively. `write` is optional. Output already includes reasoning tokens. |
| `from`, `to` | Optional Unix milliseconds or ISO 8601 timestamps with a time zone. Start inclusive, end exclusive. The start defaults to timestamp 0. An omitted end extends to the next price for the same provider and model. |
| `peakMultiplier`, `holidays` | Optional positive multiplier on all rates Monday–Friday 09:00–12:00 and 14:00–18:00 UTC+8, excluding end times. List excluded dates as an array of `YYYY-MM-DD` strings. |

Duplicate start times or explicitly overlapping intervals for one provider and model, or any invalid field, disable the whole price table. Gaps remain unpriced. Editing historical rates changes historical estimates.

`BOT_TASK_ALERTS_JSON` applies to each task within the current filters. `calls` and `tokens` are positive integers, defaulting to 12 calls and 100000 known tokens. `cost` maps currencies to positive amounts per task and defaults to `{}`. Reaching any threshold flags the task in Statistics without stopping execution or sending a platform notification. Fields are optional. Invalid configuration restores all default thresholds.

### Early compaction based on estimated cost

Early compaction defaults off. To enable it, configure prices and set `BOT_COST_COMPACTION=1`. Normal context pressure handling, overflow recovery and manual compaction remain available. A summary request adds cost, may lose details and can reduce cache hits on the next request. Check call frequency and prices for long sessions before enabling it.

1. At the start of a main-agent turn, the current context and each of the last four main-model requests in that session must reach 32768 input tokens. The provider and model must match. Each of the four requests needs known cache reads and a positive cost estimate in the same currency. A turn can contribute multiple requests.
2. The candidate history must end at a completed reply and remove at least half the context. The leading system message, at least three recent turns and at least 16% of the context remain.
3. The forecast covers four future requests. It uses the lowest effective input price in the sample, excludes output charges and also checks current prices, taking the lower value. It deducts 2048 tokens from the removal per request. Overhead includes the full summary input, up to 1024 summary output tokens and the retained input of the first request after compaction. Each input estimate adds 2048 tokens and uses the highest current input, read or write price.
4. Forecast savings must exceed 125% of that overhead to attempt early compaction. After compaction or an error during the attempt, the next five main-agent turn checks skip the forecast. Fewer follow-up requests or a change in cache behavior can still raise actual costs.

## Chat context and tool costs

These behaviors apply automatically. Routine chat starts each turn with only `bot_tools`. The model loads the smallest set of tools it needs together in one `names` array. After validation of the whole batch, tools become available at the next step. Loading does not execute tools. Later loads add only new rules. The main agent and subagents load tools independently, reset each turn and recheck permissions at execution.

### Context reuse

A separate time notice appears at the first step of each turn. With the same model and settings, the native snapshot can reuse unchanged memory and skill context. Harness sends incremental tool declarations where supported and refreshes declarations when it cannot express a change. A model switch or compaction may require resending context. Provider cache hits are not guaranteed.

### Images and audio

Loading `image_generation` also reads the authorized built-in image skill, saving a separate `skill` call. Within a turn, the main agent and subagents can share concurrent image generation, editing or transcription requests and reuse complete results when the service, model, ordered input attachments and parameters match. An agent can omit pixels or transcripts it has already received.

The model should use `image_generation.newVersion=true` only when the user explicitly requests another version with identical parameters. A new version may incur another charge. Reuse the attachment for redelivery. The flag applies to the tool only and preserves retry limits.

### Paging tool results

Selected web, document, search, file, terminal and session tools can preview the beginning and end of text over 4096 and up to 1000000 UTF-16 code units.

The model passes `page.ref` to `bot_read_more` and continues from `page.nextOffset` or searches with a literal `query` (up to 256 units and no longer than a page). The zero-based `offset` and `limit` of 2–6000 (default 6000) use UTF-16 units. `nextOffset=null` ends the saved result. Pages cannot recover text truncated upstream.

Each agent retains at most 16 results and 1000000 units in total per turn, evicting the oldest first. Access expires at turn end or permission revocation. Larger results follow host handling.

The `bot_stats` tool defaults to a summary. Set `detail` to `bots`, `models`, `trend`, `groups`, `tasks` or `alerts`. `offset` starts at 0 and `limit` defaults to 5 rows (range 1–20). A page may be shorter, so follow the returned `nextOffset`.

## Installer, launcher and Harness variables

`BOT_INSTALL_LAYERS` defaults to required `core,basic-media`, with optional `voice-generation`, `music`, `singing-rvc`; CLI `--layers=` takes priority. `BOT_SOURCE_ROOT` is for source installation, testing and rollback validation only.

Harness manages `DSH_PROFILE`, `DSH_PROFILE_DIR`, `DSH_SESSION_ID` and `DSH_WEB_URL`; they are not plugin settings. Existing Harness installs with `dsh plugin --profile <profile> add .`; standalone products use `scripts/install.mjs`, `scripts/start.mjs` and `scripts/stop.mjs`.

## Plugin Config (not environment variables)

TTS and STS voices are independent. Refresh under **Bots → Media** scans saved library settings without first saving the draft. Voice selection remains in the bot draft with other edits until **Save**, then applies next turn. Addresses/directories save on **Services**. ASR/video understanding follow the bot's chat model; ASR can independently select chat or transcription protocol.

Under **Bots → Run**, choose settings for the bot and click **Save**. Changes apply from the next turn.

- **Progress replies** are on by default every 60 seconds, adjustable from 10 to 3600 seconds. Set **Reminder source** to **Local template** (`progressReply.mode=local`) to keep private progress notices without making model calls for them. Turn progress replies off to send only final results.
- **Reasoning effort** lists the levels supported by the selected model. For routine chat, choose `low` when offered or leave the field blank for the default. This setting preserves session overrides and other bots' choices. Compare reasoning tokens, total cost and answer quality on similar tasks.

The main Config schema has these fields, configurable in the Harness bundle:

| Field | Default/purpose | Restart |
| --- | --- | --- |
| `dataDir` | Bot runtime directory; absent value derives from `BOT_DATA_HOME`, `DSH_HOME` and `.runtime/bot-data` | Plugin reload |
| `python` | Media worker interpreter; otherwise `BOT_PYTHON` or `python` | Plugin reload |
| `debounceMs` | Wait after the latest inbound message when fewer than 8 are pending in a session. Default `2000` ms, range `0–60000`. At 8, the oldest batch is scheduled immediately or when the current turn finishes. | Plugin reload |
| `autoStart` | `true`; `false` loads panel/configuration/history and waits for explicit service start before channels/background tasks | Plugin reload |
| `messageLocale` | `zh` (default) or `en` for all bots' help/results/errors/progress. Saves immediately under **Services → Bot service**, persisted by Harness | No; subsequent operations |

### Workspaces and attachment cleanup

A bot's custom Workspace path is a root. Both default and custom roots append `<botId>/<scopeKey>`; Agents work under `sessions/<sessionId>/`, with ordinary artifacts in `outputs/`. The channel media library remains separate, so new sessions can reuse retained media by attachment ID. The panel shows resolved directories.

Workspace provides registered-byte statistics, kind/origin/cutoff filters, a cleanup preview and keep markers. Cleanup only removes selected registered attachments, protecting current sessions, active tasks, pending or retryable deliveries and kept items. Session deletion removes its session directory and registered attachments, retaining attachments still used by other sessions. Overview exports readable JSONL on request instead of rewriting it after every turn.

Deleting the current session stops its tasks and creates a blank session retaining model/voice/image-service overrides; deleting an older session leaves the current one unaffected. Session deletion also removes its attachments marked as kept. Attachments still used by other sessions, user files outside session directories and long-term memories remain. Bot deletion stops tasks, removes authorization and permanently clears its sessions, messages, memories, attachments, media jobs and automation records, retaining personas and other user files. The old bot ID stays reserved; use a new ID for a new bot.

### Language scopes

UI follows Harness `locale.preference` independently of global `messageLocale`. UI switching does not rewrite system-message settings, personas, drafts or TTS `promptLang`/`textLang`.

Commands, ordinary turns and each automation run capture system-message language at start. Active tasks, queued session actions and their restart recovery retain that language. Recurring tasks use the latest setting on the next run. Old configuration/records without a language field mean Chinese; generated messages are neither retranslated nor resent.

Panel-created personas receive initial text once in the current UI language. Fresh-install built-in personas preserve identity/behavior but follow user/conversation language rather than requiring Chinese. Existing installations' personas are not rewritten. Built-in skills/model operation instructions use one English source; normal replies follow persona/user requirements.

### Offline cleanup of existing development configurations

Fresh configurations can skip this step. To reuse an older development installation, stop the plugin and back up the configuration directory and database. Run the following SQLite statement in `bots.sqlite` to remove retired media fields from bots, current personas and persona revisions.

```sql
WITH media AS (
  SELECT kind, id, json, CASE kind WHEN 'bot' THEN '$.settings.media' ELSE '$.media' END AS p
  FROM records WHERE kind IN ('bot', 'config', 'config-version')
), cleaned AS (
  SELECT kind, id, json_remove(json, p||'.image.baseUrl', p||'.image.model',
    p||'.image.keyEnv', p||'.image.workflowEnv', p||'.voice.edgeTts',
    p||'.video.protocol', p||'.singing.separation') AS body
  FROM media
)
UPDATE records AS r SET json = c.body FROM cleaned AS c
WHERE r.kind = c.kind AND r.id = c.id AND json(r.json) <> c.body;
```

Remove the same fields under `media` in each existing persona's `config.json`, preserving other edits. After restart, review persona drafts in the panel and apply as needed. Speaker, pitch and retrieval rate keep their stored values, including zero. Clear any of these fields in the bot's media settings to inherit it from the selected RVC Profile.

## Development/test-only variables

See [testing](testing.md) for interpreter, temporary-directory and native-test variables; do not copy them into production configuration.

## Contents excluded from environment/release files

Do not put QQ/WeChat tokens, account/user/group IDs, Harness credentials, API keys, cookies, signed URLs, databases, full logs, weights or absolute local paths into `.env`, personas, Issues, PRs or npm archives. `.env.example` contains names, empty values and safe guidance only; it is not a credential template. See [security](SECURITY.md).

## Schedules, proactive conversations and progress

Trusted private users can manage tasks in natural language, such as “remind me in ten minutes,” “say good night daily at midnight Beijing time” or “enable daily proactive chats,” without enabling local tools. Schedules support one-off, interval and daily zoned times, survive restarts and defer while busy. Proactive conversations default off; enabled defaults are three per day, quiet hours 00:00–09:00, at least 180 minutes apart and a 30-minute cooldown after user activity.

Background tasks use the current session's history/persona and require a running host. Stopping the current task cancels reply generation; pausing/deleting the schedule stops future triggers. QQ proactive quotas and WeChat context validity are platform-controlled. Generation completion does not confirm delivery; consult delivery records.

The default **Chat model** source (`model`) makes an extra call to the turn's chat model for each progress notice and falls back to a local template on failure. Direct `/draw` and `/edit` commands always use local notices. Reminders stop on completion or cancellation. Groups, scheduled tasks and proactive conversations do not use these notices.
