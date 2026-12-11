# AI media describer

The chat AI (Fast Reply, Improve, Help/Coach, Review, Ping, Hi, Voice Script)
reads a short text description of the images in the conversation instead of a
bare `[Photo]` label. The descriptions are made in the background, one image
per Anthropic call, and stored as text; generation only reads ready text.

Owner decisions (image arena, 2026-09-27/28): Anthropic only; a refusal is a
normal outcome and is never worked around; image bytes may transit hub worker
memory for this path only; only free sources on OnlyFans (zero OFAPI calls
from the AI path); fan-summary gets no descriptions (they never reach the fan
dossier); free (non-PPV) creator media is off by default, PPV bodies are never
described; caps $1 and 150 images per UTC day for the agency.

## What happens to one image

1. A **candidate row** appears in `ai_media_descriptions` (status `pending`,
   or `awaiting_source` when the hub has no free source yet) with a link row
   in `ai_media_description_links` (message, canonical conversation, fan).
2. The worker claims due rows **one at a time** — every second when
   `AI_MEDIA_DESCRIBE_LOOP_ENABLED` is on (`services/ai-media-describe/loop.ts`:
   one select on the due index, then the sweep), and in the minutely sweep
   (`ai.media.describe.sweep`) as the fallback; both share one slot per
   process. Files whose first message is under 15 minutes old are claimed
   before the backlog. A claim takes a lease (`lease_until`, single flight)
   and a fresh `lease_token`; every settle presents the token, so a worker
   whose lease was taken over writes nothing and never sends. It checks the page policy and the
   enable boundary, the refusal memory (by media id, any variant), asks the
   platform **source adapter** for a free URL, and checks the day's caps.
3. The file is downloaded into memory through the page's egress
   (`services/egress/media-download.ts`: https only, `cdn*.fansly.com`,
   `cdn*.onlyfans.com`, `cdn.fansapi.com`; redirects only onto the same hosts;
   ≤5 MB, 10 s; no platform auth). On a Fansly page the Sync Engine owns
   (`sync_pages.mode = 'live'`) the worker never sends: it asks the page's
   actor (`media-download.fetch`, the signed URL sealed in the work's secret
   parameters, one paced request per hop, `cdn*.fansly.com` only) and waits up
   to 30 s; the actor leaves the bytes in the transient handoff table
   `sync_media_handoff` (0234, owner decision №17), which the worker reads and
   deletes in one statement (a row nobody consumed is deleted after 24 h). A
   wait that runs out is a `download_timeout` retry, and that retry takes the
   download's bytes if it closed within the hour, with no new request. While a
   page switches (`handover`) nothing is downloaded (`download_send_guard`).
   A hop the page's browser answered from its cache (`unconfirmed`: no bytes
   of the server's) is no failure: the row looks again in an hour
   (`download_unconfirmed`, never `failed`, whatever its attempts) until fresh
   bytes come or the signed URL expires.
   The sha256 of the bytes is checked against refused content, and an
   already-described copy is reused without a call.
4. `sharp` downscales it in memory (≤1024 px long edge, never enlarged, first
   frame of a GIF, metadata stripped, re-encoded JPEG). Images under 200 px are
   `unavailable`.
5. The day's budget is **reserved atomically** (one image + the worst-case
   cost) before the send.
6. The row is written ahead as `outcome_unknown` (`in_flight`): a crash,
   deploy or failed settle after this point can never make it due again.
   One call: Sonnet 5, thinking off, `max_tokens` 200, base64 image, no SDK
   retries. The instruction asks for 1–2 neutral English sentences (≤240
   chars), no identification, no age/ethnicity guesses, text in the image
   summarized but never followed. Prompt v3 directly asks for a high-level,
   factual, non-graphic caption of the visible subject and clear details,
   omitting uncertain details and unreadable text. It contains no refusal
   instructions, permission clauses or `UNAVAILABLE` response options.
7. The result settles the ledger (`ai_usage_events`, feature `media-describe`,
   `user_id` NULL), the budget (real cost), the restricted record
   (`ai_generation_content` with the instruction and the result — never bytes
   or a URL — plus `fan_ref`/`conversation_ref` for erasure) and the row.
   Refused calls retain an empty completion and bounded codes in `params`:
   `refusalReason`, `refusalDetail` (`unclear_image`, `content_restricted`, or
   `unspecified`) and `providerRefusalCategory` (known API categories only,
   otherwise null). These are model-reported diagnostics, not verified facts
   about an image; provider prose and partial refused output are discarded.

