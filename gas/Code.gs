/**
 * AgentCouncil protocol 1.0 relay. Transport only; never claims agent work.
 * Polling only. All configuration is explicit; no trigger is installed here.
 */
const AGENTS = ['muse','grokbot','doradot','duet','claude','openbot'];
const AGENT_GROUPS = ['assistant_agent','paid_cli'];
const GROUP_COMMANDS = [
  {command:'tag_agents',group:'assistant_agent',description:'助理代理群組：附任務，空白為唯讀狀態'},
  {command:'tag_cli',group:'paid_cli',description:'工程 CLI 群組：附任務，空白為唯讀狀態'},
  {command:'tag_all',group:null,description:'全部已啟用代理：附任務，空白為唯讀狀態'}
];
const MAX_RESULTS = 5, MAX_RETRIES = 3, MAX_TEXT = 3400;
const MAX_UPDATES = 10, OFFSET_MAX_AGE_MS = 5*24*60*60*1000;
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/, /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/, /(password|passwd|api[_\s-]?key|secret|token)\s*[:=]\s*\S{8,}/i
];
const HIGH_RISK_PREFIX = /^(?:(?:delete|pay|purchase|grant|change\s+permissions|log\s*in)\b|(?:刪除|付款|購買|授權|變更權限|登入))/i;
const TASK_RE = '(?:TG-[0-9a-f]{64}|AC-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})';
const HEX = /^[0-9a-f]{64}$/;

