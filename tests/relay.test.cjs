'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {harness, response, sha} = require('./gas-harness.cjs');
const schema = require('./protocol.fixture.json');
const agents = ['muse','grokbot','doradot','duet','claude','openbot'];
const chat = -1001234000, owner = 1234000, topic = 42, origin = 73;
function fixture(change = () => {}, extras = {}) {
  const r = harness({RELAY_MODE:'active',RELAY_ENVIRONMENT:'fixture',OWNER_USER_ID:String(owner),
    ALLOWED_CHAT_ID:String(chat),ALLOWED_TOPIC_IDS:String(topic),QUEUE_ROOT_ID:'queue',
    RELAY_CONTROL_FOLDER_ID:'control',WEB_APP_URL:'https://relay.invalid/exec',...extras});
  const root=r.folder('council','AgentCouncil',r.folders.get('root')), q=r.folder('queue','queue',root), inbox=r.folder('inbox','inbox',q);
  r.results=r.folder('results','results',q); r.control=r.folder('control','control',root);
  const registry = {record_type:'registry',schema_version:'1.0',registry_version:1,routing_epoch:1,
    activation_status:'active',approved_at:'2026-12-24T00:00:00Z',activated_at:'2026-12-24T00:00:00Z',
    maintainer_agent_id:'muse',transport:{preferred:'gas',is_agent:false,activation_status:'active',worker_wake_verified:true},
    legacy_routes:[],agents:agents.map((id,i)=>{
      r.folder('inbox-'+id,id,inbox);
      r.props['BOT_TOKEN_'+id.toUpperCase()] = 'MOCK_'+id;
      r.props['WEBHOOK_SECRET_'+id.toUpperCase()] = 'mock-secret-'+id;
      return {agent_id:id,agent_group:i<4?'assistant_agent':'paid_cli',inbox_folder_id:'inbox-'+id,inbox_path:'queue/inbox/'+id+'/',routing_enabled:true,routing_epoch:1,
        telegram:{bot_username:'fixture_'+id+'_bot',bot_user_id:String(10000+i),sender_binding:'own_bot_only',
          verification_status:'verified',verification_evidence_ref:'synthetic-review-'+id}};
    })};
  change(registry,r);
  r.registry=registry;
  r.props.AGENT_REGISTRY_FILE_ID=r.control.createFile('registry.json',JSON.stringify(registry)).id;
  r.props.PROTOCOL_SCHEMA_FILE_ID=r.control.createFile('protocol.json',JSON.stringify(schema)).id;
  r.props.AGENT_REGISTRY_SHA256=sha(JSON.stringify(registry)); r.props.PROTOCOL_SCHEMA_SHA256=sha(JSON.stringify(schema));
  r.props.RELAY_REGISTRY_VERSION="1"; r.props.RELAY_ROUTING_EPOCH="1";
  r.makeUpdate=(bot='muse',text='/ask@fixture_'+bot+'_bot synthetic request',msg={},update_id=6001)=>({
    update_id,message:{date:Math.floor(Date.parse('2026-12-25T00:00:00Z')/1000),chat:{id:chat},
    from:{id:owner,is_bot:false},message_id:origin,message_thread_id:topic,text,...msg}});
  r.post=(bot,text,msg)=>r.call('intake_',r.call('config_',r.store),bot||'muse',r.makeUpdate(bot,text,msg));
  return r;
}
const orders = r => r.records('order');
for (const bot of agents) test('inbound durable own route: '+bot,()=>{
  const r=fixture(); assert.equal(r.post(bot),'ok'); assert.equal(orders(r).length,1);
  assert.equal(orders(r)[0].data.assignee_agent_id,bot);
  assert.equal(orders(r)[0].data.task_id,'TG-'+sha(JSON.stringify(['telegram','fixture',String(chat),String(origin),bot])));
  assert.equal(orders(r)[0].file.parent.id,'inbox-'+bot);
  assert.equal(r.sends.length,0);
});
test('missing/unverified bot, wrong route and sender/chat/topic rejected',()=>{
  const invalid=fixture(reg=>{reg.agents[1].telegram.verification_status='unverified';});
  assert.throws(()=>invalid.post('grokbot'), /UNVERIFIED_BOT_BINDING/);
  assert.equal(orders(invalid).length,0);
  const r=fixture();
  for (const [bot,body,msg,params] of [
    ['absent'],['muse','/ask@fixture_doradot_bot synthetic request'],
    ['muse',undefined,{from:{id:987654,is_bot:false}}],['muse',undefined,{chat:{id:-9988}}],
    ['muse',undefined,{message_thread_id:999}],
  ]) assert.notEqual(r.post(bot,body,msg,params),'ok');
  assert.equal(orders(r).length,0); assert.equal(r.sends.length,0);
});
test('duplicate verified bot identity fails closed',()=>{
  const r=fixture(reg=>{reg.agents[1].telegram.bot_user_id=reg.agents[0].telegram.bot_user_id;});
  try { assert.notEqual(r.post(),'ok'); } catch (err) {assert.ok(!(err instanceof assert.AssertionError),String(err));}
  assert.equal(orders(r).length,0); assert.equal(r.sends.length,0);
});
test('status never manufactures a worker result',()=>{
  const r=fixture();
  r.post('openbot','/status');
  assert.equal(r.results.getFiles().hasNext(),false);
  assert.equal(r.sends.length,0);
  assert.equal(orders(r).length,1);
  assert.equal(orders(r)[0].data.assignee_agent_id,'openbot');
});
test('fanout survives lost create response and repeated update without duplicate order',()=>{
  const r=fixture(); let fault=true;
  r.onCreate=f=>{if(f.id==='inbox-duet' && fault){fault=false;return 'lost-response';}};
  assert.throws(()=>r.post('muse','/tagall synthetic request'));
  assert.ok(orders(r).some(x=>x.data.assignee_agent_id==='duet'));
  assert.equal(r.post('muse','/tagall synthetic request'),'ok');
  assert.equal(r.post('muse','/tagall synthetic request'),'ok');
  assert.deepEqual(orders(r).map(x=>x.data.assignee_agent_id).sort(),[...agents].sort());
});
for(const outcome of ['missing','partial']) test('incomplete create throws instead of fake ok: '+outcome,()=>{
  const r=fixture(); r.onCreate=f=>f.id==='inbox-muse'?outcome:undefined;
  assert.throws(()=>r.post()); assert.equal(r.sends.length,0);
});
test('disabled mode avoids inbound and outbound effects',()=>{
  const r=fixture(undefined,{RELAY_MODE:'disabled'});
  r.call('pollUpdates'); r.call('pollResults'); assert.equal(orders(r).length,0);
  assert.equal(r.sends.length,0);
});
test('legacy result is not replayed',()=>{
  const r=fixture(); r.results.createFile('TG-73-muse.result.md','# synthetic\nStatus: done');
  r.call('pollResults'); assert.equal(r.sends.length,0);
});