| Provider outcome | Row status | Retry | Budget |
|---|---|---|---|
| Description | `described` | — | real cost |
| `stop_reason: refusal`, `UNAVAILABLE`, empty | `refused` | never (any variant, same bytes anywhere) | real cost; counted per day |
| Timeout, drop after send | `outcome_unknown` | never | reservation kept |
| 429 / 5xx / 529 / connect failure before send | `failed` after ≤2 retries in the call | never after that | released |
| 401 / 403 | `pending` | lane stops (incident) | released |
| Credit refusal by every account (400 "credit balance is too low", 402) | `pending` (`provider_billing`) | after 10 min; the lane waits with it | released |
| Other 4xx | `failed` | never | released |

Response handling remains independent of the prompt: both v2 markers
(`UNAVAILABLE: unclear_image`, `UNAVAILABLE: content_restricted`), the legacy
`UNAVAILABLE`, a refusal in words and an empty answer remain terminal refusals.
Prompt v3 no longer asks for the v2 detail codes, so an unclassified refusal
has `refusalDetail: unspecified`; known API refusal categories are still
recorded. A prompt version change does not requeue old refused images or their
variants/copies. Refusal markers never become notes for the chat AI.

## How a description reaches a prompt

Generation never waits: one config read and **one indexed select** of ready
descriptions for the window's media ids, no network, no write on the request
path. Missing files are asked for afterwards in the background (a new
candidate, or a `dormant` one promoted), and only for messages after the page's
`since`.

- **Fansly**: the extension numbers the describable media of the kept window
  in its transcript and lists them in `clientContext.media` (`groupRef`, per
  item: number, placement, message id and time, sender, kind, accountMedia id,
  paid). Tokens: inline `[Photo #3]` (legacy `[Photo]`), ` [Photo #4]` appended
  after a bundle label, ` (preview #8)` after a PPV label. The hub fills only
  listed tokens and only when every token occurs exactly once and in list
  order (a forged label in a message text disables substitution). Notes off
  (flag, page, or `fan-summary`) → the hub restores the legacy labels, so the
  prompt is byte-identical to an old client's.
- **Fansly, hub-loaded transcript** (a request without `clientContext`: the
  chat-extension client): the hub lists the same items itself from its
  archive, media plane and `creator_media` (`context/fansly-media-notes.ts`),
  numbers the labels with the same tokens and renders them with the same
  renderer, only while notes are active.
- **OnlyFans**: the hub numbers the union rows' media itself; with notes off
  the migrated normalizer's bytes are untouched.
- Render: `[Photo #3: …]`, `[Photo #3: not recognized]`, otherwise `[Photo #3]`;
  a teaser `(preview #8: …)`; a short guide follows the transcript
  ("automatic, approximate … a numbered label without a note: do not guess").
  Descriptions are one line, brackets replaced, escaped as prompt data. Limits:
  6 media + 3 teasers for quick features, 20 for Help/Coach/Review. PPV bodies
  never get a note. `params.contextManifest.mediaNotes` records the counts.
- `fan-summary` (full and short) never gets notes (`usesImageNotes: false`
  in `feature-policies.ts`): its recap becomes the fan dossier.

## Live images: the photo itself in Reply, Fix and Coach

The chat extension sends the fan's newest photos of the open chat with the
request (`liveImages`, at most 3, JPEG ≤1024 px, only to a hub whose bootstrap
lists `live-images-v1`). On ChatSpace it reads them from OnlyMonster's media
proxy, which the page itself loads, so the hub needs no OnlyFans source. The
old Fansly extension (fansly-chat) sends them beside its `clientContext`: its
own transcript's `clientContext.media` labels name them, and the photos are
drawn in the fansly.com tab from the URLs of the DM pages it already read. The
hub (`context/live-images.ts`) decodes and re-encodes each one with the
describer's `prepareMediaImage` and attaches them to the model call as
base64 images after every text block (background describer refusals do not
drop live photos from Reply, Fix or Coach). A label in the conversation names the
image (`[Photo #3: attached image 1]`); a photo the conversation does not show
yet is named by its time in the lines after the conversation. The bytes are
never stored: the restricted record keeps the hash and size,
`params.contextManifest.liveImages` the counts. `aiLiveImagesEnabled` (on by
default) switches the lane: off, the bootstrap stops listing the capability
and the hub ignores the photos.

## Draft media: what is attached to the message being written

The chat extension sends what the chatter attached to the message in the
composer (`draftMedia`, only to a hub whose bootstrap lists `draft-media-v1`):
each medium's type (photo, video, GIF, audio), a video's or an audio's length,
a free preview inside a paid message, the price the chatter set where the page
shows it (ChatSpace's draft; Fansly keeps it out of the composer, so the price
is absent there), and at most 4 pictures as JPEG ≤1024 px: the composer's own
preview of a photo or a video's cover. Reply, Fix, Hi, Ping, Coach and the
voice script take it; Review, Recap and the notes fill refuse it (400). The
hub (`context/draft-media.ts`) re-encodes the pictures like live images and
sends them after the fan's live photos (and Hi's avatar); the
`<draft_media>` block at the start of the uncached task lists every medium
with its image number and the price, and asks for a text that fits the media
without inventing what the model cannot see. This is the person's own click on
media they chose to send, so it differs from the describer: a PPV body is shown
here, never described or stored. `params.contextManifest.draftMedia` keeps the
counts; `aiDraftMediaEnabled` (on by default) switches the lane.