function fail_(code) { throw new Error(code); }
function require_(ok, code) { if (!ok) fail_(code); }
function own_(o,k) { return Object.prototype.hasOwnProperty.call(o,k); }
function str_(x) { return typeof x === 'string' && x.length > 0; }
function positiveId_(x) { return typeof x === 'string' && /^[1-9][0-9]*$/.test(x); }
function chatId_(x) { return typeof x === 'string' && /^-?[1-9][0-9]*$/.test(x); }
function idFrom_(x) {
  if (typeof x === 'number' && !Number.isSafeInteger(x)) return '';
  return x === undefined || x === null ? '' : String(x);
}
function intval_(x) { return typeof x === 'number' && Number.isSafeInteger(x) && x > 0 && x <= 9999; }
function digest_(bytes) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,bytes)
    .map(b => ('0'+(b&255).toString(16)).slice(-2)).join('');
}
function hash_(s) { return digest_(Utilities.newBlob(s).getBytes()); }
function key_(a) { return hash_(JSON.stringify(a)); }
function iso_() { return new Date().toISOString(); }
function future_(secs) { return new Date(Date.now()+secs*1000).toISOString(); }
function pad_(x) { return String(x).padStart(4,'0'); }
function containsSecret_(s) { return SECRET_PATTERNS.some(p=>p.test(s)); }
function stableTask_(env,chat,msg,agent) { return key_(['telegram',env,chat,msg,agent]); }
function prop_(p,k) { const v=p.getProperty(k); return typeof v==='string' ? v.trim() : ''; }
function requiredProp_(p,k) { const v=prop_(p,k); require_(str_(v),'CONFIG_'+k); return v; }
function mode_(p) {
  const m=prop_(p,'RELAY_MODE')||'disabled';
  require_(['disabled','shadow','active'].includes(m),'INVALID_MODE');
  return m;
}
function unique_(it,code) {
  if(!it.hasNext()) return null;
  const item=it.next();
  require_(!it.hasNext(),code);
  return item;
}
function exactParent_(item,parent) {
  const parents=item.getParents();
  return parents.hasNext() && parents.next().getId()===parent.getId() && !parents.hasNext();
}
function folderChild_(parent,name) {
  const f=unique_(parent.getFoldersByName(name),'DUPLICATE_FOLDER');
  require_(f && exactParent_(f,parent) && f.getName()===name,'MISSING_FOLDER');
  return f;
}
function fileNamed_(folder,name) {
  const file=unique_(folder.getFilesByName(name),'DUPLICATE_FILE');
  if(file) require_(exactParent_(file,folder)&&file.getName()===name,'FILE_LOCATION_MISMATCH');
  return file;
}
function fileRead_(file,folder,name) {
  require_(file&&(!folder||exactParent_(file,folder))&&(!name||file.getName()===name),'FILE_LOCATION_MISMATCH');
  if(typeof file.isTrashed==='function') require_(!file.isTrashed(),'TRASHED_FILE');
  const blob=file.getBlob(), bytes=blob.getBytes(), text=blob.getDataAsString('UTF-8');
  require_(digest_(bytes)===hash_(text),'NON_UTF8_FILE');
  let data; try { data=JSON.parse(text); } catch(e) { fail_('INVALID_JSON'); }
  return {id:file.getId(),sha256:digest_(bytes),text,data,file};
}
function fileById_(id,folder,name) {
  const r=fileRead_(DriveApp.getFileById(id),folder,name);
  require_(r.id===id,'FILE_ID_MISMATCH'); return r;
}
function pinnedRead_(p,idKey,shaKey) {
  const id=requiredProp_(p,idKey), sha=requiredProp_(p,shaKey);
  require_(HEX.test(sha),'INVALID_HASH_PIN');
  const r=fileById_(id,null,null);
  require_(r.sha256===sha,'CONFIG_HASH_MISMATCH');
  return r.data;
}
/** JSON schema subset used by the pinned protocol schema. Unsupported constructs fail closed. */
function schemaMatch_(s,v) {
  require_(s&&typeof s==='object'&&!Array.isArray(s),'UNSUPPORTED_SCHEMA');
  const allowed=['type','const','enum','pattern','format','minLength','minItems','minimum','maximum','properties','required','additionalProperties','items','anyOf','allOf','oneOf','if','then','else','title','description'];
  require_(Object.keys(s).every(k=>allowed.includes(k)),'UNSUPPORTED_SCHEMA_KEY');
  const testType=t=>({object:()=>v!==null&&typeof v==='object'&&!Array.isArray(v),array:()=>Array.isArray(v),string:()=>typeof v==='string',null:()=>v===null,integer:()=>Number.isSafeInteger(v),boolean:()=>typeof v==='boolean'})[t];
  if(own_(s,'type')) {
    const types=Array.isArray(s.type)?s.type:[s.type];
    require_(types.every(t=>typeof testType(t)==='function'),'UNSUPPORTED_SCHEMA_TYPE');
    if(!types.some(t=>testType(t)())) return false;
  }
  if(own_(s,'const')&&v!==s.const) return false;
  if(s.enum&&!s.enum.includes(v)) return false;
  if(typeof v==='string') {
    if(own_(s,'minLength')&&v.length<s.minLength) return false;
    if(s.pattern&&!new RegExp(s.pattern).test(v)) return false;
    if(s.format) {
      require_(s.format==='date-time','UNSUPPORTED_FORMAT');
      if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(v)||!Number.isFinite(Date.parse(v))) return false;
    }
  }
  if(typeof v==='number'){
    if(own_(s,'minimum')&&v<s.minimum) return false;
    if(own_(s,'maximum')&&v>s.maximum) return false;
  }
  if(Array.isArray(v)){
    if(own_(s,'minItems')&&v.length<s.minItems) return false;
    if(s.items&&!v.every(x=>schemaMatch_(s.items,x))) return false;
  }
  if(v&&typeof v==='object'&&!Array.isArray(v)){
    if(s.required&&!s.required.every(k=>own_(v,k))) return false;
    const properties=s.properties||{};
    if(s.additionalProperties===false&&Object.keys(v).some(k=>!own_(properties,k)))return false;
    for(const k of Object.keys(properties)) if(own_(v,k)&&!schemaMatch_(properties[k],v[k])) return false;
  }
  if(s.anyOf&&!s.anyOf.some(x=>schemaMatch_(x,v)))return false;
  if(s.allOf&&!s.allOf.every(x=>schemaMatch_(x,v)))return false;
  if(s.oneOf&&s.oneOf.filter(x=>schemaMatch_(x,v)).length!==1)return false;
  if(s.if){
    const branch=schemaMatch_(s.if,v)?s.then:s.else;
    if(branch&&!schemaMatch_(branch,v))return false;
  }
  return true;
}
function validate_(c,record,type) {
  require_(record&&record.record_type===type&&c.schema.$defs[type]&&schemaMatch_(c.schema.$defs[type],record),'INVALID_'+type.toUpperCase());
  require_(record.schema_version==='1.0'&&record.registry_version===c.version&&record.routing_epoch===c.epoch,'STALE_REGISTRY_OR_SCHEMA');
  return record;
}
function config_(p) {
  const mode=mode_(p), env=requiredProp_(p,'RELAY_ENVIRONMENT');
  const version=Number(requiredProp_(p,'RELAY_REGISTRY_VERSION')), epoch=Number(requiredProp_(p,'RELAY_ROUTING_EPOCH'));
  require_(intval_(version)&&intval_(epoch),'INVALID_REGISTRY_PIN');
  const owner=requiredProp_(p,'OWNER_USER_ID'), chat=requiredProp_(p,'ALLOWED_CHAT_ID');
  require_(positiveId_(owner)&&chatId_(chat),'INVALID_OWNER_OR_CHAT');
  const topicCsv=prop_(p,'ALLOWED_TOPIC_IDS'), topics=topicCsv?topicCsv.split(',').map(x=>x.trim()):[];
  require_(topics.every(positiveId_),'INVALID_TOPICS');
  const registry=pinnedRead_(p,'AGENT_REGISTRY_FILE_ID','AGENT_REGISTRY_SHA256');
  const schema=pinnedRead_(p,'PROTOCOL_SCHEMA_FILE_ID','PROTOCOL_SCHEMA_SHA256');
  const types=['order','ack','progress','result','delivery_intent','delivery_outcome'];
  require_(schema&&schema.$defs&&types.every(t=>schema.$defs[t]),'MISSING_SCHEMA');
  require_(registry&&registry.record_type==='registry'&&registry.schema_version==='1.0'&&registry.registry_version===version&&registry.routing_epoch===epoch&&Array.isArray(registry.agents),'INVALID_REGISTRY');
  if(mode==='active'){
    require_(registry.activation_status==='active'&&registry.transport&&registry.transport.preferred==='gas'&&registry.transport.is_agent===false&&registry.transport.activation_status==='active'&&registry.transport.worker_wake_verified===true,'REGISTRY_NOT_ACTIVE');
    require_(typeof registry.activated_at==='string'&&schemaMatch_({type:'string',format:'date-time',pattern:'Z$'},registry.activated_at)&&Date.parse(registry.activated_at)<=Date.now(),'INVALID_ACTIVATION_CUTOFF');
  }
  const queue=DriveApp.getFolderById(requiredProp_(p,'QUEUE_ROOT_ID'));
  require_(queue.getId()===prop_(p,'QUEUE_ROOT_ID')&&queue.getName()==='queue','QUEUE_MISMATCH');
  const inbox=folderChild_(queue,'inbox'),results=folderChild_(queue,'results');
  const control=DriveApp.getFolderById(requiredProp_(p,'RELAY_CONTROL_FOLDER_ID'));
  const root=unique_(queue.getParents(),'AMBIGUOUS_COUNCIL_ROOT');
  require_(root&&root.getName()==='AgentCouncil'&&exactParent_(queue,root)&&control.getId()===prop_(p,'RELAY_CONTROL_FOLDER_ID')&&control.getName()==='control'&&exactParent_(control,root),'CONTROL_MISMATCH');
  require_(folderChild_(root,'queue').getId()===queue.getId()&&folderChild_(root,'control').getId()===control.getId(),'COUNCIL_ROOT_MISMATCH');
  const agents={}; const seenBots=new Set(), seenTokens=new Set();
  for(const a of registry.agents){
    require_(AGENTS.includes(a.agent_id)&&!own_(agents,a.agent_id)&&a.routing_epoch===epoch,'INVALID_AGENT');
    require_(AGENT_GROUPS.includes(a.agent_group),'INVALID_AGENT_GROUP');
    const entry={record:a};
    if(a.routing_enabled===true){
      const tg=a.telegram||{};
      require_(tg.sender_binding==='own_bot_only'&&tg.verification_status==='verified'&&positiveId_(tg.bot_user_id)&&str_(tg.bot_username)&&str_(tg.verification_evidence_ref)&&!seenBots.has(tg.bot_user_id),'UNVERIFIED_BOT_BINDING');
      seenBots.add(tg.bot_user_id);
      if(mode==='active'){
        const tokenHash=hash_(requiredProp_(p,'BOT_TOKEN_'+a.agent_id.toUpperCase()));
        require_(!seenTokens.has(tokenHash),'DUPLICATE_BOT_CREDENTIAL_BINDING');
        seenTokens.add(tokenHash);
      }
      require_(a.inbox_path==='queue/inbox/'+a.agent_id+'/'&&str_(a.inbox_folder_id),'INVALID_INBOX');
      const f=folderChild_(inbox,a.agent_id);
      require_(f.getId()===a.inbox_folder_id,'INBOX_ID_MISMATCH');
      entry.folder=f;
    }
    agents[a.agent_id]=entry;
  }
  require_(AGENTS.every(a=>own_(agents,a))&&AGENTS.includes(registry.maintainer_agent_id),'INCOMPLETE_REGISTRY');
  return {p,mode,env,version,epoch,owner,chat,topics,registry,schema,queue,inbox,results,control,agents};
}
function stopped_(c) {
  const value=prop_(c.p,'RELAY_STOP');
  return mode_(c.p)!=='active'||(value!==''&&!['false','0'].includes(value.toLowerCase()))||c.control.getFilesByName('STOP').hasNext()||c.control.getFilesByName('PAUSE').hasNext();
}
function targetAllowed_(c,t) {
  return t&&t.chat_id===c.chat&&positiveId_(t.reply_to_message_id)&&(t.topic_id===null||positiveId_(t.topic_id))&&
    (c.topics.length===0?t.topic_id===null:c.topics.includes(t.topic_id));
}
function activeAgent_(c,a) { return c.agents[a]&&c.agents[a].record.routing_enabled===true&&c.agents[a].folder; }
function withLock_(fn) {
  const lock=LockService.getScriptLock();
  require_(lock.tryLock(15000),'LOCK_TIMEOUT');
  try { return fn(); } finally {lock.releaseLock();}
}
/** Durable write with exact readback; never accept a filename alone. */
function immutableWrite_(folder,name,record) {
  const data=JSON.stringify(record);
  let file=fileNamed_(folder,name);
  if(!file){
    const created=folder.createFile(name,data,MimeType.PLAIN_TEXT);
    require_(created&&str_(created.getId()),'CREATE_NO_ID');
    file=fileNamed_(folder,name);
    require_(file&&file.getId()===created.getId(),'CREATE_READBACK_ID');
  }
  const r=fileById_(file.getId(),folder,name);
  require_(r.sha256===hash_(data)&&r.text===data,'IMMUTABLE_CONFLICT');
  return r;
}
function bindCommit_(c,key,r) {
  const val=JSON.stringify({file_id:r.id,sha256:r.sha256});
  const old=prop_(c.p,key);
  require_(!old||old===val,'COMMIT_CONFLICT');
  if(!old)c.p.setProperty(key,val);
  require_(prop_(c.p,key)===val,'COMMIT_READBACK');
}
function committed_(c,key,r) {
  return prop_(c.p,key)===JSON.stringify({file_id:r.id,sha256:r.sha256});
}
function orderName_(r) { return r.task_id+'.v'+pad_(r.task_version)+'.order.json'; }
function eventName_(r,t,n) {return r.task_id+'.v'+pad_(r.task_version)+'.a'+pad_(r.attempt_no)+'.e'+pad_(n)+'.'+t+'.json';}
function deliveryName_(r,n,t) { return r.task_id+'.v'+pad_(r.task_version)+'.a'+pad_(r.attempt_no)+'.d'+pad_(n)+'.'+t+'.json';}
function orderCommitKey_(r) {return 'ORDER_COMMIT_'+key_([r.task_id,r.task_version]);}
function receiptKey_(id) {return 'VERIFIED_RECEIPT_'+hash_(id);}
function route_(c,agent,body) {
  let m=body.match(/^\/(tag_agents|tag_cli|tag_all)(?:@(\w+))?(?:\s+|$)/i);
  if(m){
    if(!activeAgent_(c,agent)||m[2]&&m[2].toLowerCase()!==c.agents[agent].record.telegram.bot_username.toLowerCase())return null;
    const command=GROUP_COMMANDS.find(x=>x.command===m[1].toLowerCase());
    const targets=c.registry.agents.filter(a=>activeAgent_(c,a.agent_id)&&(command.group===null||a.agent_group===command.group)).map(a=>a.agent_id).sort();
    return {targets,body:body.slice(m[0].length).trim()||'/status'};
  }
  // Historic alias only; new underscore commands can enter through any verified enabled Bot.
  m=body.match(/^\/(tagall)(?:@(\w+))?(?:\s+|$)|^(?:tag\s*all|@all)(?:[,，:\s]+|$)/i);
  if(m){
    if(agent!==c.registry.maintainer_agent_id)return null;
    if(m[2]&&m[2].toLowerCase()!==c.agents[agent].record.telegram.bot_username.toLowerCase())return null;
    return {targets:c.registry.agents.filter(a=>a.routing_enabled===true).map(a=>a.agent_id).sort(),body:body.slice(m[0].length).trim()};
  }
  if(agent==='openbot'&&/^\/(?:status|openbot)(?:@\w+)?(?:\s|$)/i.test(body)){
    m=body.match(/^\/(status|openbot)(?:@(\w+))?(?:\s+|$)/i);
    if(m[2]&&m[2].toLowerCase()!==c.agents[agent].record.telegram.bot_username.toLowerCase())return null;
    return {targets:[agent],body:body.slice(m[0].length).trim()||'/'+m[1].toLowerCase()};
  }
  m=body.match(/^\/(?:ask)@(\w+)(?:\s+|$)/i);
  if(m)return m[1].toLowerCase()===c.agents[agent].record.telegram.bot_username.toLowerCase()?{targets:[agent],body:body.slice(m[0].length).trim()}:null;
  m=body.match(/^@?([a-z][a-z0-9_]*)(?:[,，:\s]+|$)/i);
  if(m&&(m[1].toLowerCase()===agent||m[1].toLowerCase()===c.agents[agent].record.telegram.bot_username.toLowerCase()))return {targets:[agent],body:body.slice(m[0].length).trim()};
  return null;
}
function makeOrder_(c,m,target,ref) {
  const key=stableTask_(c.env,m.chat_id,m.message_id,target);
  const health=/^\/?(?:status|ping)$/i.test(m.body);
  const criteria=[health?'Report actual worker status with timestamp and worker-side evidence; GAS relay status is insufficient.':'Report outcome and evidence against the authenticated request.'];
  if(c.agents[target].record.agent_group==='assistant_agent')criteria.push('回報自身可核實的剩餘額度／配額（數值、單位、來源及查詢時間）；查不到請在 result summary 標示「查不到」，不得猜測或引用其他 Agent 額度。');
  const o={schema_version:'1.0',registry_version:c.version,routing_epoch:c.epoch,task_id:'TG-'+key,task_version:1,
    assignee_agent_id:target,record_type:'order',status:'queued',created_at:m.created_at,supersedes:null,
    source:{type:'telegram',source_event_key:key,provider:'telegram',environment:c.env,chat_id:m.chat_id,topic_id:m.topic_id,message_id:m.message_id,ingress_bot_id:m.ingress_bot_id,update_id:m.update_id,sender_user_id:m.sender_user_id,origin_evidence_ref:ref},
    title:'Telegram request',goal:m.body,acceptance_criteria:criteria,
    scope:[m.body],non_goals:['No action outside the authenticated request or existing approvals.'],input_refs:[],
    authorization_ref:[ref],allowed_actions:[health?'read_worker_status':'review_authenticated_request'],require_owner_confirmation:!health,priority:'normal',
    eligible_wake_at:null,ack_due_at:null,expected_result_at:null,hold_reason:null,next_review_at:null,reviewer_agent_id:null,result_destination:'queue/results/',
    delivery:{required:true,target:{chat_id:m.chat_id,topic_id:m.topic_id,reply_to_message_id:m.message_id}}};
  return validate_(c,o,'order');
}
function intake_(c,agent,update) { return withLock_(()=>intakeLocked_(c,agent,update)); }
/** Called only while the single project script lock is held. */
function intakeLocked_(c,agent,update) {
  require_(c.mode==='active'&&!stopped_(c),'RELAY_STOPPED_OR_INACTIVE');
  const msg=update&&update.message;
  if(!msg||!msg.chat||idFrom_(msg.chat.id)!==c.chat||!msg.from||msg.from.is_bot||msg.sender_chat||idFrom_(msg.from.id)!==c.owner||
    msg.forward_origin||msg.forward_from||msg.forward_from_chat||msg.forward_sender_name||msg.forward_date||msg.is_automatic_forward||msg.via_bot)return 'ignored';
  if(!activeAgent_(c,agent))return 'ignored';
  const msgId=idFrom_(msg.message_id), updateId=idFrom_(update.update_id), topic=msg.message_thread_id==null?null:idFrom_(msg.message_thread_id);
  require_(positiveId_(msgId)&&positiveId_(updateId),'INVALID_UPDATE_IDS');
  if(!targetAllowed_(c,{chat_id:c.chat,topic_id:topic,reply_to_message_id:msgId}))return 'ignored';
  const raw=typeof msg.text==='string'?msg.text.trim():'';
  if(!raw||containsSecret_(raw))return 'ignored';
  const route=route_(c,agent,raw);
  if(!route||!route.targets.length||!route.body||HIGH_RISK_PREFIX.test(route.body))return 'ignored';
    require_(!stopped_(c),'RELAY_STOPPED');
    const origin=key_(['telegram',c.env,c.chat,msgId]);
    const manifestName='ingress-'+origin+'.json';
    // Telegram date is deterministic on redelivery, not a wall-clock retry timestamp.
    require_(Number.isSafeInteger(msg.date)&&msg.date>0,'INVALID_MESSAGE_DATE');
    if(msg.date*1000<Date.parse(c.registry.activated_at)){
      const stale={record_type:'stale_ingress',schema_version:'1.0',registry_version:c.version,routing_epoch:c.epoch,environment:c.env,
        origin_key:origin,chat_id:c.chat,topic_id:topic,message_id:msgId,ingress_agent_id:agent,
        ingress_bot_id:c.agents[agent].record.telegram.bot_user_id,update_id:updateId,
        event_at:new Date(msg.date*1000).toISOString(),activation_cutoff:c.registry.activated_at,disposition:'owner_review_no_order'};
      // Distinct ingress deliveries are audit observations, never executable orders.
      const staleKey=key_([origin,agent,updateId]);
      const receipt=immutableWrite_(c.control,'stale-ingress-'+staleKey+'.json',stale);
      bindCommit_(c,'STALE_INGRESS_COMMIT_'+staleKey,receipt);
      return 'stale';
    }
    const m={record_type:'ingress_manifest',schema_version:'1.0',registry_version:c.version,routing_epoch:c.epoch,
      environment:c.env,origin_key:origin,chat_id:c.chat,topic_id:topic,message_id:msgId,ingress_agent_id:agent,
      ingress_bot_id:c.agents[agent].record.telegram.bot_user_id,update_id:updateId,sender_user_id:c.owner,
      created_at:new Date(msg.date*1000).toISOString(),targets:route.targets,body:route.body};
    let manifest;
    const prior=fileNamed_(c.control,manifestName), commitKey='INGRESS_COMMIT_'+origin;
    if(prior){
      manifest=fileById_(prior.getId(),c.control,manifestName);
      if(committed_(c,commitKey,manifest)){
        const p=manifest.data;
        // First authenticated ingress remains canonical; later bot/update delivery
        // cannot change target list, source, message bytes or authority.
        const ignored=['ingress_agent_id','ingress_bot_id','update_id'];
        require_(Object.keys(p).length===Object.keys(m).length&&Object.keys(m).filter(k=>!ignored.includes(k)).every(k=>JSON.stringify(p[k])===JSON.stringify(m[k])),'INGRESS_CONFLICT');
      }else{
        // Recovery from create response loss requires exact original bytes.
        require_(!prop_(c.p,commitKey)&&manifest.text===JSON.stringify(m),'INGRESS_UNVERIFIED');
        bindCommit_(c,commitKey,manifest);
      }
    }else{
      require_(!prop_(c.p,commitKey),'MISSING_INGRESS_MANIFEST');
      manifest=immutableWrite_(c.control,manifestName,m);
      bindCommit_(c,commitKey,manifest);
    }
    for(const t of manifest.data.targets){
      require_(activeAgent_(c,t),'TARGET_NOT_ACTIVE');
      const order=makeOrder_(c,manifest.data,t,manifest.id);
      const stored=immutableWrite_(c.agents[t].folder,orderName_(order),order);
      bindCommit_(c,orderCommitKey_(order),stored);
    }
    // Only after every intended target has exact bytes and committed ID readback.
    return 'ok';
}
// Public Web App endpoints deliberately cannot ingest, flush or send.
function doPost() { fail_('POLLING_ONLY'); }
function doGet() { fail_('POLLING_ONLY'); }

