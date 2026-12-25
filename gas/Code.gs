/**
 * AgentCouncil Telegram <-> Google Drive Cloud Relay (Google Apps Script)
 *
 * - Inbound  (Telegram -> Drive): Telegram Webhook writes tasks to AgentCouncil/queue/inbox/<target>/
 * - Outbound (Drive -> Telegram): 1-minute time-driven trigger (or ?action=flush) sends results/ back to group
 *
 * All sensitive settings are stored in Script Properties (Project Settings -> Script Properties).
 * See `config.example.json` for the complete list of properties.
 */

const DEFAULTS = {
  QUEUE_PATH: ['AgentCouncil', 'queue'],
  ALL_TARGETS: ['muse', 'doradot', 'openbot', 'claude', 'grokbot'],
  MAX_RESULTS_PER_RUN: 5,
  MAX_MSG_LEN: 3700,
  TRUNCATE_LEN: 3400,
};

// High-risk verb prefixes (blocked on inbound; \b applied only to English branch so CJK matches properly)
const HIGH_RISK_PREFIX = /^(?:(?:delete|pay|purchase|grant|change\s+permissions|log\s*in)\b|(?:刪除|付款|購買|授權|變更權限|登入))/i;

// Secret patterns (blocked on both inbound and outbound)
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/, // Telegram Bot Token
  /(password|passwd|api[_\s-]?key|secret|token)\s*[:=]\s*\S{8,}/i,
];

/**
 * Telegram Webhook entry point.
 * - primary   Webhook: <WEB_APP_URL>?bot=primary&secret=<WEBHOOK_SECRET>
 * - secondary Webhook: <WEB_APP_URL>?bot=secondary&secret=<WEBHOOK_SECRET>
 */
function doPost(e) {
  try {
    const params = (e && e.parameter) || {};
    const props = PropertiesService.getScriptProperties();
    const expectedSecret = (props.getProperty('WEBHOOK_SECRET') || '').trim();
    if (!expectedSecret || params.secret !== expectedSecret) {
      return ContentService.createTextOutput('unauthorized');
    }

    const botKey = (params.bot || '').toLowerCase();
    if (botKey !== 'primary' && botKey !== 'secondary') {
      return ContentService.createTextOutput('unknown bot');
    }

    const update = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const msg = update.message;
    if (!msg) return ContentService.createTextOutput('ok');

    handleIncomingMessage_(botKey, msg);
    return ContentService.createTextOutput('ok');
  } catch (err) {
    console.error('doPost error:', err);
    return ContentService.createTextOutput('ok'); // Return 200 to prevent Telegram retry storm
  }
}

/**
 * Optional flush endpoint: GET <WEB_APP_URL>?action=flush&secret=<WEBHOOK_SECRET>
 */
function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const expectedSecret = (PropertiesService.getScriptProperties().getProperty('WEBHOOK_SECRET') || '').trim();
    if (!expectedSecret || params.secret !== expectedSecret) {
      return ContentService.createTextOutput('unauthorized');
    }
    if (params.action === 'flush') {
      const sent = pollResults();
      return ContentService.createTextOutput(JSON.stringify({ status: 'ok', sent }));
    }
    return ContentService.createTextOutput('AgentCouncil GAS Relay is running.');
  } catch (err) {
    console.error('doGet error:', err);
    return ContentService.createTextOutput(JSON.stringify({ status: 'error' }));
  }
}

/**
 * Process incoming Telegram message -> write to Drive inbox/<target>/TG-<id>-<target>.md
 */
