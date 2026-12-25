# AgentCouncil Relay

**English** | [繁體中文](README.zh-TW.md)

Google Apps Script (GAS) single scheduled polling transport for Telegram ↔ Google Drive. The relay pulls authorized requests, durably records work orders and forwards verified worker results. It is **not an AI worker**. Local OpenBot, Claude Code, Codex and other agents own their own scheduling, execution, and acceptance evidence.

This branch implements the protocol.v1 P0 contract and revises ingress following Jay’s isolated HTTP experiment. It is **not deployed or approved for production cutover**. Two-bot deployment evidence does not establish six-bot readiness, worker completion or delivered receipts.

## Architecture

```mermaid
flowchart LR
  User[Authorized Telegram initiator] --> T[Telegram updates]
  T -->|One scheduled pollRelay| GAS[GAS polling transport]
  Registry[Approved Registry and schema] --> GAS
  GAS -->|Durable order| Inbox[Drive inbox / agent]
  Inbox --> Worker[Own worker and scheduler]
  Worker -->|Owner ACK and result| Results[Drive results]
  Results -->|Validated identity and receipt| Return[GAS egress]
  Return -->|Assignee's own bot| User
  GAS --> Control[Drive control / receipts]
```

Drive queue is the only task record. Any authorized agent can initiate compatible Drive orders, not just Muse; coordinator, initiator, worker and reviewer are separate responsibilities. The relay does not increase existing authorizations. Use free/low-cost verified routes or pure scripts for routine checks; reserve higher-end models for specifications, oversight and independent review. Quotas, availability and costs still need measurement.

## P0 protocol changes

- Registry IDs: muse, grokbot, doradot, duet, claude, openbot. Duet and Claude Code CLI are separate. Routing uses verified registry rows and exact existing inbox IDs, not hardcoded target aliases. Missing, disabled, unverified or conflicting identities fail closed; no primary/secondary fallback. Legacy .md files remain untouched; do not replay or reassign old orders. New /status or ping is a real worker order, not fabricated worker done. GAS health is transport health only.
- Ingress is **POLLING_ONLY**: no doPost/doGet ingress or setupWebhooks. One scheduled `pollRelay` runs `pollUpdates` then `pollResults`; no trigger is auto-installed. Each eligible bot uses its own token: verify actual getMe identity, require getWebhookInfo.url empty, then POST getUpdates (limit=10, timeout=0, allowed_updates=["message"]). Validate approved numeric sender/chat/topic, route and origin; reject bots, forwarded/automatic/via_bot messages and mismatched command mentions. Canonical TG key is SHA-256 of JSON array `["telegram", environment, chat_id, message_id, assignee_agent_id]` (all strings); epoch/version are separately pinned. One script lock serializes processing. Read back durable fan-out, exact order IDs, parents and raw bytes; then write and read back a minimal Drive pull receipt even for ignored/stale updates. Only then advance that bot's cursor. Failure at any update blocks subsequent updates on that bot; other bots remain independent. Reject malformed/out-of-order batches, 409, active webhook and unknown identity; defer 429 according to retry_after. No negative offset or discard. No cross-project lock guarantee.
- Work status remains queued → acked → in_progress → done/blocked/failed. A relay receipt does not establish agent ACK or completion. Validate the pinned v1 schema, owner provenance, task/version/attempt, order and ACK file IDs, exact result bytes and parent. Shared Drive ownership or a self-asserted actor is not identity proof.
- Telegram delivery is independent: pending → sending → delivered/failed/unknown. Save and read back immutable delivery-intent before sendMessage. Save delivery-outcome with the actual sender, chat, topic, reply target, Telegram message ID and timestamp bound to result ID/hash. Only a result status and task ID are sent; the full result remains in Drive. Disable fallback to an unthreaded/nonreply message. If send or receipt persistence is uncertain, hold; do not resend or reexecute automatically. Only explicit transient non-delivery receives bounded retry.

### Registry-driven groups, status probes and quota reports

