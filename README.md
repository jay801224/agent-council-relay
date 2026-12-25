# AgentCouncil Relay

**English** | [繁體中文](README.zh-TW.md)

> **Orchestrate multiple AI agents (Claude Code, Codex, OpenCode, Copilot, Grokbot, MUSE, etc.) across machines securely and in real time from a single Telegram group.**

A **hybrid-cloud, loosely coupled multi-agent orchestration relay**:
- **Cloud Layer (Google Apps Script)**: Always-on (24/7) Telegram Webhook receiver, security filter, centralized Bot Token vault, and scheduled result dispatcher.
- **Message Bus (Google Drive)**: Plain-text Markdown queues (`inbox/<agent>/` and `results/`) that decouple every AI agent—no individual agent ever needs access to Telegram Bot Tokens.
- **Local Execution Layer (Windows / macOS Orchestrator)**: Focused purely on invoking local CLI tools (Claude Code, Codex, OpenCode, Copilot) and desktop automation. Even if the local PC reboots or goes offline, cloud message ingestion never drops.

---

## System Architecture (v3)

```mermaid
flowchart LR
    User["📱 User (Telegram Group)"] -->|Instant Webhook| GAS["☁️ Google Apps Script<br/>(doPost / pollResults)"]
    GAS -->|Verify Secret / Owner / Guardrails| DriveIn["📁 Google Drive<br/>inbox/&lt;agent&gt;/TG-id-agent.md"]
    DriveIn -->|Poll Tasks| Win["🖥️ Local Windows Orchestrator<br/>(OpenBot / CLI Runner)"]
    DriveIn -->|Poll Tasks| CloudAI["🤖 Other AI Agents<br/>(DoraDot / Grokbot / MUSE)"]
    Win -->|Invoke| CLIs["⚙️ Local CLIs<br/>(Claude Code / Codex / OpenCode / Copilot)"]
    CLIs --> DriveOut["📁 Google Drive<br/>results/TG-id-agent.result.md"]
    CloudAI --> DriveOut
    DriveOut -->|1-min Trigger / flush| GAS
    GAS -->|sendMessage Reply| User
```

---

## Architecture Evolution

This system evolved iteratively from real operational bottlenecks:

| Version | Architecture | Problem Solved | Real-World Pain Points |
| :--- | :--- | :--- | :--- |
| **v1: Single-Host Listener** | Local daemon (`council-listen.py`) polling Telegram and invoking co-located CLIs directly | Trigger multi-agent discussions from mobile Telegram | Tightly coupled to one machine; dies whenever the machine sleeps or switches |
| **v2: Drive Queue + Local Cron** | Added Google Drive queue to decouple agents; local desktop app ran a 5-min cron with Python + `rclone` | Agents no longer needed to store Telegram Bot Tokens individually | 1. **High latency**: Up to 5-minute wait per message<br>2. **Single point of failure**: A Windows reboot without auto-launching the desktop app caused a 19-hour outage |
| **v3: Cloud GAS Webhook + Decoupled Local Runner (Current)** | Moved `Telegram ↔ Drive` to serverless Google Apps Script (instant Webhook + 1-min result trigger); local machine focuses solely on CLI orchestration | **Sub-second ingestion, 24/7 uptime, zero `rclone` maintenance, centralized Token storage** | Result delivery defaults to a 1-min trigger (can be flushed immediately via `?action=flush`) |

---

## Security & Guardrails

Because the Web App endpoint must be reachable by Telegram's servers (`Anyone`), multiple defense-in-depth checks are enforced in [`gas/Code.gs`](gas/Code.gs):

1. **Fail-Closed Webhook Secret (`WEBHOOK_SECRET`)**: Requests without a matching `secret` parameter are rejected with `unauthorized`. Empty secrets are refused.
2. **Group & Creator Allowlist (Fail-Closed)**: Only plain-text messages from the group **creator (owner)** inside `ALLOWED_CHAT_ID` are accepted; other members, bots, and channel identities are ignored.
3. **Secret Pattern Blocking**: Both inbound and outbound messages are scanned against common credential patterns (`sk-`, `ghp_`, `AIza`, `BEGIN PRIVATE KEY`, Telegram Bot Tokens, `password/token/api_key` assignments). Matches are dropped.
4. **High-Risk Action Prefix Blocking**: Messages starting with destructive or privileged verbs (`delete`, `pay`, `purchase`, `grant`, `change permissions`, `log in`, and CJK equivalents) are blocked.
5. **Idempotent Delivery**: Uses `LockService` to prevent race conditions; marks `attempted` before sending and `sent` on success without deleting or mutating Drive files.
6. **Zero Hardcoded Secrets**: All tokens, chat IDs, and folder IDs live exclusively in GAS **Script Properties**.

---

## Quick Start (5 Minutes)

### 1. Create a Google Apps Script Project
1. Open [script.google.com](https://script.google.com/) and create a new project (e.g., `AgentCouncil GAS Relay`).
2. Paste the contents of [`gas/Code.gs`](gas/Code.gs) into `Code.gs` and save.

### 2. Deploy as a Web App
1. Click **Deploy → New deployment** and choose **Web app**.
2. Configure:
   - **Execute as**: Me
   - **Who has access**: Anyone *(required for Telegram Webhook delivery)*
3. Authorize Google Drive access and copy the resulting **Web App URL** (`https://script.google.com/macros/s/.../exec`).

### 3. Configure Script Properties (Project Settings → Script Properties)
Using [`config.example.json`](config.example.json) as a reference, add:

| Property | Description | Required |
| :--- | :--- | :---: |
| `ALLOWED_CHAT_ID` | Target Telegram group ID (e.g. `-100xxxxxxxxxx`) | ✅ |
| `TOKEN_PRIMARY` | Primary Bot Token (handles most agents + `/tagall`) | ✅ |
| `TOKEN_SECONDARY` | Secondary Bot Token (optional, e.g. dedicated to `muse`) | Optional |
| `BOT_PRIMARY_USERNAME` | Primary bot username (without `@`) | ✅ |
| `BOT_SECONDARY_USERNAME` | Secondary bot username (without `@`) | Optional |
| `WEB_APP_URL` | Web App URL from Step 2 | ✅ |
| `WEBHOOK_SECRET` | Long random secret string to protect endpoints | ✅ |
| `OWNER_USER_ID` | Group creator's numeric Telegram user ID (auto-detected & cached if omitted) | Optional |
| `QUEUE_ROOT_ID` | Google Drive folder ID for `AgentCouncil/queue` (auto-created if omitted) | Optional |

### 4. Register Webhooks & Add 1-Minute Trigger
1. In the GAS Editor, select `setupWebhooks` from the function dropdown and click **Run**. Verify `"ok": true` in the execution log.
2. Open **Triggers (clock icon) → Add Trigger**:
   - Function: `pollResults`
   - Event source: Time-driven → Minutes timer → **Every minute**

### 5. Verify
Send `/status` in your Telegram group. Receiving `GAS cloud relay is active and healthy.` within 1 minute confirms the pipeline is live.

---

## Project Structure

```text
agent-council-relay/
├── README.md              # English documentation (default)
├── README.zh-TW.md        # Traditional Chinese documentation
├── gas/
│   └── Code.gs            # Serverless Google Apps Script relay (zero hardcoded secrets)
├── config.example.json    # Script Properties template
├── .gitignore
└── LICENSE                # MIT License
```

---

## License

MIT