function handleIncomingMessage_(botKey, msg) {
  const allowedChatId = getAllowedChatId_();
  if (!msg.chat || String(msg.chat.id) !== allowedChatId) return;

  // Exclude bots and channel identities; fail-closed unless sender matches group creator (owner)
  if (!msg.from || msg.from.is_bot || msg.sender_chat) return;
  const ownerId = getOwnerUserId_(botKey);
  if (!ownerId || String(msg.from.id) !== String(ownerId)) return;

  const rawText = (msg.text || '').trim();
  if (!rawText) return;
  if (containsSecret_(rawText)) return;

  const routed = routeMessage_(botKey, rawText);
  if (!routed || routed.targets.length === 0) return;

  const body = routed.body.trim();
  if (!body || HIGH_RISK_PREFIX.test(body)) return;

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const queueRoot = getQueueRootFolder_();
    const inboxRoot = getOrCreateSubfolder_(queueRoot, 'inbox');
    const resultsRoot = getOrCreateSubfolder_(queueRoot, 'results');
    const props = PropertiesService.getScriptProperties();
    const msgId = msg.message_id;
    const nowIso = new Date().toISOString();

    for (const target of routed.targets) {
      const taskKey = `TG-${msgId}-${target}`;
      const propKey = `queued:${taskKey}`;
      if (props.getProperty(propKey)) continue;

      const targetFolder = getOrCreateSubfolder_(inboxRoot, target);
      const fileName = `${taskKey}.md`;
      if (fileExists_(targetFolder, fileName)) {
        props.setProperty(propKey, nowIso);
        continue;
      }

      const mdContent = [
        `# ${taskKey}`,
        `Assignee: ${target}`,
        `Source: Telegram #${msgId}`,
        `Queued (UTC): ${nowIso}`,
        '請查證並依指示處理後，將結果寫入對應的 results/*.result.md 檔案（須包含 Status: done / blocked / failed）。',
        '',
        '## 原始指示',
        body,
        '',
      ].join('\n');

      targetFolder.createFile(fileName, mdContent, MimeType.PLAIN_TEXT);
      props.setProperty(propKey, nowIso);

      // Auto-reply for openbot status / ping health check
      if (target === 'openbot' && /^\/?(status|ping)$/i.test(body)) {
        const resFileName = `${taskKey}.result.md`;
        if (!fileExists_(resultsRoot, resFileName)) {
          const resContent = [
            `# ${taskKey} Result`,
            'Status: done',
            `Checked (UTC): ${nowIso}`,
            'GAS cloud relay is active and healthy.',
          ].join('\n');
          resultsRoot.createFile(resFileName, resContent, MimeType.PLAIN_TEXT);
        }
      }
    }
  } finally {
    lock.releaseLock();
  }
}

/**
 * Route incoming message to target agent(s) and strip command/alias prefix.
 */
function routeMessage_(botKey, text) {
  const lower = text.toLowerCase();
  const props = PropertiesService.getScriptProperties();
  const primaryUser = (props.getProperty('BOT_PRIMARY_USERNAME') || '').toLowerCase();
  const secondaryUser = (props.getProperty('BOT_SECONDARY_USERNAME') || '').toLowerCase();

  // /tagall, tag all, @all -> primary bot only
  if (/^\/tagall(@\w+)?\b/i.test(text) || /^(tag\s*all|@all)\b[,，:\s]*/i.test(text)) {
    if (botKey !== 'primary') return null;
    const body = text
      .replace(/^\/tagall(@\w+)?\s*/i, '')
      .replace(/^(tag\s*all|@all)\b[,，:\s]*/i, '');
    return { targets: DEFAULTS.ALL_TARGETS, body };
  }

  if (/^\/council(@\w+)?\b/i.test(text)) {
    return null;
  }

  if (botKey === 'secondary') {
    if (secondaryUser && new RegExp(`^/ask@${escapeRegex_(secondaryUser)}\\b`, 'i').test(text)) {
      return {
        targets: ['muse'],
        body: text.replace(new RegExp(`^/ask@${escapeRegex_(secondaryUser)}\\s*`, 'i'), ''),
      };
    }
    const mentionRe = secondaryUser
      ? new RegExp(`^(@${escapeRegex_(secondaryUser)}|muse)\\b[,，:\\s]*`, 'i')
      : /^muse\b[,，:\s]*/i;
    if (mentionRe.test(text) || (secondaryUser && lower.includes(`@${secondaryUser}`))) {
      return { targets: ['muse'], body: text.replace(mentionRe, '') };
    }
    return null;
  }

  // Primary bot handles doradot, openbot, claude, grokbot
  if (/^\/(openbot|status)(@\w+)?\b/i.test(text)) {
    const isStatus = /^\/status/i.test(text);
    const stripped = text.replace(/^\/(openbot|status)(@\w+)?\s*/i, '');
    return { targets: ['openbot'], body: isStatus && !stripped ? '/status' : stripped };
  }

  if (primaryUser && new RegExp(`^/ask@${escapeRegex_(primaryUser)}\\b`, 'i').test(text)) {
    return {
      targets: ['doradot'],
      body: text.replace(new RegExp(`^/ask@${escapeRegex_(primaryUser)}\\s*`, 'i'), ''),
    };
  }

  if (/^(open\s*bot)\b[,，:\s]*/i.test(text)) {
    return { targets: ['openbot'], body: text.replace(/^(open\s*bot)\b[,，:\s]*/i, '') };
  }
  if (/^(claude)\b[,，:\s]*/i.test(text)) {
    return { targets: ['claude'], body: text.replace(/^(claude)\b[,，:\s]*/i, '') };
  }
  if (/^(grok\s*bot)\b[,，:\s]*/i.test(text)) {
    return { targets: ['grokbot'], body: text.replace(/^(grok\s*bot)\b[,，:\s]*/i, '') };
  }

  const primaryRe = primaryUser
    ? new RegExp(`^(@${escapeRegex_(primaryUser)}|dora\\s*dot)\\b[,，:\\s]*`, 'i')
    : /^(dora\s*dot)\b[,，:\s]*/i;
  if (primaryRe.test(text) || (primaryUser && lower.includes(`@${primaryUser}`))) {
    return { targets: ['doradot'], body: text.replace(primaryRe, '') };
  }

  return null;
}