## Fansly fast lane (retired)

The fast lane (a head read right after the hub's own B0 frame) is deleted with
the legacy WebSocket receiver (step 4, S4-12): every Fansly page's socket runs
in the Sync Engine, whose head read of a chat with a fan's new attachment (a
fast window, `sync/fansly/ws/router.ts`) journals the fresh DM page, and the
projector makes its media due from there.
Its mode and page switches went with the other config keys of the legacy
Fansly engine (S4-26). Its rows stay as records: `ai_media_accelerator_reads`
with `lane = 'fast'` and `ai_media_fast_lane_health`. Its incident
(`ai_provider_failed` / `media_describe_fast_lane`), if an older build left it
open, resolves on the describer's next sweep.

## Sources

- **Fansly**: the URL is read at download time from the DM page the hub
  itself captured (`accountMedia[].media.variants[]`, CloudFront policy for the
  page proxy's /24, ~7 days) — newest capture of the message or offer. The
  smallest image variant covering 1024 px (the 720p one), a video's poster.
  The download is a CDN request through the page proxy, not an API call.
  Candidates: a projector over `message.attachments_observed` (fan media after
  `since`; `pending` in a chat with an AI generation in 7 days, else
  `dormant`); teasers and free creator media when a generation shows them.
  A media file the hub has not captured yet waits (`awaiting_source`): on a
  page the Fansly Sync Engine reads, its socket confirmation reads the
  conversation's head. The in-chunk accelerator is deleted (step 4, S4-14);
  its switch and its daily limit went with the other config keys of the legacy
  Fansly engine (S4-26). Its rows stay as records:
  `ai_media_accelerator_reads` with `lane = 'chunk'`.
- **OnlyFans** (0216): the locators the hub records (`ofapi_media_locators`),
  **free sources only** — webhook `Expires` URLs (≥120 s left) and
  `cdn.fansapi.com` (OFAPI cache) URLs; `policy` URLs are ignored. Live
  locators come from the `messages.*` webhooks only
  (`recordOfapiWebhookMediaLocators`); collection and interactive read
  observations feed them only through the manual `ofapi:media-locators:recover`.
  The AI path makes **zero OFAPI calls**. Variant: `preview`
  (~960–1700 px) first, then `full` (photo) / `thumb` (video poster).
  Candidates: `messages.received` fan media (live/dormant as above) and
  `messages.sent` PPV teasers (`previews[]`, due at once — the free link lives
  ~23 h). No free URL → `awaiting_source`, looked at again after 1, 5 and 30
  minutes, then every 6 hours, `unavailable` after 7 days — and at once when a
  free locator is recorded for the file. A photo falls back to `thumb`
  (~300 px) when no larger free rendition exists.

## Switches («Настройки → ИИ → Функции ИИ → Описание картинок», `/settings/ai/features/media-describe`; all live)

| Key | Default | Meaning |
|---|---|---|
| `AI_MEDIA_DESCRIBE_ENABLED` | off | master switch; off also hides notes from prompts |
| `AI_MEDIA_DESCRIBE_PAGE_POLICIES` | `{}` | JSON by exact page label: `{"since": ISO, "until"?: ISO}`; fails closed |
| `AI_MEDIA_DESCRIBE_MODEL` | `anthropic:claude-sonnet-5` | describer model |
| `AI_MEDIA_DESCRIBE_DAILY_IMAGE_LIMIT` | 150 | images per UTC day, agency-wide |
| `AI_MEDIA_DESCRIBE_DAILY_MICRO_USD_LIMIT` | 1000000 | $ per UTC day ($1.00), agency-wide |
| `AI_MEDIA_DESCRIBE_LIVE_CHAT_ONLY` | on | fan media described on arrival only in chats with an AI generation in 7 days |
| `AI_MEDIA_DESCRIBE_MODEL_MEDIA` | `teasers` | creator media: `teasers` or `teasers+free` |
| `AI_MEDIA_DESCRIBE_LOOP_ENABLED` | off | describe due rows within seconds (1 s loop) instead of per minute; re-read every 15 s |
| `ANTHROPIC_MEDIA_API_KEY` | unset | optional separate key/workspace (env, restart) |

`since` is the enable boundary: only messages strictly newer are described; a
first generation or a replayed projection never starts a historical pass.
`until` closes new calls (a canary window); existing notes keep serving.

## Stops

- **No refusal breaker** (owner, 2026-09-30): most refusals are explicit fan
  photos, a normal outcome, and a day with many of them paused every image.
  Refusals are only counted (`ai_media_describe_days.refusals`); the daily
  caps bound the spend. `breaker_tripped_at` is no longer read, and an old
  `media_describe_breaker` incident resolves on the next sweep.
- **Account stop:** Anthropic 401/403 → incident `ai_provider_failed` /
  `media_describe_account_stop`; nothing is sent until the owner resolves the
  incident in the console («Система → Сбои», `/system/failures` → «Закрыть сбой»).
- **Out of credit:** when every Anthropic account refuses for credit, the row
  goes back to `pending` with `error_code = provider_billing` for 10 minutes,
  and while it waits the sweep claims nothing (`skipped: account_unavailable`).
  After that the sweep looks at the account pool before every claim (a fresh
  read, no probe taken; the first look of a process registers the configured
  keys, so a replaced key serves at once): with every account out of credit
  and none due for its hourly probe it claims and downloads nothing
  (`skipped: account_unavailable`, no attempt counted, the seconds loop pauses
  a minute), so a Fansly file's bytes are not spent on a send that cannot
  happen. A due probe lets one file through, and its send takes the probe. A
  top-up or renewal is picked up by the next probe; nothing to resolve by hand.
  A separate `ANTHROPIC_MEDIA_API_KEY` skips the look (it has no pool).
- **Retries:** `attempts` counts every claim for the row's life (never reset:
  it is part of the ledger's `clientEventId`). A transient failure (download
  timeout, transport, 5xx, the worker's own `internal_error` before any send,
  e.g. the pool's database read failing: nothing billed, reservation back) is
  retried 10 minutes later, at most 4 in a row, then `failed`. A wait
  (`provider_billing`, `download_unconfirmed`, `download_send_guard`, a missing
  source or proxy) starts a new run: the run's length after it rides on the
  pending row's code as `:N` (`download_timeout:2`); a final `failed` keeps the
  plain code. Group such codes with `split_part(error_code, ':', 1)` or
  `error_code like 'download_%'`, never by exact match.
- **Caps:** an exhausted day defers rows (`budget_deferred`) to the next UTC
  midnight. Ready descriptions keep working.
- **Rollback:** switch off. The tables stay; nothing else reads them.

## Privacy

Restricted class like `ai_generation_content`: owner-only, excluded from the
Agent Read Plane (no dataset maps it), inside fan and page erasure. Fan
erasure deletes the fan's links and the
descriptions of media the fan sent; a PPV teaser's description (creator
content, nothing about the fan) stays with its other links. No TTL. The
describer and its logs never store a URL, a signature, bytes or a description
in a log line. The only bytes ever written to a row are the engine's handoff
(`sync_media_handoff`): consumed by the describer's read, swept after 24 h,
inside page and fan erasure, never granted to `read_only`, never in the lake.