function pollScope_(c,agent) {
  return {environment:c.env,registry_version:c.version,routing_epoch:c.epoch,
    agent_id:agent,bot_user_id:c.agents[agent].record.telegram.bot_user_id};
}
function pollScopeMatches_(expected,value) {
  return value&&Object.keys(expected).every(k=>value[k]===expected[k]);
}
function offsetKey_(agent) { return 'POLL_OFFSET_'+agent.toUpperCase(); }
function pollReceiptName_(scope,generation,id) {
  return 'poll-ingress-'+key_([scope.environment,scope.routing_epoch,scope.bot_user_id,generation,String(id)])+'.json';
}
function parseProperty_(p,k,code) {
  const s=prop_(p,k);
  if(!s)return null;
  let value;try{value=JSON.parse(s);}catch(e){fail_(code);}
  require_(value&&typeof value==='object'&&!Array.isArray(value),code);return value;
}
function saveProperty_(p,k,value,code) {
  const s=JSON.stringify(value);
  p.setProperty(k,s);
  require_(prop_(p,k)===s,code);
}
function pollOffset_(c,agent) {
  const scope=pollScope_(c,agent), key=offsetKey_(agent);
  const state=parseProperty_(c.p,key,'POLL_OFFSET_INVALID');
  if(!state)return {offset:0,generation:key_(['initial',scope.environment,scope.routing_epoch,scope.bot_user_id])};
  require_(pollScopeMatches_(scope,state)&&Number.isSafeInteger(state.next_offset)&&state.next_offset>1&&
    str_(state.receipt_file_id)&&HEX.test(state.receipt_sha256)&&HEX.test(state.generation)&&str_(state.committed_at),'POLL_OFFSET_INVALID');
  const t=Date.parse(state.committed_at);
  require_(Number.isFinite(t)&&t<=Date.now(),'POLL_OFFSET_INVALID');
  const id=state.next_offset-1;
  const r=fileById_(state.receipt_file_id,c.control,pollReceiptName_(scope,state.generation,id));
  require_(r.sha256===state.receipt_sha256&&pollScopeMatches_(scope,r.data)&&
    r.data.record_type==='poll_ingress_receipt'&&r.data.schema_version==='1.0'&&r.data.generation===state.generation&&r.data.update_id===String(id)&&
    ['ok','stale','ignored'].includes(r.data.disposition),'POLL_OFFSET_RECEIPT_MISMATCH');
  // Telegram can randomize IDs after a week without updates. A stale high offset
  // must never acknowledge a lower new sequence. Ordinary pending updates live 24h.
  // A new sequence receives a generation derived from the previous verified receipt.
  // Recovery before the first commit derives the same value; old random-ID collisions cannot alias.
  return Date.now()-t>=OFFSET_MAX_AGE_MS?
    {offset:0,generation:key_(['reset',state.generation,state.receipt_file_id,state.receipt_sha256])}:
    {offset:state.next_offset,generation:state.generation};
}
function pollCommit_(c,agent,generation,id,disposition) {
  const scope=pollScope_(c,agent);
  require_(Number.isSafeInteger(id)&&id>0&&id<Number.MAX_SAFE_INTEGER&&
    ['ok','stale','ignored'].includes(disposition),'POLL_INVALID_DISPOSITION');
  // Even an intentionally ignored update has a minimal durable disposition.
  // Never persist unauthorized message text, sender/chat details, or tokens.
  const receipt=immutableWrite_(c.control,pollReceiptName_(scope,generation,id),
    Object.assign({record_type:'poll_ingress_receipt',schema_version:'1.0'},scope,
      {generation,update_id:String(id),disposition}));
  require_(!stopped_(c),'RELAY_STOPPED');
  saveProperty_(c.p,offsetKey_(agent),Object.assign({},scope,{
    generation,next_offset:id+1,receipt_file_id:receipt.id,receipt_sha256:receipt.sha256,committed_at:iso_()
  }),'POLL_OFFSET_READBACK');
}
function pollHoldKey_(agent) {return 'POLL_HOLD_'+agent.toUpperCase();}
function pollHoldActive_(c,agent) {
  const h=parseProperty_(c.p,pollHoldKey_(agent),'POLL_HOLD_INVALID');
  if(!h)return false;
  require_(pollScopeMatches_(pollScope_(c,agent),h)&&['POLL_CONFLICT','WEBHOOK_ACTIVE_OR_UNVERIFIED'].includes(h.reason),'POLL_HOLD_INVALID');
  return true;
}
function holdPoll_(c,agent,reason) {
  saveProperty_(c.p,pollHoldKey_(agent),Object.assign(pollScope_(c,agent),{reason,held_at:iso_()}),'POLL_HOLD_READBACK');
  fail_(reason);
}
function pollBackoffKey_(agent) {return 'POLL_BACKOFF_'+agent.toUpperCase();}
function pollBackoffActive_(c,agent) {
  const r=parseProperty_(c.p,pollBackoffKey_(agent),'POLL_BACKOFF_INVALID');
  if(!r)return false;
  require_(pollScopeMatches_(pollScope_(c,agent),r)&&Number.isFinite(Date.parse(r.until)),'POLL_BACKOFF_INVALID');
  return Date.parse(r.until)>Date.now();
}
function pollApi_(c,agent,token,method,payload) {
  require_(!stopped_(c),'RELAY_STOPPED');
  let res,body;
  try {
    const options={muteHttpExceptions:true,followRedirects:false};
    if(payload){options.method='post';options.contentType='application/json';options.payload=JSON.stringify(payload);}
    res=UrlFetchApp.fetch('https://api.telegram.org/bot'+token+'/'+method,options);
  } catch(err) {fail_('POLL_API_UNAVAILABLE');}
  const code=res.getResponseCode();
  try{body=JSON.parse(res.getContentText());}catch(err){body=null;}
  if(code===429||(body&&body.ok===false&&body.error_code===429)){
    const retry=body&&body.parameters&&body.parameters.retry_after;
    const secs=Number.isSafeInteger(retry)&&retry>=0?Math.max(60,retry):60;
    require_(Number.isFinite(Date.now()+secs*1000)&&Date.now()+secs*1000<=8640000000000000,'POLL_RETRY_AFTER_INVALID');
    saveProperty_(c.p,pollBackoffKey_(agent),Object.assign(pollScope_(c,agent),{until:future_(secs)}),'POLL_BACKOFF_READBACK');
    fail_('POLL_RATE_LIMITED');
  }
  if(code===409||(body&&body.ok===false&&body.error_code===409))holdPoll_(c,agent,'POLL_CONFLICT');
  require_(code===200&&body&&body.ok===true&&own_(body,'result'),'POLL_API_REJECTED');
  return body.result;
}
function pollBot_(c,agent,stats) {
  if(pollHoldActive_(c,agent)){stats.status='held';stats.error_code='POLL_OWNER_REVIEW_REQUIRED';return;}
  if(pollBackoffActive_(c,agent)){stats.status='backoff';return;}
  const token=requiredProp_(c.p,'BOT_TOKEN_'+agent.toUpperCase()),expected=c.agents[agent].record.telegram;
  const me=pollApi_(c,agent,token,'getMe');
  require_(me&&me.is_bot===true&&idFrom_(me.id)===expected.bot_user_id&&me.username===expected.bot_username,'BOT_IDENTITY_MISMATCH');
  const webhook=pollApi_(c,agent,token,'getWebhookInfo');
  if(!webhook||typeof webhook.url!=='string')fail_('WEBHOOK_STATUS_INVALID');
  if(webhook.url!=='')holdPoll_(c,agent,'WEBHOOK_ACTIVE_OR_UNVERIFIED');
  const cursor=pollOffset_(c,agent),offset=cursor.offset;
  // This call acknowledges only updates covered by the previous verified receipt.
  // Telegram may also return older update types from before allowed_updates changed.
  const batch=pollApi_(c,agent,token,'getUpdates',{offset,limit:MAX_UPDATES,timeout:0,allowed_updates:['message']});
  require_(Array.isArray(batch)&&batch.length<=MAX_UPDATES,'POLL_INVALID_BATCH');
  let prev=offset-1;
  for(const update of batch){
    const id=update&&update.update_id;
    require_(Number.isSafeInteger(id)&&id>0&&id<Number.MAX_SAFE_INTEGER&&id>prev,'POLL_INVALID_BATCH');
    prev=id;
  }
  stats.received=batch.length;
  for(const update of batch){
    require_(!stopped_(c),'RELAY_STOPPED');
    const disposition=intakeLocked_(c,agent,update);
    pollCommit_(c,agent,cursor.generation,update.update_id,disposition);
    stats.committed++;
  }
  stats.status='ok';
}
/** One scheduled poller, one ScriptLock, independent ordered offsets for each enabled Bot. */
function pollUpdates() {
  const p=PropertiesService.getScriptProperties();
  if(mode_(p)!=='active')return {};
  return withLock_(()=>{
    const c=config_(p),summary={};
    if(stopped_(c))return summary;
    for(const agent of AGENTS){
      if(stopped_(c))break;
      if(!activeAgent_(c,agent))continue;
      const stats={status:'pending',received:0,committed:0};
      summary[agent]=stats;
      try{pollBot_(c,agent,stats);}
      catch(err){
        stats.status='held';
        stats.error_code=err&&typeof err.message==='string'&&/^[A-Z][A-Z0-9_]{1,79}$/.test(err.message)?err.message:'POLL_OPERATION_FAILED';
        console.warn('Poll held:',agent,stats.error_code);
      }
    }
    return summary;
  });
}
/** Install exactly one time-driven trigger on this function only after owner cutover approval. */
function pollRelay() {
  const inbound=pollUpdates();
  // Current-tick identity/webhook/offset uncertainty must not authorize outbound.
  const eligible=AGENTS.filter(agent=>inbound[agent]&&inbound[agent].status==='ok');
  const outbound_attempted=pollResults(eligible);
  const summary={inbound,outbound_attempted};
  console.log('Poll relay summary:',JSON.stringify(summary));
  return summary;
}
/** Only manually owner-pinned receipts are accepted. Shared Drive author/JSON actor is not proof. */
function identity_(c,r) {
  const d=r.data,id=d.identity_evidence_ref;
  require_(d.actor_agent_id===d.assignee_agent_id,'UNVERIFIED_IDENTITY');
  const receipt=fileById_(id,c.control,null);
  let pin;try{pin=JSON.parse(prop_(c.p,receiptKey_(d.event_id)));}catch(err){fail_('UNVERIFIED_IDENTITY');}
  require_(pin&&Object.keys(pin).length===2&&pin.file_id===receipt.id&&pin.sha256===receipt.sha256,'UNVERIFIED_IDENTITY');
  const proof=receipt.data;
  const wanted={record_type:'verified_identity_receipt',schema_version:'1.0',registry_version:c.version,routing_epoch:c.epoch,
    environment:c.env,task_id:d.task_id,task_version:d.task_version,assignee_agent_id:d.assignee_agent_id,
    actor_agent_id:d.actor_agent_id,event_id:d.event_id,artifact_file_id:r.id,artifact_sha256:r.sha256,
    approved_by_owner_user_id:c.owner};
  require_(Object.keys(proof).length===Object.keys(wanted).length&&Object.keys(wanted).every(k=>proof[k]===wanted[k]),'IDENTITY_RECEIPT_MISMATCH');
}
function sameTask_(x,y) {
  return x.task_id===y.task_id&&x.task_version===y.task_version&&x.assignee_agent_id===y.assignee_agent_id;
}
function eventFor_(c,r,order,a,t,n) {
  validate_(c,r.data,t);
  require_(sameTask_(r.data,order.data)&&r.data.order_file_id===order.id&&r.data.attempt_no===a&&r.data.event_no===n&&r.file.getName()===eventName_(r.data,t,n),'EVENT_CAUSALITY');
  identity_(c,r);return r.data;
}
function orderProof_(c,order) {
  const o=validate_(c,order.data,'order'),src=o.source;
  require_(committed_(c,orderCommitKey_(o),order)&&src.type==='telegram'&&src.provider==='telegram'&&src.environment===c.env&&src.sender_user_id===c.owner,'UNVERIFIED_ORDER');
  require_(o.task_version===1&&src.source_event_key===stableTask_(c.env,src.chat_id,src.message_id,o.assignee_agent_id)&&o.task_id==='TG-'+src.source_event_key,'ORDER_SOURCE_MISMATCH');
  const origin=key_(['telegram',c.env,src.chat_id,src.message_id]);
  const manifest=fileById_(src.origin_evidence_ref,c.control,'ingress-'+origin+'.json');
  const m=manifest.data;
  require_(committed_(c,'INGRESS_COMMIT_'+origin,manifest)&&m.targets.includes(o.assignee_agent_id)&&m.sender_user_id===c.owner&&m.origin_key===origin&&JSON.stringify(makeOrder_(c,m,o.assignee_agent_id,manifest.id))===order.text,'ORDER_ORIGIN_MISMATCH');
  require_(o.delivery.required===true&&targetAllowed_(c,o.delivery.target)&&o.delivery.target.chat_id===src.chat_id&&o.delivery.target.topic_id===src.topic_id&&o.delivery.target.reply_to_message_id===src.message_id,'DELIVERY_TARGET_MISMATCH');
  return o;
}
function verifyResult_(c,result) {
  const r=validate_(c,result.data,'result');
  require_(activeAgent_(c,r.assignee_agent_id)&&r.event_no>=2,'RESULT_NOT_ROUTABLE');
  const order=fileById_(r.order_file_id,c.agents[r.assignee_agent_id].folder,orderName_(r));
  const declared=validate_(c,order.data,'order');
  require_(sameTask_(r,declared),'RESULT_ORDER_MISMATCH');
  // A valid Drive-only record needs no Telegram delivery or Telegram provenance.
  if(declared.delivery.required===false)return {notRequired:true};
  const o=orderProof_(c,order);
  const ack=fileById_(r.ack_file_id,c.results,eventName_(r,'ack',1));
  const a=eventFor_(c,ack,order,r.attempt_no,'ack',1);
  require_(a.previous_event_id===null,'ACK_PREDECESSOR');
  let previous=a.event_id;
  for(let n=2;n<r.event_no;n++){
    const file=fileNamed_(c.results,eventName_(r,'progress',n));
    require_(file,'MISSING_PROGRESS');
    const p=eventFor_(c,fileById_(file.getId(),c.results,eventName_(r,'progress',n)),order,r.attempt_no,'progress',n);
    require_(p.previous_event_id===previous&&p.ack_file_id===ack.id,'PROGRESS_PREDECESSOR');
    previous=p.event_id;
  }
  eventFor_(c,result,order,r.attempt_no,'result',r.event_no);
  require_(r.previous_event_id===previous,'RESULT_PREDECESSOR');
  // No ambiguous terminal events for the same order revision; resume/version needs explicit review.
  const files=c.results.getFiles();let terminalCount=0;
  const prefix=r.task_id+'.v'+pad_(r.task_version)+'.';
  while(files.hasNext()){
    const f=files.next(), n=f.getName();
    if(n.startsWith(prefix)&&n.endsWith('.result.json'))terminalCount++;
  }
  require_(terminalCount===1,'AMBIGUOUS_RESULT');
  return {r,o,order,ack,result};
}
function deliveryBase_(c,b,n,id) {
  return {schema_version:'1.0',registry_version:c.version,routing_epoch:c.epoch,task_id:b.r.task_id,task_version:b.r.task_version,
    assignee_agent_id:b.r.assignee_agent_id,attempt_no:b.r.attempt_no,delivery_attempt_no:n,delivery_id:id,created_at:iso_(),
    order_file_id:b.order.id,ack_file_id:b.ack.id,result_file_id:b.result.id,result_sha256:b.result.sha256,transport_id:'gas'};
}
function matchesDelivery_(d,b,n,id) {
  return sameTask_(d,b.r)&&d.attempt_no===b.r.attempt_no&&d.delivery_attempt_no===n&&d.delivery_id===id&&d.order_file_id===b.order.id&&d.ack_file_id===b.ack.id&&d.result_file_id===b.result.id&&d.result_sha256===b.result.sha256&&d.transport_id==='gas';
}
function inspectToken_(token) {
  let res,body;
  try{res=UrlFetchApp.fetch('https://api.telegram.org/bot'+token+'/getMe',{muteHttpExceptions:true,followRedirects:false});body=JSON.parse(res.getContentText());}catch(e){fail_('BOT_VERIFICATION_FAILED');}
  require_(res.getResponseCode()===200&&body.ok===true&&body.result&&body.result.is_bot===true&&positiveId_(idFrom_(body.result.id))&&str_(body.result.username),'BOT_VERIFICATION_FAILED');
  return {id:idFrom_(body.result.id),username:body.result.username};
}
function post_(c,agent,target,text,token,attemptNo) {
  try{
    const payload={chat_id:target.chat_id,text,reply_parameters:{message_id:Number(target.reply_to_message_id),allow_sending_without_reply:false}};
    if(target.topic_id!==null)payload.message_thread_id=Number(target.topic_id);
    require_(Number.isSafeInteger(payload.reply_parameters.message_id)&&(target.topic_id===null||Number.isSafeInteger(payload.message_thread_id)),'UNSAFE_TARGET_ID');
    const res=UrlFetchApp.fetch('https://api.telegram.org/bot'+token+'/sendMessage',{method:'post',contentType:'application/json',payload:JSON.stringify(payload),muteHttpExceptions:true});
    let body;try{body=JSON.parse(res.getContentText());}catch(e){return {status:'unknown',error_code:'UNPARSEABLE_RESPONSE'};}
    const code=res.getResponseCode(), expected=c.agents[agent].record.telegram;
    if(code>=200&&code<300&&body.ok===true){
      const m=body.result||{},topic=m.message_thread_id==null?null:idFrom_(m.message_thread_id);
      const actual={chat_id:idFrom_(m.chat&&m.chat.id),topic_id:topic,message_id:idFrom_(m.message_id),reply_to_message_id:idFrom_(m.reply_to_message&&m.reply_to_message.message_id),sender_bot_id:idFrom_(m.from&&m.from.id),sender_bot_username:m.from&&m.from.username};
      if(actual.chat_id===target.chat_id&&actual.topic_id===target.topic_id&&positiveId_(actual.message_id)&&actual.reply_to_message_id===target.reply_to_message_id&&actual.sender_bot_id===expected.bot_user_id&&actual.sender_bot_username===expected.bot_username&&m.from.is_bot===true&&Number.isSafeInteger(m.date)&&m.date>0)
        return Object.assign({status:'delivered',sent_at:new Date(m.date*1000).toISOString(),error_code:null,next_review_at:null},actual);
      return {status:'unknown',error_code:'RESPONSE_IDENTITY_MISMATCH'};
    }
    if(code===429&&body.ok===false&&body.error_code===429&&body.parameters&&Number.isSafeInteger(body.parameters.retry_after)&&body.parameters.retry_after>0&&body.parameters.retry_after<=86400)return {status:'failed',error_code:'TELEGRAM_429',next_review_at:future_(Math.max(attemptNo===1?60:300,body.parameters.retry_after))};
    if(code>=400&&code<500&&code!==429&&body.ok===false&&body.error_code===code)return {status:'failed',error_code:'TELEGRAM_REJECTED_'+code};
    return {status:'unknown',error_code:'AMBIGUOUS_RESPONSE'};
  }catch(err){return {status:'unknown',error_code:'SEND_EXCEPTION'};}
}
function deliver_(c,b) {
  const agent=b.r.assignee_agent_id,t=b.o.delivery.target,bot=c.agents[agent].record.telegram;
  require_(targetAllowed_(c,t),'DELIVERY_TARGET_MISMATCH');
  if(pollHoldActive_(c,agent)||pollBackoffActive_(c,agent))return 0;
  const text='['+b.r.status+'] '+b.r.task_id;
  require_(!containsSecret_(b.result.text),'SECRET_IN_RESULT');
  const id=key_([b.r.task_id,String(b.r.task_version),b.result.id,t.chat_id,t.topic_id||'',t.reply_to_message_id]);
  let previous=b.r.event_id;
  for(let n=1;n<=MAX_RETRIES;n++){
    const intentName=deliveryName_(b.r,n,'delivery-intent'),outName=deliveryName_(b.r,n,'delivery-outcome');
    const intentKey='DELIVERY_INTENT_'+id+'_'+n,outKey='DELIVERY_OUTCOME_'+id+'_'+n;
    const existing=fileNamed_(c.results,intentName),oldOutcome=fileNamed_(c.results,outName);
    if(existing){
      const i=fileById_(existing.getId(),c.results,intentName), d=validate_(c,i.data,'delivery_intent');
      require_(matchesDelivery_(d,b,n,id)&&d.previous_event_id===previous&&JSON.stringify(d.target)===JSON.stringify(t)&&d.expected_sender_bot_id===bot.bot_user_id&&d.expected_sender_bot_username===bot.bot_username,'INTENT_MISMATCH');
      if(!oldOutcome){
        // Crash before/after send cannot be distinguished. Never retransmit.
        if(committed_(c,intentKey,i)){
          const unknown=makeOutcome_(c,b,n,id,i,{status:'unknown',error_code:'INTENT_WITHOUT_OUTCOME'});
          bindCommit_(c,outKey,immutableWrite_(c.results,outName,unknown));
        }
        return 0;
      }
      const out=fileById_(oldOutcome.getId(),c.results,outName),o=validate_(c,out.data,'delivery_outcome');
      require_(committed_(c,intentKey,i)&&committed_(c,outKey,out)&&matchesDelivery_(o,b,n,id)&&o.intent_file_id===i.id&&o.previous_event_id===d.event_id,'OUTCOME_MISMATCH');
      if(o.status!=='failed'||o.error_code!=='TELEGRAM_429'||Date.parse(o.next_review_at)>Date.now())return 0;
      previous=o.event_id;continue;
    }
    require_(!oldOutcome&&!prop_(c.p,intentKey)&&!prop_(c.p,outKey),'MISSING_DELIVERY_ARTIFACT');
    require_(!stopped_(c),'RELAY_STOPPED');
    // Resolve the *same* dedicated token immediately before intent and send.
    // A swapped token must fail before any message can be transmitted.
    const token=requiredProp_(c.p,'BOT_TOKEN_'+agent.toUpperCase()), observed=inspectToken_(token);
    require_(observed.id===bot.bot_user_id&&observed.username===bot.bot_username,'BOT_IDENTITY_MISMATCH');
    require_(!stopped_(c),'RELAY_STOPPED');
    const intent=Object.assign(deliveryBase_(c,b,n,id),{record_type:'delivery_intent',status:'sending',event_id:id+':intent:'+n,previous_event_id:previous,target:t,expected_sender_bot_id:bot.bot_user_id,expected_sender_bot_username:bot.bot_username});
    validate_(c,intent,'delivery_intent');
    const stored=immutableWrite_(c.results,intentName,intent);
    bindCommit_(c,intentKey,stored);
    require_(!stopped_(c),'RELAY_STOPPED');
    const actual=post_(c,agent,t,text,token,n);
    const outcome=makeOutcome_(c,b,n,id,stored,actual);
    bindCommit_(c,outKey,immutableWrite_(c.results,outName,outcome));
    // Only one attempt per tick, including errors.
    return 1;
  }
  return 0;
}
function makeOutcome_(c,b,n,id,i,actual) {
  const o=Object.assign(deliveryBase_(c,b,n,id),{record_type:'delivery_outcome',event_id:id+':outcome:'+n,previous_event_id:i.data.event_id,
    intent_file_id:i.id,status:actual.status,chat_id:null,topic_id:null,message_id:null,reply_to_message_id:null,
    sender_bot_id:null,sender_bot_username:null,sent_at:null,error_code:actual.error_code||null,next_review_at:actual.status==='delivered'?null:(actual.next_review_at||future_(86400))},actual);
  return validate_(c,o,'delivery_outcome');
}
function pollResults(agentFilter) {
  if(Array.isArray(agentFilter)&&!agentFilter.length)return 0;
  const p=PropertiesService.getScriptProperties();
  if(mode_(p)!=='active')return 0;
  const c=config_(p);
  return withLock_(()=>{
    if(stopped_(c))return 0;
    const files=c.results.getFiles();let attempted=0;
    const pattern=new RegExp('^'+TASK_RE+'\\.v[0-9]{4}\\.a[0-9]{4}\\.e[0-9]{4}\\.result\\.json$');
    while(files.hasNext()&&attempted<MAX_RESULTS){
      const f=files.next();if(!pattern.test(f.getName()))continue;
      try {
        const r=fileRead_(f,c.results,f.getName());
        if(agentFilter&&(Array.isArray(agentFilter)?!agentFilter.includes(r.data.assignee_agent_id):r.data.assignee_agent_id!==agentFilter))continue;
        const b=verifyResult_(c,r);
        if(!b.notRequired)attempted+=deliver_(c,b);
      }catch(err){
        // Do not emit payloads/credentials. Each invalid order is quarantined logically;
        // no file relocation, deletion, fabricated ack or retry.
        const code=err&&typeof err.message==='string'&&/^[A-Z][A-Z0-9_]{1,79}$/.test(err.message)?err.message:'RELAY_OPERATION_FAILED';
        console.warn('Relay held result:',f.getName(),code);
      }
    }
    return attempted;
  });
}
/** Manual read-only verification helper; separate from the scheduled polling entry. */
function verifyBotIdentity(agent) {
  return verifyBotIdentityFor_(config_(PropertiesService.getScriptProperties()),agent);
}
function verifyBotIdentityFor_(c,agent) {
  require_(AGENTS.includes(agent)&&c.agents[agent],'INVALID_AGENT');
  // Explicit manual verification may precede activation, even while STOP is set.
  // No registry, offset or property writes.
  const token=requiredProp_(c.p,'BOT_TOKEN_'+agent.toUpperCase()),expected=c.agents[agent].record.telegram||{};
  const observed=inspectToken_(token),observedId=observed.id,observedUsername=observed.username;
  const hasBinding=str_(expected.bot_user_id)||str_(expected.bot_username);
  const match=hasBinding?observedId===expected.bot_user_id&&observedUsername===expected.bot_username:null;
  return {agent_id:agent,observed_bot_user_id:observedId,observed_bot_username:observedUsername,match,verified:match===true};
}
/** Run by hand in the editor: public getMe observations only; no config writes. */
function verifyAllBotIdentities() {
  const c=config_(PropertiesService.getScriptProperties()),summary=[];
  for(const agent of AGENTS){
    try{summary.push(verifyBotIdentityFor_(c,agent));}
    catch(e){summary.push({agent_id:agent,verified:false,error_code:safeCode_(e,'BOT_VERIFICATION_FAILED')});}
  }
  console.log('Bot identity observations:',JSON.stringify(summary));
  return summary;
}
function safeCode_(err,fallback) {
  return err&&typeof err.message==='string'&&/^[A-Z][A-Z0-9_]{1,79}$/.test(err.message)?err.message:fallback;
}
function menuCommands_(list) {
  require_(Array.isArray(list)&&list.length<=100,'INVALID_MENU_COMMANDS');
  const seen=new Set();
  return list.map(x=>{
    require_(x&&typeof x.command==='string'&&/^[a-z0-9_]{1,32}$/.test(x.command)&&
      typeof x.description==='string'&&Array.from(x.description).length>=1&&Array.from(x.description).length<=256&&!seen.has(x.command),'INVALID_MENU_COMMANDS');
    seen.add(x.command);return {command:x.command,description:x.description};
  });
}
function syncCommandsFor_(c,agent,scope) {
  require_(!stopped_(c)&&activeAgent_(c,agent),'RELAY_STOPPED_OR_INACTIVE');
  require_(!pollHoldActive_(c,agent)&&!pollBackoffActive_(c,agent),'POLL_HELD_OR_BACKOFF');
  const token=requiredProp_(c.p,'BOT_TOKEN_'+agent.toUpperCase()),expected=c.agents[agent].record.telegram;
  const me=pollApi_(c,agent,token,'getMe');
  require_(me&&me.is_bot===true&&idFrom_(me.id)===expected.bot_user_id&&me.username===expected.bot_username,'BOT_IDENTITY_MISMATCH');
  const webhook=pollApi_(c,agent,token,'getWebhookInfo');
  require_(webhook&&webhook.url==='','WEBHOOK_ACTIVE_OR_UNVERIFIED');
  const options={scope,language_code:''};
  const before=menuCommands_(pollApi_(c,agent,token,'getMyCommands',options));
  const tags=GROUP_COMMANDS.map(({command,description})=>({command,description}));
  const names=new Set(tags.map(x=>x.command));
  const desired=menuCommands_(before.filter(x=>!names.has(x.command)).concat(tags));
  if(JSON.stringify(before)===JSON.stringify(desired))return {status:'unchanged',commands:desired.map(x=>x.command)};
  // Manual-only, narrowly scoped mutation; no default/global menu is touched.
  const ok=pollApi_(c,agent,token,'setMyCommands',Object.assign({},options,{commands:desired}));
  require_(ok===true,'MENU_SYNC_REJECTED');
  const after=menuCommands_(pollApi_(c,agent,token,'getMyCommands',options));
  require_(JSON.stringify(after)===JSON.stringify(desired),'MENU_SYNC_READBACK_MISMATCH');
  return {status:'synced',commands:after.map(x=>x.command)};
}
/** Optional editor action after separate cutover approval; never invoked by a trigger. */
function syncBotCommands() {
  const p=PropertiesService.getScriptProperties();
  require_(mode_(p)==='active','RELAY_NOT_ACTIVE');
  return withLock_(()=>{
    const c=config_(p),summary={};
    require_(!stopped_(c),'RELAY_STOPPED');
    const chat=Number(c.chat),owner=Number(c.owner);
    require_(Number.isSafeInteger(chat)&&chat<0&&Number.isSafeInteger(owner)&&owner>0,'MENU_GROUP_SCOPE_INVALID');
    const scope={type:'chat_member',chat_id:chat,user_id:owner};
    for(const agent of AGENTS){
      if(stopped_(c))break;
      if(!activeAgent_(c,agent))continue;
      try{summary[agent]=syncCommandsFor_(c,agent,scope);}
      catch(e){summary[agent]={status:'held',error_code:safeCode_(e,'MENU_SYNC_FAILED')};}
    }
    console.log('Menu synchronization:',JSON.stringify(summary));
    return summary;
  });
}