/**
 * Scan Drive results/ and send completed results back to Telegram.
 * Configure as a 1-minute time-driven trigger.
 */
function pollResults() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return 0;

  let sentCount = 0;
  try {
    const queueRoot = getQueueRootFolder_();
    const resultsRoot = getOrCreateSubfolder_(queueRoot, 'results');
    const props = PropertiesService.getScriptProperties();
    const allProps = props.getProperties();
    const files = resultsRoot.getFiles();
    const pattern = /^TG-(\d+)-([a-z0-9_-]+)\.result\.md$/i;

    while (files.hasNext() && sentCount < DEFAULTS.MAX_RESULTS_PER_RUN) {
      const file = files.next();
      const name = file.getName();
      const match = name.match(pattern);
      if (!match) continue;

      const msgId = Number(match[1]);
      const target = match[2].toLowerCase();
      const stateKey = `delivery:TG-${msgId}-${target}`;
      const state = allProps[stateKey] || '';

      if (state === 'sent' || state === 'failed') continue;
      const retryMatch = state.match(/^retry:(\d+)$/);
      const retries = retryMatch ? Number(retryMatch[1]) : 0;
      if (retries >= 3) {
        props.setProperty(stateKey, 'failed');
        continue;
      }

      const content = (file.getBlob().getDataAsString('UTF-8') || '').trim();
      if (!content) continue;
      if (containsSecret_(content)) continue;
      if (!/^Status:\s*(done|blocked|failed)\b/im.test(content)) continue;

      let textToSend = content;
      if (textToSend.length > DEFAULTS.MAX_MSG_LEN) {
        textToSend =
          textToSend.slice(0, DEFAULTS.TRUNCATE_LEN) +
          `\n\n…（內容過長已截斷，完整檔案見 Drive：AgentCouncil/queue/results/${name}）`;
      }

      const hasSecondary = Boolean(props.getProperty('TOKEN_SECONDARY'));
      const botKey = target === 'muse' && hasSecondary ? 'secondary' : 'primary';

      const ok = sendTelegramReply_(botKey, msgId, textToSend);
      if (ok) {
        props.setProperty(stateKey, 'sent');
        sentCount++;
      } else {
        props.setProperty(stateKey, `retry:${retries + 1}`);
      }
    }
  } finally {
    lock.releaseLock();
  }
  return sentCount;
}

/**
 * Send reply via Telegram Bot API sendMessage.
 */
