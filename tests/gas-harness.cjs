'use strict';
const vm = require('node:vm');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../gas/Code.gs'), 'utf8');
const iterator = (items) => { let i = 0; return {hasNext: () => i < items.length, next: () => items[i++]}; };
const bytes = (s) => Array.from(Buffer.from(s), (b) => b > 127 ? b - 256 : b);
const blob = (s) => ({getDataAsString: () => s, getBytes: () => bytes(s)});
const response = (code, data) => ({getResponseCode: () => code, getContentText: () => JSON.stringify(data)});
function harness(initial = {}) {
  const props = {...initial}, folders = new Map(), files = new Map(), calls = [], events = [];
  let tick = Date.parse('2026-12-25T00:00:00Z'), seq = 0, locked = false;
  const rig = {props, folders, files, calls, identityCalls:[], get updates(){return calls.filter(c=>c.url.endsWith('/getUpdates'));}, get sends(){return calls.filter(c=>c.url.endsWith('/sendMessage'));}, events, advance: (ms) => { tick += ms; }};
  function folder(id, name = id, parent = null) {
    const f = {
      id, name, parent, getId: () => id, getName: () => name,
      getParents: () => iterator(parent ? [parent] : []),
      getFolders: () => iterator([...folders.values()].filter(x => x.parent === f)),
      getFoldersByName: (n) => iterator([...folders.values()].filter(x => x.parent === f && x.name === n)),
      createFolder: (n) => folder('folder-' + ++seq, n, f),
      getFiles: () => iterator([...files.values()].filter(x => x.parent === f)),
      getFilesByName: (n) => iterator([...files.values()].filter(x => x.parent === f && x.name === n)),
      createFile: (n, s) => {
        if (typeof n !== 'string') { s = n.getDataAsString(); n = n.getName(); }
        const behavior = rig.onCreate?.(f, n, s);
        if (behavior === 'missing') return {getId: () => 'uncommitted'};
        const item = {
          id: 'file-' + ++seq, parent: f, name: n, content: behavior === 'partial' ? '{' : s,
          getName: () => item.name, getId: () => item.id, getParents: () => iterator([item.parent]),
          getBlob: () => blob(item.content), getMimeType: () => 'application/json',
          getOwner: () => ({getEmail: () => item.owner ?? 'fixture-owner@example.invalid'}),
          setContent: (content) => {item.content = content; return item;},
          isTrashed: () => false,
        };
        files.set(item.id, item); events.push({type:'create', name:n, parent:id});
        if (behavior === 'lost-response') throw new Error('simulated create response lost');
        return item;
      },
    };
    folders.set(id, f); return f;
  }
  rig.folder = folder;
  const root = folder('root');
  const store = {
    getProperty: (k) => props[k] ?? null,
    getProperties: () => ({...props}),
    setProperty: (k,v) => {rig.onSet?.(k,v); props[k]=String(v); events.push({type:'property',key:k,value:String(v)}); return store;},
    setProperties: (p) => {for (const [k,v] of Object.entries(p)) store.setProperty(k,v); return store;},
    deleteProperty: (k) => {delete props[k]; return store;},
  };
  rig.setLocked = (value) => {locked=value;};
  rig.store = store;
  const lock = {tryLock: () => {if (locked) return false; locked=true; return true;}, waitLock: () => {if (!lock.tryLock()) throw Error('locked');}, releaseLock: () => {locked=false;}};
  const lookup = (map,id) => {if (!map.has(id)) throw Error('fixture missing ID'); return map.get(id);};
  const ctx = vm.createContext({
    console: {log() {},error() {},warn() {}},
    Date: class extends Date {constructor(...args) {super(...(args.length ? args : [tick]));} static now() {return tick;}},
    DriveApp: {getRootFolder: () => root, getFolderById: (id) => lookup(folders,id), getFileById: (id) => lookup(files,id)},
    PropertiesService: {getScriptProperties: () => store},
    LockService: {getScriptLock: () => lock},
    ContentService: {createTextOutput: (s) => ({getContent: () => s, setMimeType() {return this;}}), MimeType: {JSON:'application/json'}},
    MimeType: {PLAIN_TEXT:'text/plain', JSON:'application/json'},
    Utilities: {
      Charset: {UTF_8:'UTF-8'}, DigestAlgorithm: {SHA_256:'sha256'},
      computeDigest: (algorithm, input) => bytesFrom(crypto.createHash(algorithm).update(typeof input === 'string' ? input : Buffer.from(input)).digest()),
      newBlob: (s,type,name) => ({...blob(s), getName: () => name, getContentType: () => type}),
      getUuid: () => crypto.randomUUID(), sleep: () => {throw Error('offline test must not sleep');},
    },
    UrlFetchApp: {fetch: (url, opts) => {
      const call = {url, method:opts?.method, payload: opts?.payload ? JSON.parse(opts.payload) : null, events: [...events]};
      calls.push(call);
      if (url.endsWith('/getMe')) {
        rig.identityCalls.push(call);
        const who = /^https:\/\/api\.telegram\.org\/botMOCK_([a-z]+)\/getMe$/.exec(url)?.[1];
        const id = ['muse','grokbot','doradot','duet','claude','openbot'].indexOf(who);
        return rig.identityFetch ? rig.identityFetch(call) : response(200,{ok:id>=0,result:{id:10000+id,is_bot:true,username:'fixture_'+who+'_bot'}});
      }
      if (url.endsWith('/getWebhookInfo')) return rig.webhookFetch ? rig.webhookFetch(call) : response(200,{ok:true,result:{url:''}});
      if (url.endsWith('/getUpdates')) return rig.updateFetch ? rig.updateFetch(call) : response(200,{ok:true,result:[]});
      if (!rig.fetch) throw Error('Unexpected mock fetch (no network)');
      return rig.fetch(call);
    }},
  });
  vm.runInContext(source, ctx, {filename:'gas/Code.gs'});
  rig.call = (fn,...args) => ctx[fn](...args);
  rig.records = (type) => [...files.values()].flatMap(f => {
    try {const data = JSON.parse(f.content); return data.record_type === type ? [{file:f, data}] : [];} catch {return [];}
  });
  return rig;
}
const bytesFrom = (buf) => Array.from(buf, (b) => b > 127 ? b-256 : b);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
module.exports = {harness, response, sha};