function ready(agent='muse') {
  const r=fixture();
  assert.equal(r.post(agent),'ok');
  assert.equal(orders(r).length,1);
  const {data:order,file}=orders(r)[0];
  const {schema_version,registry_version,routing_epoch,task_id,task_version,assignee_agent_id}=order;
  const core={schema_version,registry_version,routing_epoch,task_id,task_version,assignee_agent_id};
  const common={...core,attempt_no:1,order_file_id:file.id,actor_agent_id:agent,created_at:'2026-12-25T00:00:00Z'};
  function write(rec) {
    const proof=r.control.createFile('proof-'+rec.record_type+'.json','{}');
    const artifact=r.results.createFile(task_id+'.v0001.a0001.e'+String(rec.event_no).padStart(4,'0')+'.'+rec.record_type+'.json',
      JSON.stringify({...rec,identity_evidence_ref:proof.id}));
    proof.setContent(JSON.stringify({record_type:'verified_identity_receipt',...core,environment:'fixture',
      actor_agent_id:agent,event_id:rec.event_id,artifact_file_id:artifact.id,artifact_sha256:sha(artifact.content),
      approved_by_owner_user_id:String(owner)}));
    r.props['VERIFIED_RECEIPT_'+sha(rec.event_id)]=JSON.stringify({file_id:proof.id,sha256:sha(proof.content)});
    return {artifact,proof};
  }
  const aid=task_id+'-ack';
  r.ack=write({...common,event_no:1,event_id:aid,previous_event_id:null,record_type:'ack',status:'acked',
    received_at:common.created_at,expected_result_at:null,next_check_at:null});
  r.result=write({...common,event_no:2,event_id:task_id+'-result',previous_event_id:aid,record_type:'result',status:'done',
    ack_file_id:r.ack.artifact.id,summary:'Synthetic result only',artifact_refs:[],evidence_refs:[{file_id:file.id,label:'fixture order',version:'1',sha256:sha(file.content)}],
    acceptance_results:[{criterion:'synthetic check',status:'pass',evidence_ref:'synthetic fixture'}],
    independent_verification:'pass',reviewer_evidence_ref:'synthetic reviewer',unverified_items:[],
    error_code:null,blocked_step:null,waiting_for:null,next_review_at:null,recovery_state:null});
  r.receipt=(change={})=>({ok:true,result:{message_id:177,date:1798156800,chat:{id:chat},message_thread_id:topic,
    from:{id:Number(r.registry.agents.find(a=>a.agent_id===agent).telegram.bot_user_id),is_bot:true,username:'fixture_'+agent+'_bot'},
    reply_to_message:{message_id:origin,chat:{id:chat},message_thread_id:topic},...change}});
  r.fetch=()=>response(200,r.receipt());
  return r;
}
for(const agent of agents) test('only own sender; intent before send; actual Telegram receipt: '+agent,()=>{
  const r=ready(agent);
  r.fetch=call=>{
    assert.match(call.url,new RegExp('/botMOCK_'+agent+'/sendMessage$'));
    assert.equal(r.identityCalls.length,1);
    assert.match(r.identityCalls[0].url,new RegExp('/botMOCK_'+agent+'/getMe$'));
    assert.ok(call.events.some(e=>e.type==='create' && e.name.endsWith('.delivery-intent.json')));
    assert.equal(String(call.payload.chat_id),String(chat));
    assert.equal(String(call.payload.reply_parameters?.message_id ?? call.payload.reply_to_message_id),String(origin));
    assert.notEqual(call.payload.reply_parameters?.allow_sending_without_reply,true);
    assert.ok(call.payload.text.includes(orders(r)[0].data.task_id));
    assert.ok(!call.payload.text.includes('Synthetic result only'));
    return response(200,r.receipt());
  };
  r.call('pollResults'); r.call('pollResults');
  assert.equal(r.sends.length,1);
  const outcome=r.records('delivery_outcome').at(-1)?.data;
  assert.equal(outcome?.status,'delivered'); assert.equal(String(outcome?.message_id),'177');
  assert.equal(outcome.delivery_id,sha(JSON.stringify([orders(r)[0].data.task_id,'1',r.result.artifact.id,String(chat),String(topic),String(origin)])));
});
function repin(r) { const p=r.result.proof; r.props['VERIFIED_RECEIPT_'+sha(JSON.parse(r.result.artifact.content).event_id)]=JSON.stringify({file_id:p.id,sha256:sha(p.content)}); }
for(const [label,change] of Object.entries({
  schema: r=>r.result.artifact.setContent('{}'),
  wrong_hash:r=>{r.result.proof.setContent(r.result.proof.content.replace(sha(r.result.artifact.content),'0'.repeat(64))); repin(r);},
  tampered_receipt:r=>r.result.proof.setContent(r.result.proof.content+' '),
  wrong_parent:r=>{r.result.proof.parent=r.folder('outside');},
  wrong_owner:r=>{const x=JSON.parse(r.result.proof.content); x.approved_by_owner_user_id='7';r.result.proof.setContent(JSON.stringify(x));repin(r);},
  identity_mismatch:r=>{const x=JSON.parse(r.result.proof.content); x.actor_agent_id='duet';r.result.proof.setContent(JSON.stringify(x));repin(r);},
  unpinned:r=>{delete r.props['VERIFIED_RECEIPT_'+sha(JSON.parse(r.result.artifact.content).event_id)];},
  STOP:r=>{r.control.createFile('STOP','stop');},
})) test('invalid delivery evidence fails closed: '+label,()=>{
  const r=ready(); change(r); try {r.call('pollResults');} catch {}
  assert.equal(r.sends.length,0);
});
for (const [label, answer] of Object.entries({
  timeout:()=>{throw new Error('simulated timeout');},
  wrong_sender:r=>response(200,r.receipt({from:{id:999,is_bot:true,username:'other_bot'}})),
  wrong_reply:r=>response(200,r.receipt({reply_to_message:{message_id:987,chat:{id:chat}}})),
})) test('ambiguous delivery blocks automatic resend: '+label,()=>{
  const r=ready(); r.fetch=()=>answer(r); r.call('pollResults'); r.advance(86_400_000); r.call('pollResults');
  assert.equal(r.sends.length,1);
  assert.equal(r.records('delivery_outcome').at(-1)?.data.status,'unknown');
});
test('explicit 429 honors retry_after and retry budget',()=>{
  const r=ready(); r.fetch=()=>response(429,{ok:false,error_code:429,parameters:{retry_after:60}});
  r.call('pollResults'); assert.equal(r.sends.length,1);
  r.call('pollResults'); assert.equal(r.sends.length,1);
  r.advance(61_000);r.call('pollResults'); assert.equal(r.sends.length,2);
  r.advance(61_000);r.call('pollResults'); assert.equal(r.sends.length,2,'second retry must wait at least five minutes');
  r.advance(240_000);r.call('pollResults'); assert.equal(r.sends.length,3);
  for(let i=0;i<8;i++){r.advance(86_400_000);r.call('pollResults');}
  assert.ok(r.sends.length>=2 && r.sends.length<=3,'retry budget must be bounded');
});
test('script STOP blocks inbound and existing valid outbound artifact',()=>{
  const r=ready();
  r.props.RELAY_STOP='true';
  assert.throws(()=>r.post('muse','/ask@fixture_muse_bot stopped',{message_id:74}));
  r.call('pollResults'); assert.equal(orders(r).length,1); assert.equal(r.sends.length,0);
});
test('a partial durable delivery intent never authorizes its send',()=>{
  const r=ready();r.onCreate=(f,n)=>n.endsWith('.delivery-intent.json')?'partial':undefined;
  for(let i=0;i<2;i++) {try{r.call('pollResults');}catch{}}
  assert.equal(r.sends.length,0);
});
test('mismatching integrity pins reject before any inbound commit',()=>{
  for(const key of ['AGENT_REGISTRY_SHA256','PROTOCOL_SCHEMA_SHA256','RELAY_REGISTRY_VERSION','RELAY_ROUTING_EPOCH']) {
    const r=fixture();r.props[key]='2';
    assert.throws(()=>r.post());assert.equal(orders(r).length,0);assert.equal(r.sends.length,0);
  }
});
test('missing dedicated sender token never falls back',()=>{
  const r=ready('duet');delete r.props.BOT_TOKEN_DUET;
  try { r.call('pollResults'); } catch {}
  assert.equal(r.sends.length,0);assert.equal(r.records('delivery_intent').length,0);
});
test('shadow mode does not acknowledge valid webhook or attempt existing result',()=>{
  const r=ready();r.props.RELAY_MODE='shadow';
  r.call('pollUpdates');
  r.call('pollResults');assert.equal(orders(r).length,1);assert.equal(r.sends.length,0);
});
test('intent persisted without known outcome must not cause a retry',()=>{
  const r=ready();r.onCreate=(f,n)=>n.endsWith('.delivery-outcome.json')?'missing':undefined;
  r.call('pollResults');assert.equal(r.sends.length,1);
  assert.equal(r.records('delivery_outcome').length,0);
  r.onCreate=undefined;r.advance(86400000);r.call('pollResults');
  assert.equal(r.sends.length,1);assert.equal(r.records('delivery_outcome').at(-1)?.data.status,'unknown');
});
for(const [label, property] of [['token','BOT_TOKEN_']]) test('duplicate dedicated '+label+' is invalid configuration',()=>{
  const r=fixture();
  r.props[property+'DUET']=r.props[property+'MUSE'];
  assert.throws(()=>r.post());assert.equal(orders(r).length,0);assert.equal(r.sends.length,0);
});