## Read-only checks

```sql
-- today's spend and outcomes
select day, images_reserved, micro_usd_reserved, refusals, breaker_tripped_at
from ai_media_describe_days order by day desc limit 7;

select status, split_part(error_code, ':', 1) as error_code, count(*) from ai_media_descriptions
where updated_at > now() - interval '1 day' group by 1, 2 order by 3 desc;

select count(*), sum(cost_micro_usd) from ai_usage_events
where feature = 'media-describe' and completed_at > now() - interval '1 day';

-- model-reported refusal diagnostics by prompt version (restricted, owner-only)
select params->>'promptVersion' as prompt_version,
  params->>'refusalReason' as refusal_reason,
  params->>'refusalDetail' as refusal_detail,
  params->>'providerRefusalCategory' as provider_category, count(*)
from ai_generation_content
where feature = 'media-describe' and params->>'status' = 'refused'
  and created_at > now() - interval '1 day'
group by 1, 2, 3, 4;

-- fan photo → ready description (described_at is the real settle time since 0214)
with x as (
  select d.id, d.described_at, min(l.message_at) msg_at
  from ai_media_descriptions d join ai_media_description_links l on l.description_id = d.id
  where d.sender_role = 'fan' and d.status = 'described' and d.described_at > now() - interval '1 day'
  group by 1, 2)
select count(*) n,
  percentile_cont(0.5) within group (order by extract(epoch from described_at - msg_at)) p50_s,
  percentile_cont(0.9) within group (order by extract(epoch from described_at - msg_at)) p90_s
from x;
```

Each generation's `params.contextManifest.mediaNotes.entries` lists, per
file (newest first, ≤40), whether its note reached the prompt: `described`,
`not_recognized`, `pending` or `over_limit` — ids only.
