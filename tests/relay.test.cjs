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
      return {agent_id:id,inbox_folder_id:'inbox-'+id,inbox_path:'queue/inbox/'+id+'/',routing_enabled:true,routing_epoch:1,
        telegram:{bot_username:'fixture_'+id+'_bot',bot_user_id:String(10000+i),sender_binding:'own_bot_only',
          verification_status:'verified',verification_evidence_ref:'synthetic-review-'+id}};
    })};
  change(registry,r);
  r.registry=registry;
  r.props.AGENT_REGISTRY_FILE_ID=r.control.createFile('registry.json',JSON.stringify(registry)).id;
  r.props.PROTOCOL_SCHEMA_FILE_ID=r.control.createFile('protocol.json',JSON.stringify(schema)).id;
  r.props.AGENT_REGISTRY_SHA256=sha(JSON.stringify(registry)); r.props.PROTOCOL_SCHEMA_SHA256=sha(JSON.stringify(schema));
  r.props.RELAY_REGISTRY_VERSION="1"; r.props.RELAY_ROUTING_EPOCH="1";
  r.post=(bot='muse',text='/ask@fixture_'+bot+'_bot synthetic request',msg={},params={})=>r.call('doPost',{
    parameter:{bot,secret:'mock-secret-'+bot,...params},postData:{contents:JSON.stringify({update_id:6001,
      message:{date:Math.floor(Date.parse("2026-12-25T00:00:00Z")/1000),chat:{id:chat},from:{id:owner,is_bot:false},message_id:origin,message_thread_id:topic,text,...msg}})}
  }).getContent();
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
    ['muse',undefined,{message_thread_id:999}],['muse',undefined,{}, {secret:'wrong'}],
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
  assert.throws(()=>r.post()); r.call('pollResults'); assert.equal(orders(r).length,0);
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
  assert.throws(()=>r.post('muse','/ask@fixture_muse_bot stopped',{message_id:75}));
  r.call('pollResults');assert.equal(orders(r).length,1);assert.equal(r.sends.length,0);
});
test('intent persisted without known outcome must not cause a retry',()=>{
  const r=ready();r.onCreate=(f,n)=>n.endsWith('.delivery-outcome.json')?'missing':undefined;
  r.call('pollResults');assert.equal(r.sends.length,1);
  assert.equal(r.records('delivery_outcome').length,0);
  r.onCreate=undefined;r.advance(86400000);r.call('pollResults');
  assert.equal(r.sends.length,1);assert.equal(r.records('delivery_outcome').at(-1)?.data.status,'unknown');
});
for(const [label, property] of [['token','BOT_TOKEN_'],['secret','WEBHOOK_SECRET_']]) test('duplicate dedicated '+label+' is invalid configuration',()=>{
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