test('swapped unique credentials cannot send under wrong bot identity',()=>{
  const r=ready('muse');
  [r.props.BOT_TOKEN_MUSE,r.props.BOT_TOKEN_DUET]=[r.props.BOT_TOKEN_DUET,r.props.BOT_TOKEN_MUSE];
  try {r.call('pollResults');} catch {}
  assert.equal(r.identityCalls.length,1);assert.match(r.identityCalls[0].url,/botMOCK_duet\/getMe$/);
  assert.equal(r.sends.length,0);assert.equal(r.records('delivery_intent').length,0);
});
test('preactivation ingress never commits an order',()=>{
  const r=fixture();assert.equal(r.post('muse',undefined,{date:Math.floor(Date.parse('2026-12-23T00:00:00Z')/1000)}),'stale');
  const records=[...r.files.values()].filter(f=>f.name.startsWith('stale-ingress-'));
  assert.equal(records.length,1);assert.ok(!records[0].content.includes('synthetic request'));
  assert.equal(orders(r).length,0);assert.equal(r.calls.length,0);
});
test('forwarded or automatic-forward ingress never commits an order',()=>{
  const r=fixture();for(const msg of [{forward_origin:{type:'user'}},{is_automatic_forward:true},{via_bot:{id:999,is_bot:true}}]){
    assert.notEqual(r.post('muse',undefined,msg),'ok');
  }
  assert.equal(orders(r).length,0);assert.equal(r.calls.length,0);
});
test('explicit preactivation bot identity check is read-only',()=>{
  const r=fixture(reg=>{reg.activation_status='proposed_not_activated';reg.activated_at=null;reg.transport.activation_status='proposed_not_activated';reg.transport.worker_wake_verified=false;},{RELAY_MODE:'shadow'});
  const existing=r.events.length;
  const answer=r.call('verifyBotIdentity','muse');
  assert.equal(answer.observed_bot_user_id,'10000');
  assert.equal(answer.observed_bot_username,'fixture_muse_bot');
  assert.equal(answer.match,true);
  assert.equal(r.identityCalls.length,1);assert.equal(r.sends.length,0);assert.equal(r.events.length,existing);
});