Each core Registry row must have `agent_group`: `assistant_agent` or `paid_cli`. The label is not a pricing guarantee or approval for spending. `/tag_agents` selects enabled verified assistant_agent rows, `/tag_cli` selects paid_cli rows, and `/tag_all` selects all enabled core rows. Reserved expansion entries are not routed. Optional `@actual_receiving_bot_username` disambiguates Telegram privacy mode: any active receiving Bot may accept a command addressed to itself or a bare command, and canonical task IDs plus the original manifest prevent duplicate fan-out. The legacy `/tagall` alias keeps its old maintainer-only behavior.

No text (or an exact status/ping) creates a narrowly scoped read-only worker status probe, not a relay-generated done or paid task authorization; other text retains the existing owner-confirmation gate. Each assistant_agent order includes an acceptance criterion: report own verified remaining quota (value, unit, source, observed time) in the existing result summary/evidence or explicitly `查不到`; do not guess, substitute another agent's quota or purchase/expand access to obtain it. No schema version change and no quota details automatically forwarded to Telegram.

### Optional owner-specific Telegram / menu

`verifyAllBotIdentities()` is a manual editor-run read-only getMe check for all six, even with disabled/shadow and STOP set; logs only public observations. It does not change verification/routing in Registry.

`syncBotCommands()` is a separate, manual-only settings action after authorized isolated/active cutover. It verifies each enabled Bot with getMe and empty getWebhookInfo, reads exact-scope getMyCommands, merges the three group commands (preserves unrelated commands in that scope), skips unchanged, sets and reads back the exact list. All requests are scoped to the configured **group + owner user ID** (`chat_member`, default language), not global/all-chat settings. It never runs from the trigger. Telegram chooses the effective menu via scope/language precedence; adding an owner-specific list can shadow inherited commands, and separately localized menus can take precedence. Inspect/record the existing effective menu before optional sync and verify on the actual owner/group client after it. Do not alter global or other scope settings as a workaround. Selecting a menu item does not grant task authorization.

### Pull cursor and failure recovery

The internal `POLL_OFFSET_<AGENT_UPPER>` JSON binds environment, registry version, routing epoch, agent/bot ID, cursor generation, next_offset, committed pull receipt file ID/hash and commit timestamp. Never seed or reset it manually. Before using a positive offset, validate the previous receipt against its exact Drive file, parent and hash. Telegram confirms earlier updates only when a later getUpdates supplies that offset. A failed or uncertain receipt or cursor write never authorizes advancing past the failed update; recover from the last verified cursor and canonical task IDs. Per-bot `POLL_BACKOFF_<AGENT_UPPER>` holds a scope-bound retry deadline. After five days with no committed update, use offset 0 rather than a stale high cursor: Telegram may randomize IDs after a week without updates. The reset generation derives deterministically from the last verified receipt, so reused update IDs cannot alias old receipts and a pre-commit crash reuses the same new generation. Telegram retains updates for at most 24 hours, so the relay cannot recover upstream expiry. Unknown state or mismatched scope is held, not silently reset. A 409 or confirmed existing webhook latches `POLL_HOLD_<AGENT_UPPER>`; this bot stops pulling/sending until the owner verifies the sole-consumer condition and separately approves clearing the hold. No auto-clear. A scheduled round only attempts outbound for bots whose inbound checks succeeded on that round; transient uncertainty also holds sends for that round. Pre-activation messages are non-executable stale receipts, not new tasks.

### Provenance and activation gates

The current Drive uses shared account identities: it cannot prove an agent authored a record. Initial verification uses an explicit owner-pinned control receipt (manual review gate, not a scalable automatic signature service). For each ACK/progress/result, `identity_evidence_ref` must point at an approved control receipt of type `verified_identity_receipt` binding schema/registry version, epoch/environment, task/revision, assignee/actor, event ID, artifact file ID, exact artifact SHA-256 and approved owner user ID. The owner's Script Property `VERIFIED_RECEIPT_<SHA256(event_id)>` pins JSON containing the approved receipt's `file_id` and exact raw `sha256`; both must match. Deny absent/mismatched proof. Do not let an untrusted result declare itself verified. A future automatic identity transport requires separate design/approval.

The canonical Registry and protocol/schema live in the authorized Drive queue. Pin exact Registry/schema raw SHA-256 and approved version/epoch. Keep disabled until independently verified. A registry file ID alone is not integrity. Worker adapters must understand v1 JSON and provenance before activation; this branch only changes relay transport. Drive-initiated work with delivery.required=false needs no Telegram send. Automated Telegram returns for direct Drive orders without a verified Telegram-origin authorization and ambiguous resumed/revised work remain held for explicit review; do not claim an untested transition works.

