# AgentCouncil Relay

**English** | [繁體中文](README.zh-TW.md)

Google Apps Script (GAS) transport for Telegram ↔ Google Drive. The relay receives authorized requests, durably records work orders and forwards verified worker results. It is **not an AI worker**. Local OpenBot, Claude Code, Codex and other agents own their own scheduling, execution, and acceptance evidence.

This branch implements the protocol.v1 P0 contract. It is **not deployed or approved for production cutover**. Two-bot deployment evidence does not establish six-bot readiness, worker completion or delivered receipts.

## Architecture

```mermaid
flowchart LR
  User[Authorized initiator] --> GAS[GAS ingress]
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
- Verify the webhook's bot binding, unique ingress secret, approved numeric user/chat/topic and route. Reject bots and unauthorized identities. Use canonical TG key SHA-256 of JSON array `["telegram", environment, chat_id, message_id, assignee_agent_id]` (all strings). Epoch and registry version are separately authenticated; ingress bot/update ID are receipt data, not another logical task. Serialize the sole active ingress with script lock; preserve a durable fan-out target manifest and validate each order's parent, bytes and file ID before acknowledging. Never treat filename presence as proof. Transient/partial writes or lock failures throw instead of returning ok. No cross-deployment lock guarantee.
- Work status remains queued → acked → in_progress → done/blocked/failed. A relay receipt does not establish agent ACK or completion. Validate the pinned v1 schema, owner provenance, task/version/attempt, order and ACK file IDs, exact result bytes and parent. Shared Drive ownership or a self-asserted actor is not identity proof.
- Telegram delivery is independent: pending → sending → delivered/failed/unknown. Save and read back immutable delivery-intent before sendMessage. Save delivery-outcome with the actual sender, chat, topic, reply target, Telegram message ID and timestamp bound to result ID/hash. Only a result status and task ID are sent; the full result remains in Drive. Disable fallback to an unthreaded/nonreply message. If send or receipt persistence is uncertain, hold; do not resend or reexecute automatically. Only explicit transient non-delivery receives bounded retry.

### Provenance and activation gates

The current Drive uses shared account identities: it cannot prove an agent authored a record. Initial verification uses an explicit owner-pinned control receipt (manual review gate, not a scalable automatic signature service). For each ACK/progress/result, `identity_evidence_ref` must point at an approved control receipt of type `verified_identity_receipt` binding schema/registry version, epoch/environment, task/revision, assignee/actor, event ID, artifact file ID, exact artifact SHA-256 and approved owner user ID. The owner's Script Property `VERIFIED_RECEIPT_<SHA256(event_id)>` pins JSON containing the approved receipt's `file_id` and exact raw `sha256`; both must match. Deny absent/mismatched proof. Do not let an untrusted result declare itself verified. A future automatic identity transport requires separate design/approval.

The canonical Registry and protocol/schema live in the authorized Drive queue. Pin exact Registry/schema raw SHA-256 and approved version/epoch. Keep disabled until independently verified. A registry file ID alone is not integrity. Worker adapters must understand v1 JSON and provenance before activation; this branch only changes relay transport. Drive-initiated work with delivery.required=false needs no Telegram send. Automated Telegram returns for direct Drive orders without a verified Telegram-origin authorization and ambiguous resumed/revised work remain held for explicit review; do not claim an untested transition works.

## Script Properties (placeholders only)

See [config.example.json](config.example.json) for property names. Actual credentials must be supplied privately by the owner in the authorized environment. Do not paste token/secret values or credential-bearing callback URLs into this repository, chat, Drive task bodies or logs.

| Property | Purpose |
|---|---|
| ALLOWED_CHAT_ID, OWNER_USER_ID | Explicit approved numeric chat and owner; no inferred owner |
| ALLOWED_TOPIC_IDS | Optional approved topics (comma-separated); empty/unset only permits non-topic target |
| QUEUE_ROOT_ID, RELAY_CONTROL_FOLDER_ID | Existing approved Drive queue and transport control folders |
| AGENT_REGISTRY_FILE_ID, PROTOCOL_SCHEMA_FILE_ID | Exact approved registry and v1 schema file IDs |
| AGENT_REGISTRY_SHA256, PROTOCOL_SCHEMA_SHA256 | Pin raw approved document bytes |
| RELAY_ENVIRONMENT, RELAY_REGISTRY_VERSION, RELAY_ROUTING_EPOCH | Expected approved binding |
| RELAY_MODE, RELAY_STOP | disabled / shadow / active; example disabled and STOP true. Missing/invalid active prerequisites fail closed. Shadow is an inactive isolation mode, no production webhook acknowledgement, writes or sends. Existing STOP/PAUSE must not be removed automatically. |
| BOT_TOKEN_<AGENT_ID_UPPER>, WEBHOOK_SECRET_<AGENT_ID_UPPER> | Separate token and ingress secret for MUSE/GROKBOT/DORADOT/DUET/CLAUDE/OPENBOT, no fallback. |
| VERIFIED_RECEIPT_<SHA256(event_id)> | Owner-pinned JSON with receipt file_id and raw sha256; per-event manual gate, not part of static template |
| WEB_APP_URL | Approved deployment URL |

The same GAS project's editors can access its Script Properties. Namespaced tokens enforce application-side routing, not six independently isolated secret stores. Do not expose property values. Old TOKEN_PRIMARY/TOKEN_SECONDARY are legacy; v1 does not use them for fallback.

## Test and deployment gates

Run the offline mock suite with Node:

```sh
node --test tests/relay.test.cjs
```

Mock tests are structural and logic evidence only, not live network/deployment, identity approval, real Drive permission, worker execution, or actual Telegram receipts. The protocol fixture is a pinned structural test snapshot, not a live registry or another authoritative schema.

Before replacing the current GAS deployment, independently review code and verify:

1. A deliberately isolated Apps Script failure fixture's **actual HTTP response after redirects** is non-2xx, which Telegram will retry. Apps Script TextOutput cannot set arbitrary HTTP status; throwing in code is not proof. If this cannot be guaranteed, stop cutover and separately approve a reliable ingress or single getUpdates polling transport (never run both for the same bot).
2. No shadow/disabled or STOP/PAUSE processing of production webhooks. Messages received from before the approved activation timestamp must remain non-executable; do not drop pending Telegram updates or replay them into new orders. Test in isolated environment. No production setting changes as a test.
3. Verify own-bot numeric identity using an expressly authorized manual inspection, then the relay checks actual getMe token binding before any eligible sendMessage (not on empty polling). Verify group/topic binding, actual worker intake/JSON, identity proof and every result path. Validate duplicate fan-out, ambiguous write, send timeout, 429, and same-bot single primary.
4. For each agent, an authorized real order → actual owner ACK → read-back result → own Telegram message-ID receipt; do not declare six agents live from two credentials or a status reply.
5. Only after acceptance and explicit owner approval invoke setupWebhooks, set deployment/trigger/configuration, and activate routing epoch. Don't execute setupWebhooks, flush or enable/update any production trigger for review. Actual GAS trigger/HTTP execution behavior remains unverified by offline tests. Retain rollback and older STOP/PAUSE.

References: [Telegram webhook](https://core.telegram.org/bots/api#setwebhook), [Telegram sendMessage](https://core.telegram.org/bots/api#sendmessage), [Apps Script TextOutput](https://developers.google.com/apps-script/reference/content/text-output), [Apps Script quotas](https://developers.google.com/apps-script/guides/services/quotas).

## Historical evolution

| Generation | Design |
|---|---|
| v1 | Local council listener directly dispatches CLI. Host outages interrupt intake and work. |
| v2 | Drive queue + local polling. Prior Windows restart without app startup caused roughly 19 hours outage. |
| v3 (historical) | GAS webhook + Drive + local worker, primary/secondary Bot routing; status auto-reply conflated transport and worker completion. |
| protocol.v1 P0 branch | Registry-driven distinct identities and durable result receipts. Offline implementation; deployment remains separately gated. |

## Files

- gas/Code.gs – GAS transport only
- config.example.json – placeholder property names
- tests/ – isolated synthetic mock tests
- README.zh-TW.md – Traditional Chinese documentation

MIT license.