const agentOf=c=>/^https:\/\/api\.telegram\.org\/botMOCK_([a-z]+)\//.exec(c.url)?.[1];
const offset=(r,agent='muse')=>JSON.parse(r.props['POLL_OFFSET_'+agent.toUpperCase()]||'null');
const getBatch=(r,updates)=>{r.updateFetch=c=>response(200,{ok:true,result:updates(agentOf(c),c)||[]});};
const poll=r=>r.call('pollUpdates');
function assertOffset(r,agent,next) {
  const state=offset(r,agent); assert.ok(state,'missing committed cursor '+agent);
  assert.equal(state.next_offset,next);assert.equal(state.agent_id,agent);
  assert.equal(state.environment,'fixture');assert.equal(state.registry_version,1);assert.equal(state.routing_epoch,1);
  assert.equal(String(state.bot_user_id),String(10000+agents.indexOf(agent)));
  const file=r.files.get(state.receipt_file_id);assert.ok(file);assert.equal(file.parent.id,'control');assert.equal(state.receipt_sha256,sha(file.content));
  const record=JSON.parse(file.content);assert.equal(record.record_type,'poll_ingress_receipt');return record;
}
test('poller independently verifies and reads all six bots, exact options and committed cursor',()=>{
  const r=fixture();
  getBatch(r,(agent,c)=>c.payload.offset===0?[r.makeUpdate(agent,undefined,{message_id:origin+agents.indexOf(agent)},6001+agents.indexOf(agent))]:[]);
  poll(r);
  assert.equal(r.updates.length,6);assert.equal(r.identityCalls.length,6);
  for(const agent of agents) {
    const idx=agents.indexOf(agent), call=r.updates.find(c=>agentOf(c)===agent);
    assert.equal(call.method.toLowerCase(),'post');assert.deepEqual(call.payload,{offset:0,limit:10,timeout:0,allowed_updates:['message']});
    assert.equal(assertOffset(r,agent,6002+idx).disposition,'ok');
    const order=orders(r).find(x=>x.data.assignee_agent_id===agent);assert.ok(order);
    assert.equal(order.file.parent.id,'inbox-'+agent);
  }
  assert.equal(orders(r).length,6);
  poll(r);assert.equal(r.updates.length,12);assert.equal(orders(r).length,6);
  for(const agent of agents) assert.equal(r.updates.filter(c=>agentOf(c)===agent)[1].payload.offset,6002+agents.indexOf(agent));
});
test('fanout durability before cursor and receipt; failed lower update prevents advancing past it',()=>{
  const r=fixture();
  const batch=[r.makeUpdate('muse','/tagall first synthetic',{message_id:101},20),r.makeUpdate('muse',undefined,{message_id:102},21)];
  getBatch(r,(a,c)=>a==='muse'?batch.filter(x=>x.update_id>=c.payload.offset):[]);
  let fail=true;r.onCreate=f=>{if(f.id==='inbox-duet'&&fail){fail=false;return 'lost-response';}};
  poll(r);assert.equal(offset(r),null);
  assert.ok(orders(r).some(x=>x.data.assignee_agent_id==='duet'));
  assert.ok(!orders(r).some(x=>x.data.source.message_id==='102'));
  poll(r);assert.equal(assertOffset(r,'muse',22).disposition,'ok');
  assert.equal(orders(r).filter(x=>x.data.source.message_id==='101').length,6);
  assert.equal(orders(r).filter(x=>x.data.source.message_id==='102').length,1);
});
for(const behavior of ['missing','partial']) test('failed receipt write cannot advance cursor: '+behavior,()=>{
  const r=fixture();getBatch(r,a=>a==='muse'?[r.makeUpdate()]:[]);
  r.onCreate=(f,n,s)=>{try{if(JSON.parse(s).record_type==='poll_ingress_receipt')return behavior;}catch{}};
  poll(r);assert.equal(offset(r),null);assert.equal(orders(r).length,1);
  assert.equal(r.updates.find(c=>agentOf(c)==='muse').payload.offset,0);
});
test('duplicate from second poll creates no repeated executable order',()=>{
  const r=fixture();getBatch(r,a=>a==='muse'?[r.makeUpdate()]:[]);
  poll(r);const old=offset(r);poll(r);assert.equal(orders(r).length,1);
  assert.equal(offset(r).next_offset,old.next_offset);
});
test('ignored untrusted and old stale updates advance only with minimal evidence',()=>{
  const r=fixture();getBatch(r,a=>a==='muse'?[r.makeUpdate('muse','private untrusted content',{from:{id:987654,is_bot:false}},11),r.makeUpdate('muse','/ask@fixture_muse_bot stale private content',{date:Math.floor(Date.parse('2026-12-23T00:00:00Z')/1000)},12)]:[]);
  poll(r);assert.equal(orders(r).length,0);assert.equal(assertOffset(r,'muse',13).disposition,'stale');
  const records=r.records('poll_ingress_receipt');assert.deepEqual(records.map(x=>x.data.disposition).sort(),['ignored','stale']);
  assert.ok(![...r.files.values()].some(f=>f.content.includes('private content')||f.content.includes('private untrusted')));
});
for(const kind of ['missing','tamper','wrong scope']) test('invalid prior offset fails closed: '+kind,()=>{
  const r=fixture();getBatch(r,a=>a==='muse'?[r.makeUpdate()]:[]);
  poll(r);const old=offset(r);assert.ok(old);
  if(kind==='missing')r.files.delete(old.receipt_file_id);
  if(kind==='tamper')r.files.get(old.receipt_file_id).content+=' ';
  if(kind==='wrong scope')r.props.POLL_OFFSET_MUSE=JSON.stringify({...old,routing_epoch:7});
  r.calls.length=0;poll(r);assert.ok(!r.updates.some(c=>agentOf(c)==='muse'));
  assert.ok(r.updates.some(c=>agentOf(c)==='duet'));
});
test('five-day inactive cursor resets only to offset zero',()=>{
  const r=fixture();getBatch(r,(a,c)=>a==='muse'&&c.payload.offset===0?[r.makeUpdate()]:[]);
  poll(r);assertOffset(r,'muse',6002);
  r.advance(5*86400000+1000);r.calls.length=0;getBatch(r,()=>[]);
  poll(r);assert.equal(r.updates.find(c=>agentOf(c)==='muse').payload.offset,0);
});
test('concurrent lock contention causes no poll API calls or commits',()=>{
  const r=fixture();r.setLocked(true);
  try{poll(r);}catch{}
  assert.equal(r.calls.length,0);assert.equal(orders(r).length,0);
});
for(const batch of [[{update_id:2},{update_id:1}],[{update_id:1},{update_id:1}],[{update_id:0}],[{update_id:9007199254740992}],{},[{update_id:'3'}]]) test('malformed or unordered batch fails closed: '+JSON.stringify(batch),()=>{
  const r=fixture();getBatch(r,a=>a==='muse'?batch:[]);
  // Explicit non-array object retained; no side effects should occur.
  poll(r);assert.equal(offset(r),null);assert.equal(orders(r).length,0);
});
test('active webhook skips getUpdates for that bot, other agents continue',()=>{
  const r=fixture();r.webhookFetch=c=>response(200,{ok:true,result:{url:agentOf(c)==='muse'?'https://fixture.invalid/webhook':''}});
  poll(r);assert.ok(!r.updates.some(c=>agentOf(c)==='muse'));assert.equal(offset(r),null);
  assert.ok(r.updates.some(c=>agentOf(c)==='doradot'));
});
for(const failure of ['409','transport','malformed']) test('poll failure no cursor advance, others continue: '+failure,()=>{
  const r=fixture();r.updateFetch=c=>{
    if(agentOf(c)==='muse'){
      if(failure==='transport')throw Error('mock timeout');
      if(failure==='409')return response(409,{ok:false,error_code:409});
      return response(200,{ok:true,result:{}});
    }
    return response(200,{ok:true,result:agentOf(c)==='duet'?[r.makeUpdate('duet')]:[]});
  };
  poll(r);assert.equal(offset(r),null);assertOffset(r,'duet',6002);
});
test('429 cooldown prevents getUpdates before retry_after, does not block independent bot',()=>{
  const r=fixture();r.updateFetch=c=>agentOf(c)==='muse'?response(429,{ok:false,error_code:429,parameters:{retry_after:120}}):response(200,{ok:true,result:[]});
  poll(r);assert.equal(offset(r),null);r.calls.length=0;r.advance(60_000);poll(r);
  assert.ok(!r.updates.some(c=>agentOf(c)==='muse'));assert.ok(r.updates.some(c=>agentOf(c)==='duet'));
  r.advance(61_000);r.calls.length=0;poll(r);assert.ok(r.updates.some(c=>agentOf(c)==='muse'));
});
for(const flag of ['disabled','shadow','STOP','PAUSE']) test('poller no API in '+flag,()=>{
  const r=fixture();
  if(flag==='disabled'||flag==='shadow')r.props.RELAY_MODE=flag;else r.control.createFile(flag,'stop');
  poll(r);assert.equal(r.calls.length,0);assert.equal(orders(r).length,0);
});
test('old public webhook/get endpoints cannot ingest; setupWebhooks absent',()=>{
  const r=fixture();for(const fn of ['doPost','doGet'])assert.throws(()=>r.call(fn,{parameter:{action:'flush'}}),/POLLING_ONLY/);
  assert.throws(()=>r.call('setupWebhooks','muse'));assert.equal(r.calls.length,0);assert.equal(orders(r).length,0);
});
test('poll token swap rejects before getUpdates, other valid bots continue',()=>{
  const r=fixture();[r.props.BOT_TOKEN_MUSE,r.props.BOT_TOKEN_DUET]=[r.props.BOT_TOKEN_DUET,r.props.BOT_TOKEN_MUSE];
  poll(r);assert.ok(!r.updates.some(c=>['muse','duet'].includes(agentOf(c))));assert.ok(r.updates.some(c=>agentOf(c)==='claude'));assert.equal(orders(r).length,0);
});

