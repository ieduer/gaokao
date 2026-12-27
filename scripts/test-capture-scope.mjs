import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const app=readFileSync(new URL('../assets/js/app.js',import.meta.url),'utf8');
const recorderSource=readFileSync(new URL('../assets/js/learning-records.js',import.meta.url),'utf8');
const helper=app.slice(app.indexOf('async function readyCaptureScope('),app.indexOf('function initDetailedCapture('));
// The real shared recorder wrapper with an in-memory inbox; the identity SDK can arrive late.
function page({identityDelay=0,authenticated=true}={}){
  const rows=[],root={document:{currentScript:{dataset:{siteKey:'gk'}}},crypto:globalThis.crypto,addEventListener(){},setTimeout,clearTimeout};
  vm.createContext(root);vm.runInContext(recorderSource,root);
  const inbox={add:async row=>{rows.push(row);return true;},list:async()=>[...rows],remove:async()=>{}};
  root.BdfzLearningRecords=root.BdfzLearningRecordsFactory.createService(inbox);
  const identity={getSession:async()=>({authenticated}),createLearningRecorder:async()=>({scope:'owner-553',record:async()=>{},flush:async()=>{},retry:async()=>{},close(){}})};
  if(identityDelay===0)root.BdfzIdentity=identity;else setTimeout(()=>{root.BdfzIdentity=identity;},identityDelay);
  const c={window:root,workspace:null,setTimeout,Date,Promise};vm.createContext(c);vm.runInContext(helper,c);
  return {root,rows,ready:c.readyCaptureScope};
}
test('a first ask made before the identity SDK loaded is captured with the student scope',async()=>{
  const p=page({identityDelay:400});
  await assert.rejects(p.root.BdfzLearningRecords.prepare(),{code:'LEARNING_RECORDER_NOT_READY'}); // the page-load prepare that used to be the only one
  assert.equal(p.root.BdfzLearningRecords.scope,null);
  const scope=await p.ready(4000);
  assert.equal(scope,'owner-553');
  const s=p.root.BdfzLearningRecords,op=s.build('question.submit',{text:'synthetic'},{resourceKey:'question:1',captureScope:scope});
  await s.record(op);
  assert.equal(p.rows[0].scope,'owner-553');
});
test('the old synchronous read on the same page would have left the capture unattributed',async()=>{
  const p=page({identityDelay:400});
  await p.root.BdfzLearningRecords.prepare().catch(()=>{});
  const s=p.root.BdfzLearningRecords,op=s.build('question.submit',{text:'synthetic'},{resourceKey:'question:1',captureScope:s.scope||null});
  await s.record(op);
  assert.equal(p.rows[0].scope,null);
});
test('a signed-out reader is not waited on and stays unattributed',async()=>{
  const p=page({authenticated:false}),t=Date.now();
  assert.equal(await p.ready(4000),null);
  assert(Date.now()-t<1000);
});
test('the wait is bounded when the identity SDK never arrives',async()=>{
  const p=page({identityDelay:60000}),t=Date.now();
  assert.equal(await p.ready(600),null);
  assert(Date.now()-t<1600);
});
test('chat and grading resolve the scope before their first capture and pass it explicitly',()=>{
  for(const [fn,action] of [['async function dispatchChat(','question.submit'],['async function gradeUserAnswer(','answer.submit']]){
    const body=app.slice(app.indexOf(fn),app.indexOf('\n}\n',app.indexOf(fn)));
    const wait=body.indexOf('await readyCaptureScope('),first=body.indexOf("detailedMessage('user'"),capture=body.indexOf(`detailedCapture('${action}'`);
    assert(wait>0&&wait<first&&first<capture,fn);
    assert.match(body.slice(capture,body.indexOf('\n',capture)),/detailedContext\(captureScope\)\)/);
    assert.doesNotMatch(body,/const captureScope=window\.BdfzLearningRecords\?\.scope/);
  }
});
test('page load keeps retrying the recorder instead of a single prepare',()=>{
  const init=app.slice(app.indexOf('function initDetailedCapture('),app.indexOf('function debounce('));
  assert.match(init,/readyCaptureScope\(15000\)/);assert.doesNotMatch(init,/service\.prepare\(\)/);
});