## Script Properties (placeholders only)

See [config.example.json](config.example.json) for property names. Actual credentials must be supplied privately by the owner in the authorized environment. Do not paste actual token values into this repository, chat, Drive task bodies or logs.

| Property | Purpose |
|---|---|
| ALLOWED_CHAT_ID, OWNER_USER_ID | Explicit approved numeric chat and owner; no inferred owner |
| ALLOWED_TOPIC_IDS | Optional approved topics (comma-separated); empty/unset only permits non-topic target |
| QUEUE_ROOT_ID, RELAY_CONTROL_FOLDER_ID | Existing approved Drive queue and transport control folders |
| AGENT_REGISTRY_FILE_ID, PROTOCOL_SCHEMA_FILE_ID | Exact approved registry and v1 schema file IDs |
| AGENT_REGISTRY_SHA256, PROTOCOL_SCHEMA_SHA256 | Pin raw approved document bytes |
| RELAY_ENVIRONMENT, RELAY_REGISTRY_VERSION, RELAY_ROUTING_EPOCH | Expected approved binding |
| RELAY_MODE, RELAY_STOP | disabled / shadow / active; example disabled and STOP true. Missing/invalid active prerequisites fail closed. Shadow is an inactive isolation mode, no Telegram pulls, writes or sends. Existing STOP/PAUSE must not be removed automatically. |
| BOT_TOKEN_<AGENT_ID_UPPER> | Separate own token for MUSE/GROKBOT/DORADOT/DUET/CLAUDE/OPENBOT; no fallback. |
| VERIFIED_RECEIPT_<SHA256(event_id)> | Owner-pinned JSON with receipt file_id and raw sha256; per-event manual gate, not part of static template |
| POLL_OFFSET_<AGENT_UPPER>, POLL_BACKOFF_<AGENT_UPPER>, POLL_HOLD_<AGENT_UPPER> | Internal receipt-bound cursor, retry deadline and conflict hold; not static config. |

The same GAS project's editors can access its Script Properties. Namespaced tokens enforce application-side routing, not six independently isolated secret stores. Do not expose property values. Old TOKEN_PRIMARY/TOKEN_SECONDARY are legacy; v1 does not use them for fallback. WEB_APP_URL and WEBHOOK_SECRET_* are historical webhook settings intentionally absent from the new example; do not change or remove them in the current deployment during branch development.

## Test and deployment gates

Run the offline mock suite with Node:

```sh
node --test tests/relay.test.cjs
```

Mock tests are structural and logic evidence only, not live network/deployment, identity approval, real Drive permission, worker execution, or actual Telegram receipts. The protocol fixture is a pinned structural test snapshot, not a live registry or another authoritative schema.

### Why ingress changed (Jay's isolated experiment, 2026-12-25 16:58 Taipei)

- Wrong secret, normal response: no-follow HTTP 302; follow 302 → 200 unauthorized.
- Lab-only fake, uncaught fault: no-follow and follow HTTP 200 with GAS error HTML RELAY_NOT_ACTIVE.
- Both acceptance gates failed. Throwing does not guarantee non-2xx to trigger Telegram retries, and Telegram does not support webhook redirects. Jay approved single GAS getUpdates for this branch only; no production change.

### Cutover acceptance (separate owner approval required)

1. Verify each bot in isolation: actual getMe ID/username, empty getWebhookInfo URL, correct group/topic and pinned Registry. Exercise duplicate fan-out, ignored/stale input receipts, cursor reset, crash/partial persistence, 409, 429 and ambiguous delivery. Offline mocks cannot establish live behavior.
2. Confirm old listener and old trigger stopped, and exactly one consumer per bot/project. No automatic deleteWebhook. If an old webhook exists, an independently approved migration may use deleteWebhook with drop_pending_updates=false only; never discard pending updates or run both consumers. Do not change production configuration for branch testing.
3. Verify actual v1 worker JSON and identity proof for all six: authorized real order → own ACK → actual result readback → own Telegram message-ID receipt. Unknown/unsupported results are held. Do not treat GAS status or two credentials as six-agent completion.
4. Verify STOP/PAUSE, cutover and rollback. After separate Jay approval manually install exactly one `pollRelay` time-driven trigger and enable the approved routing epoch. Ten minutes is a proposed initial free-tier trial (not an SLA). Do not install a trigger, delete a webhook, enable a registry or deploy while reviewing this branch.