// Model server acknowledgement: only a *later* request offset removes a queued update.
function mockTelegramQueue(r, agent, initial) {
  let pending=initial.slice();
  const acked=[];
  r.updateFetch=c=>{
    if(agentOf(c)!==agent)return response(200,{ok:true,result:[]});
    const n=c.payload.offset;
    for(const u of pending.filter(u=>u.update_id<n))acked.push(u.update_id);
    pending=pending.filter(u=>u.update_id>=n);
    return response(200,{ok:true,result:pending.slice(0,c.payload.limit)});
  };
  return {acked, replace:updates=>{pending=updates.slice();}, pending:()=>pending.map(u=>u.update_id)};
}
test('generation reset permits same Telegram update ID with different disposition and new origin',()=>{
  const r=fixture();
  const server=mockTelegramQueue(r,'muse',[r.makeUpdate('muse','private ignored',{from:{id:999}},77)]);
  poll(r);
  const first=assertOffset(r,'muse',78);assert.equal(first.disposition,'ignored');
  const old=offset(r);assert.equal(orders(r).length,0);
  poll(r);assert.deepEqual(server.acked,[77]);
  r.advance(5*86400000+1000);
  server.replace([r.makeUpdate('muse',undefined,{message_id:109,date:Math.floor(Date.parse('2026-12-30T00:00:01Z')/1000)},77)]);
  poll(r);const next=assertOffset(r,'muse',78);
  assert.equal(next.disposition,'ok');assert.notEqual(next.generation,first.generation);
  assert.notEqual(offset(r).receipt_file_id,old.receipt_file_id);assert.equal(orders(r).length,1);
  poll(r);assert.deepEqual(server.acked,[77,77]);assert.equal(orders(r).length,1);
});
for(const fault of ['receipt lost response','cursor property throws']) test('reset generation remains deterministic across '+fault,()=>{
  const r=fixture();
  const server=mockTelegramQueue(r,'muse',[r.makeUpdate('muse',undefined,{message_id:110},88)]);
  poll(r);poll(r);assert.deepEqual(server.acked,[88]);
  const old=offset(r);r.advance(5*86400000+2000);
  server.replace([r.makeUpdate('muse',undefined,{message_id:111,date:Math.floor(Date.parse('2026-12-30T00:00:02Z')/1000)},88)]);
  if(fault==='receipt lost response')r.onCreate=(f,n,s)=>{
    if(n.startsWith('poll-ingress-'))return 'lost-response';
  };
  else r.onSet=k=>{if(k==='POLL_OFFSET_MUSE')throw Error('mock property write failed');};
  poll(r);assert.deepEqual(offset(r),old);
  assert.deepEqual(server.pending(),[88]);assert.equal(orders(r).length,2);
  const afterFailure=r.records('poll_ingress_receipt').find(x=>x.data.generation!==old.generation);
  assert.ok(afterFailure);assert.notEqual(afterFailure.data.generation,old.generation);
  r.onCreate=undefined;r.onSet=undefined;
  poll(r);assertOffset(r,'muse',89);assert.equal(offset(r).receipt_file_id,afterFailure.file.id);
  assert.equal(r.records('poll_ingress_receipt').length,2);assert.deepEqual(server.pending(),[88]);
  poll(r);assert.deepEqual(server.pending(),[]);assert.deepEqual(server.acked,[88,88]);
});
for(const condition of ['409','webhook']) test('persistent poll hold '+condition+' suppresses affected outbound and intake after condition clears',()=>{
  const r=ready('muse');
  if(condition==='409')r.updateFetch=c=>agentOf(c)==='muse'?response(409,{ok:false,error_code:409}):response(200,{ok:true,result:[]});
  else r.webhookFetch=c=>response(200,{ok:true,result:{url:agentOf(c)==='muse'?'https://fixture.invalid/live':''}});
  poll(r);const hold=JSON.parse(r.props.POLL_HOLD_MUSE);
  assert.equal(hold.reason,condition==='409'?'POLL_CONFLICT':'WEBHOOK_ACTIVE_OR_UNVERIFIED');assert.equal(hold.agent_id,'muse');
  r.updateFetch=undefined;r.webhookFetch=undefined;r.advance(86400000);
  r.calls.length=0;poll(r);r.call('pollResults');
  assert.ok(r.calls.every(c=>agentOf(c)!=='muse'));assert.equal(r.records('delivery_intent').length,0);
  assert.ok(r.updates.some(c=>agentOf(c)==='duet'));
});
test('malformed non-JSON HTTP 429 preserves minimum cooldown and no cursor advance',()=>{
  const r=ready('muse');
  r.updateFetch=c=>agentOf(c)==='muse'?{getResponseCode:()=>429,getContentText:()=>'<html>busy</html>'}:response(200,{ok:true,result:[]});
  poll(r);assert.equal(offset(r),null);assert.ok(r.props.POLL_BACKOFF_MUSE);
  r.calls.length=0;r.advance(59_000);poll(r);r.call('pollResults');
  assert.ok(r.calls.every(c=>agentOf(c)!=='muse'));assert.ok(r.updates.some(c=>agentOf(c)==='duet'));
  r.advance(2_000);r.calls.length=0;poll(r);assert.ok(r.updates.some(c=>agentOf(c)==='muse'));
});
for(const flag of ['RELAY_STOP','RELAY_MODE']) {
  const trigger=r=>{r.props[flag]=flag==='RELAY_STOP'?'true':'shadow';};
  test(flag+' changed during getUpdates response prevents intake, receipt and later polling',()=>{
    const r=fixture();
    r.updateFetch=c=>{trigger(r);return response(200,{ok:true,result:[r.makeUpdate()]});};
    poll(r);assert.equal(r.updates.length,1);assert.equal(orders(r).length,0);
    assert.equal(r.records('poll_ingress_receipt').length,0);assert.equal(offset(r),null);
  });
  test(flag+' changed during outbound intent write prevents send, no later resend',()=>{
    const r=ready();
    r.onCreate=(f,n)=>{if(n.endsWith('.delivery-intent.json'))trigger(r);};
    r.call('pollResults');assert.equal(r.sends.length,0);
    assert.equal(r.records('delivery_intent').length,1);
    r.onCreate=undefined;delete r.props.RELAY_STOP;r.props.RELAY_MODE='active';r.call('pollResults');
    assert.equal(r.sends.length,0);assert.equal(r.records('delivery_outcome').at(-1)?.data.status,'unknown');
  });
}
test('failed lower-order commit property prevents receipt/cursor/Telegram acknowledgement until retry',()=>{
  const r=fixture();
  const first=r.makeUpdate('muse',undefined,{message_id:112},44);
  const second=r.makeUpdate('muse',undefined,{message_id:113},45);
  const server=mockTelegramQueue(r,'muse',[first,second]);
  r.onSet=k=>{if(k.startsWith('ORDER_COMMIT_'))throw Error('mock order pin write error');};
  poll(r);assert.equal(offset(r),null);assert.equal(r.records('poll_ingress_receipt').length,0);
  assert.equal(orders(r).length,1);assert.deepEqual(server.pending(),[44,45]);
  r.onSet=undefined;poll(r);assertOffset(r,'muse',46);
  assert.equal(orders(r).length,2);assert.deepEqual(server.pending(),[44,45]);
  poll(r);assert.deepEqual(server.acked,[44,45]);assert.equal(orders(r).length,2);
});