test('record recovery is inline, quiet on success and single-flight on retry',async()=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  assert.match(html,/id="learning-record-notice" hidden[^]*id="learning-record-retry"[^>]+hidden[^]*<main/);
  assert.doesNotMatch(html.slice(html.lastIndexOf('</footer>')),/learning-record-(status|retry)/);
  const init=app.slice(app.indexOf('function initDetailedCapture('),app.indexOf('function debounce('));
  const notice={hidden:true},message={},retry={hidden:true,addEventListener:(_,fn)=>retry.run=fn};
  let emit,logout,calls=0;
  const service={onState:fn=>emit=fn,retry:async()=>{calls++;throw new Error('offline')}};
  vm.runInNewContext(init+';initDetailedCapture()',{
    document:{getElementById:id=>id.endsWith('notice')?notice:id.endsWith('retry')?retry:message},
    window:{BdfzLearningRecords:service,addEventListener:(name,fn)=>logout=fn},readyCaptureScope:async()=>null
  });
  for(const status of ['saved','saved_locally']){emit({status});assert(notice.hidden&&retry.hidden)}
  emit({status:'needs_attention',code:'LEARNING_LOGIN_REQUIRED'});assert(notice.hidden);
  emit({status:'unattributed'});assert(!notice.hidden&&retry.hidden);
  for(const status of ['pending','needs_attention','storage_error']){
    emit({status});assert(!notice.hidden&&!retry.hidden&&message.textContent);
    const reason=message.textContent;
    emit({status:'unattributed'});assert.equal(message.textContent,reason);assert(!retry.hidden);
  }
  await Promise.all([retry.run(),retry.run()]);assert.equal(calls,1);assert(!retry.disabled&&!retry.hidden);
  emit({status:'saved'});assert(notice.hidden&&retry.hidden&&!message.textContent);
  emit({status:'needs_attention'});logout();assert(notice.hidden&&retry.hidden&&!message.textContent);
});

test('verified workspace preparation waits for context, never local queue recovery',async()=>{
  const p=page(),gate=Promise.withResolvers(),states=[];
  let reads=0;
  const s=p.root.BdfzLearningRecordsFactory.createService({list:()=>{reads++;return gate.promise;}});
  s.onState(event=>states.push(event.status));
  const r=await s.prepareWorkspace();
  assert.equal(r.scope,'owner-553');assert.equal(reads,0);
  const sync=s.resume();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,1);assert.equal(s.scope,'owner-553');
  gate.reject(new Error('storage failed'));
  await assert.rejects(sync,/storage failed/);
  assert.equal(s.scope,'owner-553');
  assert.ok(states.includes('needs_attention'));
});

test('the SDK receives the exact startup only for the initial recorder and never on return',async()=>{
  const p=page(), calls=[], startup={current:()=>true};
  const s=p.root.BdfzLearningRecords;
  const create=p.root.BdfzIdentity.createLearningRecorder;
  p.root.BdfzIdentity.createLearningRecorder=options=>{calls.push(options);return create(options);};
  await s.prepareWorkspace(startup);
  s.invalidate();
  await s.prepareWorkspace();
  assert.equal(calls.length,2);
  assert.equal(calls[0].siteKey,'gk');assert.equal(calls[0].practiceStartup,startup);
  assert.equal(calls[1].practiceStartup,undefined);
});

test('a confirmed guest keeps unattributed records locally without checking again or adopting a login',async()=>{
  const root={document:{currentScript:{dataset:{siteKey:'gk'}}}},rows=[];
  let calls=0;
  root.BdfzIdentity={getSession:async()=>{calls++;return {authenticated:true};}};
  vm.runInNewContext(recorderSource,root);
  root.BdfzLearningRecords.manageLifecycle();
  const s=root.BdfzLearningRecords=root.BdfzLearningRecordsFactory.createService({
    add:async row=>{rows.push(row);return true;},
  });
  const ready=vm.runInNewContext(helper+';readyCaptureScope',{window:root,workspace:{signed:false}});
  const captureScope=await ready();
  assert.equal(captureScope,null);
  await s.record(s.build('question.exposure',{}, {captureScope}));
  assert.equal(rows.length,1);assert.equal(rows[0].scope,null);assert.equal(calls,0);
});