### Shortest isolated real-data test

1. New authorized GAS project and private **test** Drive hierarchy `AgentCouncil/queue/inbox/{six core IDs}`, `results/`, `AgentCouncil/control/`. Copy Registry/schema into the test queue; assign actual test inbox IDs and separate environment/approved chat/owner/topic. Fill config.example property names privately with exact file IDs/raw SHA-256. Begin disabled/shadow, STOP=true. Do not seed offsets or identity pins; do not use a live Bot consumer concurrently.
2. Run `verifyAllBotIdentities` in the editor; six actual getMe matches are required, no Token in output/chat. In isolated Drive independently demonstrate each worker can read v1 and write its own ACK before setting worker_wake_verified. If that is not proven, stop at this gate.
3. After separate approval of the isolated activation, verify each tested webhook URL empty and old consumers stopped. If using existing Bots with a live webhook, pause: separate approved cutover with pending updates preserved is required. Only then pin the reviewed active test Registry (verification evidence, selected routes, worker gate, activated_at UTC, matching epoch/SHA), set mode=active and authorized STOP clearance in the **test** project. Do not activate the production Registry. Optional manual syncBotCommands is separate; check the actual menu.
4. Send a single `/tag_all@<verified receiving bot username>` without further text in the authorized test group/topic, run `pollRelay` manually, expect one queued readonly status order per enabled core (6 if all enabled), no fake done. Then actual workers write own ACK/result (assistants report quota or 查不到); use owner-approved exact artifact receipt file ID/hash pins for each event, and run pollRelay again to verify actual own-bot deliveries/message IDs. To check grouping individually, add /tag_agents (4) and /tag_cli (2) probes with distinct message IDs. Stop if a worker or provenance gate fails; do not relabel or rerun old work.
5. Only after actual evidence and separately authorized cutover use one pollRelay trigger; measure idle/active elapsed runtime and property storage with historical result volumes before fixing cadence. Do not remove old evidence. Stop test transport, retain records.

### Free-first budget

At six enabled bots and a ten-minute cadence: 144 runs/day × 6 × 3 inbound UrlFetch calls (getMe/getWebhookInfo/getUpdates) ≈ 2,592 calls/day before send, retries or manual checks. Measure actual quotas and daily trigger runtime (consumer/free quota reference: 90 min/day, averaging ~37.5 s/run across 144 runs). Script Properties is a shared 500 KB store; order commits, identity pins, delivery records and cursors consume capacity. Monitor, stop safely before exhaustion and separately approve retention/scale work; do not delete evidence or bypass limits.

References: [Telegram getUpdates](https://core.telegram.org/bots/api#getupdates), [Update](https://core.telegram.org/bots/api#update), [getWebhookInfo](https://core.telegram.org/bots/api#getwebhookinfo), [deleteWebhook](https://core.telegram.org/bots/api#deletewebhook), [sendMessage](https://core.telegram.org/bots/api#sendmessage), [Telegram webhook FAQ](https://core.telegram.org/bots/faq), [Apps Script quotas](https://developers.google.com/apps-script/guides/services/quotas), [installable triggers](https://developers.google.com/apps-script/guides/triggers/installable).

## Historical evolution

| Generation | Design |
|---|---|
| v1 | Local council listener directly dispatches CLI. Host outages interrupt intake and work. |
| v2 | Drive queue + local polling. Prior Windows restart without app startup caused roughly 19 hours outage. |
| v3 (historical) | GAS webhook + Drive + local worker, primary/secondary Bot routing; status auto-reply conflated transport and worker completion. |
| protocol.v1 P0 branch | Single GAS getUpdates, Registry-driven distinct identities and durable pull/delivery receipts. Offline implementation; cutover remains separately gated. |

## Files

- gas/Code.gs – GAS transport only
- config.example.json – placeholder property names
- tests/ – isolated synthetic mock tests
- README.zh-TW.md – Traditional Chinese documentation

MIT license.