test('scheduled relay does not deliver for a bot with uncertain current webhook check',()=>{
  const r=ready('muse');
  r.webhookFetch=c=>agentOf(c)==='muse'?response(200,{ok:true,result:{}}):response(200,{ok:true,result:{url:''}});
  r.updateFetch=()=>response(200,{ok:true,result:[]});
  const first=r.call('pollRelay');
  assert.equal(first.inbound.muse.status,'held');assert.equal(first.inbound.duet.status,'ok');
  assert.equal(first.outbound_attempted,0);assert.equal(r.sends.length,0);
  r.webhookFetch=()=>response(200,{ok:true,result:{url:''}});
  const second=r.call('pollRelay');
  assert.equal(second.inbound.muse.status,'ok');assert.equal(second.outbound_attempted,1);assert.equal(r.sends.length,1);
});

const groupIDs=(r,g)=>r.registry.agents.filter(a=>a.routing_enabled&&a.agent_group===g).map(a=>a.agent_id).sort();
const assignees=r=>orders(r).map(x=>x.data.assignee_agent_id).sort();
for(const [command,group,count] of [['tag_agents','assistant_agent',4],['tag_cli','paid_cli',2],['tag_all',null,6]]) test('canonical /'+command+' fanout and bare health gating',()=>{
  const r=fixture();
  assert.equal(r.post('duet','/'+command+'@fixture_duet_bot'),'ok');
  assert.equal(orders(r).length,count);
  assert.deepEqual(assignees(r),group?groupIDs(r,group):[...agents].sort());
  for(const {data:d} of orders(r)){
    assert.equal(d.goal,'/status');
    assert.deepEqual(d.allowed_actions,['read_worker_status']);
    assert.equal(d.require_owner_confirmation,false);
    assert.match(d.acceptance_criteria.join(' '),/worker|timestamp|證據/i);
  }
});
test('group fanout follows registry membership rather than hardcoded names, excluding disabled rows',()=>{
  const r=fixture(reg=>{
    reg.agents.find(a=>a.agent_id==='duet').agent_group='paid_cli';
    reg.agents.find(a=>a.agent_id==='claude').agent_group='assistant_agent';
    reg.agents.find(a=>a.agent_id==='muse').routing_enabled=false;
  });
  assert.equal(r.post('grokbot','/tag_agents review synthetic evidence'),'ok');
  assert.deepEqual(assignees(r),groupIDs(r,'assistant_agent'));
  assert.ok(assignees(r).includes('claude'));assert.ok(!assignees(r).includes('duet'));assert.ok(!assignees(r).includes('muse'));
  for(const {data:d} of orders(r)){
    assert.equal(d.goal,'review synthetic evidence');assert.equal(d.require_owner_confirmation,true);
    assert.deepEqual(d.allowed_actions,['review_authenticated_request']);
  }
});
for(const bad of [undefined,'unknown','Assistant_Agent'])test('invalid or missing agent_group fails closed: '+String(bad),()=>{
  const r=fixture(reg=>{reg.agents[2].agent_group=bad;});
  assert.throws(()=>r.post('muse','/tag_all'));assert.equal(orders(r).length,0);assert.equal(r.calls.length,0);
});
test('wrong explicit bot mention, unauthorized sender/chat/topic, and disabled ingress cannot route group tags',()=>{
  const r=fixture(reg=>{reg.agents.find(a=>a.agent_id==='duet').routing_enabled=false;});
  for(const [agent,command,msg] of [
    ['muse','/tag_all@fixture_grokbot_bot',{}],['muse','/tag_agents',{from:{id:987654,is_bot:false}}],
    ['muse','/tag_cli',{chat:{id:-1}}],['muse','/tag_all',{message_thread_id:999}],['duet','/tag_all',{}],
  ])assert.notEqual(r.post(agent,command,msg),'ok');
  assert.equal(orders(r).length,0);assert.equal(r.calls.length,0);
});
test('canonical tag replay delivered to different bots deduplicates same message origin',()=>{
  const r=fixture();
  assert.equal(r.post('muse','/tag_all shared synthetic evidence'),'ok');
  assert.equal(r.post('openbot','/tag_all shared synthetic evidence'),'ok');
  assert.equal(r.post('doradot','/tag_all shared synthetic evidence'),'ok');
  assert.equal(orders(r).length,6);assert.equal(r.records('ingress_manifest').length,1);
});
test('legacy /tagall remains maintainer-only',()=>{
  const r=fixture();
  assert.notEqual(r.post('duet','/tagall synthetic evidence'),'ok');
  assert.equal(r.post('muse','/tagall synthetic evidence'),'ok');assert.equal(orders(r).length,6);
});
for(const text of ['status','ping','/status','/ping'])test('exact status/ping command is read-only for every group: '+text,()=>{
  const r=fixture();assert.equal(r.post('duet','/tag_all '+text),'ok');
  for(const {data:d} of orders(r)){
    assert.equal(d.require_owner_confirmation,false);assert.deepEqual(d.allowed_actions,['read_worker_status']);
  }
});
test('assistant group receives truthful own remaining quota/source/time criteria; paid CLI does not',()=>{
  const r=fixture();assert.equal(r.post('muse','/tag_all synthetic review'),'ok');
  for(const {data:d} of orders(r)){
    const criteria=d.acceptance_criteria.join(' ');
    if(groupIDs(r,'assistant_agent').includes(d.assignee_agent_id)){
      for(const p of [/查不到/,/quota|額度/i,/source|來源/i,/time|時間/i,/remaining|剩餘/i])assert.match(criteria,p);
      assert.match(criteria,/guess|估|猜|推測/i);
    }else{
      assert.doesNotMatch(criteria,/查不到|quota|額度/i);
    }
  }
});
test('manual verification of all actual bot identities is read only in shadow mode',()=>{
  const r=fixture(reg=>{reg.activation_status='proposed_not_activated';reg.activated_at=null;reg.transport.activation_status='proposed_not_activated';reg.transport.worker_wake_verified=false;},{RELAY_MODE:'shadow'});
  const propsBefore={...r.props}, filesBefore=r.files.size, eventCount=r.events.length;
  const result=r.call('verifyAllBotIdentities');
  assert.equal(r.identityCalls.length,6);
  assert.deepEqual(r.identityCalls.map(agentOf).sort(),[...agents].sort());
  assert.deepEqual(r.props,propsBefore);assert.equal(r.files.size,filesBefore);assert.equal(r.events.length,eventCount);
  assert.ok(!JSON.stringify(result).includes('MOCK_'));assert.ok(!JSON.stringify(result).includes('mock-secret'));
  assert.equal(r.sends.length,0);assert.equal(r.updates.length,0);
});
const menuScope={type:'chat_member',chat_id:chat,user_id:owner};
const commandCalls=(r,method)=>r.calls.filter(c=>c.url.endsWith('/'+method));
function menuMock(r,initial={}) {
  const menus=new Map(agents.map(a=>[a,(initial[a]||[]).map(x=>({...x}))]));
  r.fetch=c=>{
    const bot=agentOf(c);assert.ok(bot);
    assert.deepEqual(c.payload.scope,menuScope);
    assert.equal(c.payload.language_code,'');
    if(c.url.endsWith('/getMyCommands'))return response(200,{ok:true,result:menus.get(bot)});
    if(c.url.endsWith('/setMyCommands')){
      menus.set(bot,c.payload.commands.map(x=>({...x})));
      return response(200,{ok:true,result:true});
    }
    throw Error('Unexpected non-menu mock request');
  };
  return menus;
}
test('manual menu sync scoped to approved owner group, preserves unrelated commands and exact readback, idempotent',()=>{
  const r=fixture();
  const menus=menuMock(r,{muse:[{command:'help',description:'Existing help'},{command:'tag_all',description:'Old label'}]});
  r.call('syncBotCommands');
  assert.equal(commandCalls(r,'setMyCommands').length,6);
  assert.equal(commandCalls(r,'getMyCommands').length,12);
  for(const a of agents){
    const commandNames=menus.get(a).map(x=>x.command);
    for(const tag of ['tag_agents','tag_cli','tag_all'])assert.equal(commandNames.filter(x=>x===tag).length,1);
    assert.ok(menus.get(a).every(x=>typeof x.description==='string'&&x.description.length>0));
    const calls=r.calls.filter(c=>agentOf(c)===a);
    assert.deepEqual(calls.map(c=>c.url.split('/').at(-1)),['getMe','getWebhookInfo','getMyCommands','setMyCommands','getMyCommands']);
  }
  assert.deepEqual(menus.get('muse').find(x=>x.command==='help'),{command:'help',description:'Existing help'});
  assert.notEqual(menus.get('muse').find(x=>x.command==='tag_all').description,'Old label');
  r.calls.length=0;r.call('syncBotCommands');
  assert.equal(commandCalls(r,'setMyCommands').length,0);assert.equal(commandCalls(r,'getMyCommands').length,6);
});
for(const gate of ['disabled','shadow','STOP','PAUSE','lock'])test('manual menu gated before API calls: '+gate,()=>{
  const r=fixture();menuMock(r);
  if(gate==='disabled'||gate==='shadow')r.props.RELAY_MODE=gate;
  else if(gate==='lock')r.setLocked(true);else r.control.createFile(gate,'stop');
  try{r.call('syncBotCommands');}catch{}
  assert.equal(r.calls.length,0);
});
test('manual menu skips disabled row and swapped identity, does not edit active webhook bot',()=>{
  const r=fixture(reg=>{reg.agents.find(a=>a.agent_id==='duet').routing_enabled=false;});menuMock(r);
  [r.props.BOT_TOKEN_MUSE,r.props.BOT_TOKEN_GROKBOT]=[r.props.BOT_TOKEN_GROKBOT,r.props.BOT_TOKEN_MUSE];
  r.webhookFetch=c=>response(200,{ok:true,result:{url:agentOf(c)==='doradot'?'https://fixture.invalid/webhook':''}});
  try{r.call('syncBotCommands');}catch{}
  const writes=commandCalls(r,'setMyCommands').map(agentOf);
  for(const agent of ['duet','muse','grokbot','doradot'])assert.ok(!writes.includes(agent));
  // At least a valid unaffected bot can proceed; per-bot errors need not poison all menus.
  assert.ok(writes.includes('claude')||writes.includes('openbot'));
});
for(const failure of ['malformed menu','over100','set error','readback mismatch'])test('manual menu fail closed and never retries: '+failure,()=>{
  const r=fixture();menuMock(r);const good=r.fetch;
  let reads=0;
  r.fetch=c=>{
    if(agentOf(c)!=='muse')return good(c);
    if(c.url.endsWith('/getMyCommands')){
      reads++;
      if(failure==='malformed menu')return response(200,{ok:true,result:{bad:true}});
      if(failure==='over100')return response(200,{ok:true,result:Array.from({length:100},(_,i)=>({command:'existing_'+i,description:'Existing'}))});
      if(failure==='readback mismatch'&&reads===2)return response(200,{ok:true,result:[]});
    }
    if(c.url.endsWith('/setMyCommands')&&failure==='set error')return response(500,{ok:false,error_code:500});
    return good(c);
  };
  const result=(()=>{try{return r.call('syncBotCommands');}catch(e){return {error:e.message};}})();
  assert.equal(commandCalls(r,'setMyCommands').filter(c=>agentOf(c)==='muse').length,['malformed menu','over100'].includes(failure)?0:1);
  assert.ok(reads<=2);
  // An unsuccessful or unverified readback must not be represented as a verified success.
  const m=result?.muse||result?.agents?.muse||result?.results?.muse||result;
  assert.notEqual(m?.status,'ok');assert.notEqual(m?.status,'verified');
});
test('scheduled polling and outbound path never invoke optional manual menu',()=>{
  const r=ready();menuMock(r);
  // Allow only normal Telegram send in addition to menu mock.
  const orig=r.fetch;r.fetch=c=>c.url.endsWith('/sendMessage')?response(200,r.receipt()):orig(c);
  r.call('pollRelay');assert.equal(commandCalls(r,'getMyCommands').length,0);
  assert.equal(commandCalls(r,'setMyCommands').length,0);assert.equal(r.sends.length,1);
});