function sendTelegramReply_(botKey, replyToMessageId, text) {
  try {
    const token = getBotToken_(botKey);
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const payload = {
      chat_id: getAllowedChatId_(),
      text: text,
      reply_to_message_id: replyToMessageId,
      allow_sending_without_reply: true,
    };
    const res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    if (code >= 200 && code < 300) {
      const body = JSON.parse(res.getContentText() || '{}');
      return Boolean(body.ok);
    }
    console.error('sendTelegramReply_ failed:', code, redactBotToken_(res.getContentText()));
    return false;
  } catch (err) {
    console.error('sendTelegramReply_ exception:', redactBotToken_(String(err)));
    return false;
  }
}

/**
 * One-time helper: run manually in GAS Editor to register Telegram Webhooks.
 */
function setupWebhooks() {
  const props = PropertiesService.getScriptProperties();
  const webAppUrl = (props.getProperty('WEB_APP_URL') || '').trim();
  const secret = (props.getProperty('WEBHOOK_SECRET') || '').trim();
  if (!webAppUrl) throw new Error('Missing Script Property: WEB_APP_URL');
  if (!secret) throw new Error('Missing Script Property: WEBHOOK_SECRET');

  const bots = ['primary'];
  if (props.getProperty('TOKEN_SECONDARY')) bots.push('secondary');

  for (const botKey of bots) {
    const token = getBotToken_(botKey);
    const webhookUrl = `${webAppUrl}?bot=${botKey}${secret ? '&secret=' + encodeURIComponent(secret) : ''}`;
    const res = UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ url: webhookUrl, allowed_updates: ['message'] }),
      muteHttpExceptions: true,
    });
    console.log(botKey, 'setWebhook:', res.getContentText());
  }
}

// ===== Helpers =====

function getAllowedChatId_() {
  const chatId = PropertiesService.getScriptProperties().getProperty('ALLOWED_CHAT_ID');
  if (!chatId) throw new Error('Missing Script Property: ALLOWED_CHAT_ID');
  return chatId.trim();
}

function getBotToken_(botKey) {
  const key = botKey === 'secondary' ? 'TOKEN_SECONDARY' : 'TOKEN_PRIMARY';
  const token = PropertiesService.getScriptProperties().getProperty(key);
  if (!token) throw new Error(`Missing Script Property: ${key}`);
  return token.trim();
}

function getOwnerUserId_(botKey) {
  const props = PropertiesService.getScriptProperties();
  let ownerId = props.getProperty('OWNER_USER_ID');
  if (ownerId) return ownerId;

  try {
    const token = getBotToken_(botKey);
    const res = UrlFetchApp.fetch(
      `https://api.telegram.org/bot${token}/getChatAdministrators?chat_id=${encodeURIComponent(getAllowedChatId_())}`,
      { muteHttpExceptions: true }
    );
    if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) return null;
    const data = JSON.parse(res.getContentText() || '{}');
    if (data.ok && Array.isArray(data.result)) {
      const creator = data.result.find((m) => m.status === 'creator');
      if (creator && creator.user) {
        ownerId = String(creator.user.id);
        props.setProperty('OWNER_USER_ID', ownerId);
        return ownerId;
      }
    }
  } catch (err) {
    console.error('getOwnerUserId_ error:', redactBotToken_(String(err)));
  }
  return null;
}

function redactBotToken_(str) {
  return String(str || '').replace(/\/bot[^/\s]+\//g, '/bot<REDACTED>/');
}

function containsSecret_(text) {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

function escapeRegex_(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getQueueRootFolder_() {
  const props = PropertiesService.getScriptProperties();
  const savedId = props.getProperty('QUEUE_ROOT_ID');
  if (savedId) return DriveApp.getFolderById(savedId);

  let folder = DriveApp.getRootFolder();
  for (const name of DEFAULTS.QUEUE_PATH) {
    folder = getOrCreateSubfolder_(folder, name);
  }
  props.setProperty('QUEUE_ROOT_ID', folder.getId());
  return folder;
}

function getOrCreateSubfolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function fileExists_(folder, fileName) {
  return folder.getFilesByName(fileName).hasNext();
}
