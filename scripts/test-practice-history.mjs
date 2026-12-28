import test from 'node:test';
import assert from 'node:assert/strict';
import {chatFor,attemptsFor,draftStore,remoteDrafts} from '../assets/js/practice-history.js';

const op=(operationId,action,content,parentOperationId)=>({operationId,sessionKey:'s',scope:'a',siteKey:'gk',resourceKey:'question:r:1',action,content,parentOperationId,status:'succeeded'});
test('identical originals keep distinct assessments and explicit links despite ordering',()=>{
  const ops=['1','2','3'].map(id=>op(id,'answer.submit',{text:'同文'}));
  for(const id of ['2','1']) ops.push(op('q'+id,'ai.request',{taskType:'feedback'},id),op('r'+id,'assistant.reply',{text:'批'+id},'q'+id));
  ops.push({...ops[0],scope:'b',operationId:'4'},{...ops[0],resourceKey:'question:r:2',operationId:'5'});
  const archive={recordKind:'conversation',siteKey:'gk',sessionKey:'gk-r-q1',payload:{messages:[
    {role:'user',content:'(请批改我的答案)\n同文',id:'2'}, {role:'assistant',content:'简略版'},
    {role:'user',content:'(请批改我的答案)\n同文',id:'old'},{role:'assistant',content:'原批'},
    {role:'user',content:'讨论'},{role:'assistant',content:'答疑'}
  ]}};
  const rows=attemptsFor('r#1','a',ops,[archive],archive.payload.messages);
  assert.deepEqual(rows.map(r=>r.reply),['批1','批2',undefined,undefined]);
  assert.equal(rows.at(-1).nearby,'原批');
  archive.payload.messages[3].id='reply';
  archive.payload.meta={replyTo:{reply:'old'}};
  assert.equal(attemptsFor('r#1','a',ops,[archive],[]).at(-1).reply,'原批');
  assert.deepEqual(rows.map(r=>r.id),['1','2','3','old']);
});

function fixture(){
  let n=0;
  const map=new Map(), store={get length(){return map.size},key:i=>[...map.keys()][i],getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v)};
  return (account='a')=>draftStore(store,account+':',()=>String(++n));
}
test('two simultaneous tabs preserve the sibling draft and never expose it to another owner',()=>{
  const tab=fixture(), a=tab(), b=tab();
  a.write('x','初稿'); b.open('x'); b.write('x','另一稿');
  a.write('x','原稿修改'); a.write('x','原稿修改',true);
  assert.equal(tab().open('x').text,'另一稿');
  assert.equal(tab('b').open('x'),undefined);
});
test('reopening and submitting successive revisions cannot resurrect consumed drafts',()=>{
  const tab=fixture();
  for (const value of ['甲','乙','丙']) {
    const page=tab();
    page.open('x'); page.write('x',value);
    const next=tab();
    assert.equal(next.open('x').text,value);
    next.write('x',value,true);
    assert.deepEqual(tab().heads('x').map(r=>[r.text,r.sent]),[[value,true]]);
  }
});

test('a legacy request must quote the submitted turn, never a regeneration or a different session',()=>{
  const prompt='学生：(请批改我的答案)\n旧答\n\n【任务】请对学生当前的答案做批改';
  const first={...op('1','answer.submit',{text:'旧答'}),occurredAt:'2026-01-02T03:04:05Z'};
  const request={...op('2','ai.request',{taskType:'feedback',prompt}),occurredAt:'2026-01-02T03:04:06Z'};
  const reply=op('3','assistant.reply',{text:'旧评'},'2');
  const grade=r=>attemptsFor('r#1','a',[reply,r,first],[],[])[0].reply;
  assert.equal(grade(request),'旧评');
  assert.equal(grade({...request,sessionKey:'other'}),undefined);
  assert.equal(grade({...request,content:{...request.content,prompt:prompt.replace('旧答','他答')}}),undefined);
  assert.equal(grade({...request,content:{...request.content,prompt:prompt.replace('请对学生当前的答案做批改','请重新给出本题')}}),undefined);
});

test('a submit in one tab keeps other tabs’ answer and chat edits, even with the same words',()=>{
  for (const [kind,action] of [['student_answer','answer.submit'],['student_chat_draft','question.submit']]) {
    const edit=(id,text,sessionKey,revisesOperationId)=>({...op(id,'draft.edit',{text}),context:{contentOrigin:kind},sessionKey,revisesOperationId});
    const edits=[edit('a','旧','p1'),edit('b','同文','p1','a'),edit('c','同文','p2'),op('s',action,{text:'同文'},'b')];
    assert.deepEqual(remoteDrafts(edits.reverse(),'a','question:r:1'),[{kind,text:'同文'}]);
    assert.deepEqual(remoteDrafts(edits,'b','question:r:1'),[]);
    assert.equal(remoteDrafts([...edits,op('t',action,{text:'同文'})],'a','question:r:1').length,1);
  }
});

test('when local writes fail the submitted id follows the input across edits and restoration',()=>{
  let n=0;
  const store=()=>{
    const map=new Map();
    return {get length(){return map.size},key:i=>[...map.keys()][i],getItem:k=>map.get(k),
      setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};
  };
  for (const key of ['answer:r#1','ask:r#1']) {
    const disk=store(), backup=store(), open=()=>draftStore(disk,'owner:',()=>String(++n),backup);
    const page=open();
    page.write(key,'A',false,'first');
    disk.setItem=()=>{throw Error('quota')};
    assert.throws(()=>page.write(key,'B',false,'second'),/quota/);
    assert.equal(page.current(key).operationId,'second');
    assert.equal(open().open(key).text,'B');
    assert.throws(()=>page.write(key,'',true),/quota/);
    assert.equal(open().open(key).sent,true);
    const fresh=draftStore(disk,'owner:',()=>String(++n),store());
    assert.equal(fresh.open(key).text,'A');
    fresh.reconcile([{...op('second','draft.edit',{text:'B'}),revisesOperationId:'first'},
      op('third',key.startsWith('ask')?'question.submit':'answer.submit',{text:'B'},'second')],'a');
    assert.equal(fresh.obsolete(fresh.current(key)),true);
    assert.equal(fresh.open(key),undefined);
  }
});

test('same account and question chat is restored in turn order, without duplicate local rows or archived grades',()=>{
  const user=(id,content='同问')=>({id,role:'user',content});
  const reply=id=>({id,role:'assistant',content:'同答'});
  const archive={siteKey:'gk',recordKind:'conversation',sessionKey:'gk-r-q1',payload:{
    messages:[user('a'),reply('b'),user('grade','(请批改我的答案)\n答案'),user('c'),reply('graded'),reply('d'),{id:'err',role:'system',content:'error'}],
    meta:{replyTo:{graded:'grade',b:'a',d:'c'}}}};
  const local=[{...reply('d'),captureScope:'me',content:'未裁剪文本'},{...user('e'),captureScope:'me'},{...user('f'),captureScope:'other'}];
  const result=chatFor('r#1','me',[archive],local);
  assert.deepEqual(result.map(m=>m.id),['a','b','c','d','e']);
  assert.ok(result.every(m=>m.captureScope==='me'));
  assert.equal(result[3].content,'未裁剪文本');
  assert.equal(result[1].replyTo,'a');
  assert.deepEqual(chatFor('r#1',null,[archive],[]),[]);
  assert.deepEqual(chatFor('r#2','me',[archive],[]),[]);
  assert.deepEqual(chatFor('r#1','me',[{...archive,siteKey:'other'},{...archive,recordKind:'progress'}],[]),[]);
});

// Exercise the actual foreground lifecycle with an isolated clock and account.
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const historyModule = readFileSync(new URL('../assets/js/practice-history.js',import.meta.url),'utf8');
const settle = () => new Promise(resolve=>setImmediate(resolve));
function workspaceFixture() {
  const events = new EventTarget(), timers = new Map(), values = new Map();
  const node = () => ({style:{}, append(el){this.child=el;}});
  const notice = node(), sync = node(), main = node(), modal = {
    open:false,close(){this.open=false;},showModal(){this.open=true;},
  };
  const document = {
    hidden:false, addEventListener:events.addEventListener.bind(events), removeEventListener:events.removeEventListener.bind(events),
    getElementById:id=>id==='practice-notice'?notice:sync, createElement:node,
    querySelectorAll:()=>[main], querySelector:()=>modal.open?modal:null,
  };
  const f = {owner:'a',scope:'one',calls:0,cleared:0,main,modal,notice,sync,values,
    document, timers, network:events.navigator={onLine:true},
    marker:value=>events.dispatchEvent(Object.assign(new Event('storage'),{key:'gk:active-workspace',newValue:value})),
    fire:name=>events.dispatchEvent(new Event(name)),
    expire:ms=>{const fn=[...timers].find(([,n])=>n===ms)?.[0];assert.ok(fn);fn();}};
  const recorder = {
    scope:null,invalidate(){this.scope=null;},
    async prepare(){await f.delay;this.scope=f.scope;return this;},
  };
  events.BdfzLearningRecords=recorder;
  f.recorder=recorder;
  events.BdfzIdentity={
    async getSession(){
      f.calls++;
      await f.onSession?.(f.calls);
      if (f.failure) throw f.failure;
      return f.owner ? {authenticated:true,user:{slug:f.owner}} : {authenticated:false};
    },
    async api(path, options){if (f.api) return f.api(path, options); throw {status:f.status};}
  };
  f.identity=events.BdfzIdentity;
  events.localStorage={getItem:key=>values.get(key),setItem:(key,v)=>values.set(key,v)};
  const context=vm.createContext({window:events,document,location:{href:'https://example.test/'},crypto,
    setTimeout:(fn,n)=>{timers.set(fn,n);return fn;},clearTimeout:id=>timers.delete(id)});
  vm.runInContext(historyModule.replaceAll('export ',''),context);
  f.start=()=>context.openWorkspace({invalidate:()=>{f.cleared++;},refresh(){}});
  return f;
}
function startupFixture() {
  const f=workspaceFixture();
  f.snapshot={
    current:()=>!f.stale,
    session:{authenticated:true,user:{slug:f.owner}},
    context:{scope:f.scope,schemaVersion:'bdfz-learning-operation-v1'},
    progress:{items:[{siteKey:'gk'}]},conversation:{records:[{siteKey:'gk'}]},events:{records:[]},
    operations:[0,1,2,3].map(n=>({items:['one','other'].map(scope=>({siteKey:'gk',operation:{scope,action:'answer.save',n}})),nextCursor:n+1})),
  };
  f.taken=0;f.resumed=0;
  f.identity.takePracticeStartup=site=>{f.taken++;f.site=site;return Promise.resolve(f.snapshot);};
  f.recorder.prepareWorkspace=s=>{f.presented=s;return f.recorder.prepare();};
  f.recorder.resume=async()=>{f.resumed++;};
  return f;
}
test('a single startup binds the recorder, history and progress without later reusing identity',async()=>{
  const f=startupFixture(),paths=[];
  f.api=async path=>{paths.push(path);return {items:[],nextCursor:null};};
  const w=await f.start();
  assert(w.active()&&w.signed);assert.equal(f.presented,f.snapshot);
  assert.equal(f.site,'gk');assert.equal(f.taken,1);assert.equal(f.resumed,1);
  assert(!w.history.operations.length && !w.history.archives.length);
  const data=await w.loadInitial(true);
  assert.equal(data.progress,f.snapshot.progress);assert.equal(data.events,f.snapshot.events);
  assert.equal(w.history.archives.length,1);
  assert.deepEqual(Array.from(w.history.operations,op=>op.n),[0,1,2,3]);
  assert.equal(f.calls,0);assert.deepEqual(paths,[]);
  f.stale=true; // the one-use startup is gone; later reads and writes must check independently
  await w.load();assert.equal(w.history.after,null);assert.equal(f.calls,1);
  assert.deepEqual(paths,['/api/learning-operations?siteKey=gk&limit=100&after=4']);
  assert(await w.confirm());assert.equal(f.calls,2);
  f.fire('focus');await settle();
  assert.equal(f.calls,4);assert.equal(f.presented,undefined);assert.equal(f.taken,1);
});
test('discard unadopted startup on invalidation, scope drift or marker change',async()=>{
  for(const reason of ['invalid','recorder','logout','switch']){
    const f=startupFixture(), w=await f.start();
    if(reason==='invalid')f.stale=true;
    if(reason==='recorder')f.recorder.scope=null;
    if(reason==='logout')f.fire('bdfz:session-invalidated');
    if(reason==='switch')f.marker('changed');
    assert.equal(await w.loadInitial(true),null,reason);
    assert(!w.active()&&f.main.inert&&!w.history.operations.length&&!w.history.archives.length);
  }
  const f=startupFixture();f.scope='two';
  assert.equal(await f.start(),null);assert(!f.values.size&&!f.resumed);
});
test('suspension discards the startup and foreground reacquires owner, scope and private pages',async()=>{
  const f=startupFixture(), w=await f.start(),paths=[];
  f.api=async path=>{paths.push(path);return {items:[],records:[],nextCursor:null};};
  f.document.hidden=true;f.fire('visibilitychange');f.stale=true;
  assert(!w.active());assert.equal(await w.loadInitial(true),null);
  f.document.hidden=false;f.fire('visibilitychange');await settle();
  assert(w.active());assert.equal(f.presented,undefined);
  const data=await w.loadInitial(true);
  assert.equal(f.calls,3);assert.equal(paths.length,4);assert.equal(f.taken,1);
  assert(!data.progress.items.length&&!w.history.operations.length);
});
test('guest startup, unsupported backend, transport retry and rejection remain distinct',async()=>{
  const g=startupFixture();g.snapshot={session:{authenticated:false},current:()=>true};
  const guest=await g.start();
  assert(!guest.signed&&guest.active());assert(!g.presented&&!g.calls&&!g.resumed);
  const old=startupFixture();old.snapshot=null;
  assert((await old.start()).active());assert.equal(old.calls,2);
  const retry=startupFixture();retry.snapshot=Promise.reject(new TypeError('offline'));
  const pending=retry.start();await settle();
  assert(!retry.values.size&&!retry.calls);retry.expire(800);
  assert((await pending).signed);assert.equal(retry.taken,1);assert.equal(retry.calls,2);
  const denied=startupFixture();denied.snapshot=Promise.reject({status:403});
  assert.equal(await denied.start(),null);assert(!denied.values.size&&!denied.calls);
});
test('late startup recorder cannot open storage after logout',async()=>{
  const f=startupFixture(),gate=Promise.withResolvers();f.delay=gate.promise;
  const pending=f.start();await settle();assert(!f.values.size);
  f.fire('bdfz:session-invalidated');gate.resolve();
  assert.equal(await pending,null);assert(!f.resumed&&f.main.inert);
});
test('a failed focus check preserves the workspace, modal and draft until the same owner reconnects',async()=>{
  const f=workspaceFixture(),w=await f.start();
  w.drafts.write('answer:q','draft');f.modal.open=true;
  f.failure=new TypeError('offline');
  f.fire('focus');await settle();
  assert.ok(!w.active() && f.main.inert && !f.modal.open && !f.cleared);
  assert.equal(f.sync.style.display,'none');
  assert.equal(await w.confirm(),false);
  f.failure=null;
  const calls=f.calls;
  f.notice.child.onclick();f.fire('focus');await settle();
  assert.equal(f.calls-calls,2);
  assert.ok(w.active() && f.modal.open && !f.main.inert && f.notice.hidden);
  assert.equal(w.drafts.current('answer:q').text,'draft');
});
test('slow verified scope recovers after the 4s hint with no user action',async()=>{
  const f=workspaceFixture(),w=await f.start();
  let resolve;f.delay=new Promise(done=>resolve=done);
  f.fire('focus');await settle();f.expire(4000);
  assert.equal(f.notice.child.id,'practice-retry');
  assert.ok(!f.cleared && !w.active());
  resolve();await settle();
  assert.ok(w.active() && !f.main.inert);
});
test('unknown session on boot never broadcasts guest or adopts unconfirmed records',async()=>{
  const f=workspaceFixture();f.failure=new TypeError('offline');
  const boot=f.start();await settle();
  assert.equal(f.values.size,0);
  f.failure=null;f.fire('online');
  const w=await boot;
  assert.ok(w.signed && w.active());
  assert.equal(f.values.get('gk:active-workspace'),'one');
});
test('an expired recorder startup can be retried under the same owner',async()=>{
  const f=workspaceFixture();f.delay=new Promise(()=>{});
  const boot=f.start();await settle();f.expire(20000);await settle();
  assert.equal(f.values.size,0);f.delay=null;f.notice.child.onclick();
  assert.ok((await boot).active());
});
test('an explicit logout cancels even a late successful verification',async()=>{
  const f=workspaceFixture(),w=await f.start();
  let resolve;f.delay=new Promise(done=>resolve=done);
  f.fire('focus');await settle();f.fire('bdfz:session-invalidated');resolve();await settle();
  assert.equal(f.cleared,1);assert.ok(!w.active() && f.main.inert);
  assert.equal(f.notice.child.textContent,'重新打开练习');
});
test('confirmed logout, owner or scope changes and authorization denial stay closed',async()=>{
  for (const change of [{owner:''},{owner:'b'},{scope:'two'},{status:401},{status:403}]) {
    const f=workspaceFixture(),w=await f.start();
    Object.assign(f,change);
    if (change.status) await w.read('/api/progress'); else f.fire('focus');
    await settle();f.owner='a';f.scope='one';f.fire('online');await settle();
    assert.ok(!w.active() && f.main.inert && f.cleared===1);
  }
});
test('guest network errors can recover without attaching the guest draft to a login',async()=>{
  const f=workspaceFixture();f.owner='';
  const w=await f.start();f.failure=new TypeError('offline');
  assert.equal(await w.confirm(),false);assert.ok(f.main.inert);
  f.failure=null;f.fire('online');await settle();assert.ok(w.active() && !w.signed);
  f.owner='b';f.fire('focus');await settle();assert.equal(f.cleared,1);
});

test('a new tab accepts a slow first session without a click or a guest broadcast',async()=>{
  const f=workspaceFixture(),gate=Promise.withResolvers();
  f.onSession=n=>n===1?gate.promise:null;
  const boot=f.start();await settle();f.expire(2500);
  assert.ok(f.main.inert && !f.values.size && !f.cleared);
  assert.ok(![...f.timers.values()].includes(6000));
  gate.resolve();
  assert.ok((await boot).active());
  assert.equal(f.calls,2);
});
test('only one automatic new-tab recovery, shared with foreground and online',async()=>{
  for(const signal of ['timer','focus','visibilitychange','online']){
    const f=workspaceFixture();
    f.failure=new TypeError('temporarily offline');
    const boot=f.start();await settle();
    if(signal==='timer')f.expire(800);else f.fire(signal);
    f.fire('focus');f.fire('online');await settle();
    f.fire('visibilitychange');f.fire('online');await settle();
    assert.equal(f.calls,2);
    assert.ok(!f.values.size && f.main.inert && !f.timers.size);
    f.failure=null;f.notice.child.onclick();
    assert.ok((await boot).signed);
    assert.equal(f.calls,4);
  }
});
test('a fresh check can recover from a lost final session without adopting another scope',async()=>{
  for(const change of [null,{owner:'b'},{scope:'two'}]){
    const f=workspaceFixture();
    f.onSession=n=>{if(n===2)throw new TypeError('lost second lookup');};
    const boot=f.start();await settle();
    assert.ok(!f.values.size && f.main.inert);
    Object.assign(f,change);f.expire(800);
    const w=await boot;
    if(change)assert.ok(!w && f.cleared && !f.values.size);
    else assert.ok(w.signed && w.active());
  }
});
test('denials, logout, throttling and explicit retry delays never trigger an automatic replay',async()=>{
  for(const failure of [{status:401},{status:403},{status:429},{status:503,retryAfterSeconds:30}]){
    const f=workspaceFixture();f.failure=failure;
    const boot=f.start();await settle();
    f.fire('online');f.fire('focus');await settle();
    assert.equal(f.calls,1);assert.ok(!f.timers.size && !f.values.size);
    if(!f.cleared)f.fire('bdfz:session-invalidated');
    assert.equal(await boot,null);
  }
  const f=workspaceFixture();f.failure=new TypeError('offline');
  const boot=f.start();await settle();f.fire('bdfz:session-invalidated');
  assert.equal(await boot,null);assert.ok(!f.timers.size && f.cleared===1);
});
test('simultaneous startup accepts only a matching sibling and never overwrites revocation',async()=>{
  for(const marker of ['a'.repeat(64),'b'.repeat(64),'guest',null,crypto.randomUUID()]){
    const f=workspaceFixture(),gate=Promise.withResolvers();
    f.scope='a'.repeat(64);f.delay=gate.promise;
    const boot=f.start();await settle();
    f.marker(marker);gate.resolve();
    const w=await boot;
    if(marker===f.scope)assert.ok(w.active() && !f.cleared);
    else assert.ok(!w && f.cleared===1 && !f.values.size);
  }
});

test('do not spend the automatic new-tab attempt while the browser is offline',async()=>{
  const f=workspaceFixture();f.network.onLine=false;f.failure=new TypeError('offline');
  const boot=f.start();await settle();f.expire(800);f.fire('focus');await settle();
  assert.equal(f.calls,1);assert.ok(!f.values.size);
  f.failure=null;f.network.onLine=true;f.fire('online');
  assert.ok((await boot).active());
});

test('opening reads overlap and remain private until the final independent owner check',async()=>{
  const f=workspaceFixture(), w=await f.start();
  const release=Promise.withResolvers(), verify=Promise.withResolvers(), requests=[];
  f.onSession=n=>n===3 ? verify.promise : undefined;
  f.api=async path=>{
    requests.push(path);
    await release.promise;
    if(path.startsWith('/api/learning-operations')) return {items:[
      {siteKey:'gk',operation:{scope:'one',action:'answer.save'}},
      {siteKey:'gk',operation:{scope:'other',action:'answer.save'}},
    ], nextCursor:null};
    return {items:[], records:[{siteKey:'gk'}]};
  };
  const pending=w.loadInitial(true);
  assert.equal(requests.length,4);
  assert.equal(f.calls,2);
  release.resolve();await settle();
  assert.equal(w.history.archives.length,0);
  assert.equal(w.history.operations.length,0);
  assert.equal(f.calls,3);
  verify.resolve();const snapshot=await pending;
  assert.equal(snapshot.events.records.length,1);
  assert.equal(snapshot.progress.items.length,0);
  assert.equal(w.history.archives.length,1);
  assert.equal(w.history.operations.length,1);
  assert.equal(w.history.operations[0].scope,'one');
  assert.equal(f.calls,3);
  assert(await w.confirm());
  assert.equal(f.calls,4,'a later user action must revalidate');
});

test('discard the whole opening batch on account change, hidden page, revocation or stale recorder',async()=>{
  for (const reason of ['switch','guest','scope','logout','hidden','denied','marker']){
    const f=workspaceFixture(),w=await f.start(), gate=Promise.withResolvers();
    f.api=async path=>{
      await gate.promise;
      if (reason==='denied' && path.includes('progress')) throw {status:403};
      return {items:[{siteKey:'gk',operation:{scope:'one',action:'answer.save'}}],records:[{}],nextCursor:null};
    };
    const pending=w.loadInitial(true);
    if(reason==='switch')f.owner='b';
    if(reason==='guest')f.owner='';
    if(reason==='scope')f.recorder.scope='two';
    if(reason==='logout')f.fire('bdfz:session-invalidated');
    if(reason==='hidden'){f.document.hidden=true;f.fire('visibilitychange');}
    if(reason==='marker')f.marker('other');
    gate.resolve();assert.equal(await pending,null,reason);
    assert.equal(w.history.archives.length,0);
    assert.equal(w.history.operations.length,0);
    assert.equal(w.history.progress.size,0);
    assert(!w.active(),reason);
  }
});

test('a local position avoids the event read and later cursors retain their original order and limit',async()=>{
  const f=workspaceFixture(),w=await f.start(),paths=[];
  f.api=async path=>{
    paths.push(path);
    if(path.includes('conversation'))throw new TypeError('temporary');
    if(path.includes('after=')){
      const n=Number(path.split('after=')[1]);
      return {items:[{siteKey:'gk',operation:{scope:'one',action:'answer.save',n}}],nextCursor:n===4?null:n+1};
    }
    return {items:[]};
  };
  const snapshot=await w.loadInitial(false);
  assert.equal(snapshot.events,undefined);
  assert(!paths.some(p=>p.includes('kind=event')));
  assert.equal(w.history.partial,true);
  assert.equal(w.history.after,4);
  assert.equal(f.calls,3);
  await w.load();
  assert.equal(f.calls,4);
  assert.equal(w.history.after,null);
  assert.deepEqual(Array.from(w.history.operations,x=>x.n),[0,1,2,3,4]);
});

test('guests never start private opening reads',async()=>{
  const f=workspaceFixture();f.owner='';
  const w=await f.start();let reads=0;
  f.api=async()=>{reads++;};
  assert.equal(await w.loadInitial(true),null);assert.equal(reads,0);
});

test('background startup waits for foreground ownership and unblocks safely on logout',async()=>{
  for (const logout of [false,true]) {
    const f=workspaceFixture();f.document.hidden=true;
    const w=await f.start();let started=false;
    const waiting=w.whenActive().then(ok=>{started=true;return ok;});
    await settle();assert.equal(started,false);
    if (logout) f.fire('bdfz:session-invalidated');
    else { f.document.hidden=false;f.fire('visibilitychange'); }
    assert.equal(await waiting,!logout);
    assert.equal(w.active(),!logout);
  }
});

test('one foreground return stays quiet, protects drafts and ignores a late paired focus',async()=>{
  const f=workspaceFixture(), w=await f.start();
  f.document.hasFocus=()=>true;
  const classes=new Set();
  f.notice.classList={toggle:(k,v)=>v?classes.add(k):classes.delete(k)};
  w.drafts.write('answer:q','retained');
  const calls=f.calls;
  f.fire('blur');f.document.hidden=true;f.fire('visibilitychange');
  assert.ok(!w.active() && f.main.inert && f.main.style.visibility==='hidden');
  let finish;
  f.delay=new Promise(r=>finish=r);
  f.document.hidden=false;f.fire('visibilitychange');await settle();
  assert.ok(f.notice.hidden && classes.has('practice-returning') && !classes.has('practice-locked'));
  assert.equal(await w.confirm(),false);
  f.fire('focus');finish();await settle();
  f.fire('focus');await settle();
  assert.equal(f.calls-calls,2);
  assert.ok(w.active() && !f.main.inert && !classes.has('practice-returning'));
  assert.equal(w.drafts.current('answer:q').text,'retained');
  f.fire('blur');f.owner='other';f.fire('focus');await settle();
  assert.equal(f.cleared,1);
  assert.ok(!w.active() && classes.has('practice-locked') && !classes.has('practice-returning'));
});

test('a visible but unfocused tab must still recheck on actual window focus',async()=>{
  const f=workspaceFixture(), w=await f.start();
  f.document.hasFocus=()=>false;
  f.document.hidden=true;f.fire('visibilitychange');
  f.document.hidden=false;f.fire('visibilitychange');await settle();
  assert.ok(w.active());
  f.document.hasFocus=()=>true;f.scope='other';f.fire('focus');await settle();
  assert.equal(f.cleared,1);assert.ok(!w.active());
});

test('a slow return offers reconnect and still accepts the original session beyond six seconds',async()=>{
  const f=workspaceFixture(), w=await f.start();
  let finish;
  f.onSession=()=>new Promise(r=>{finish=r;});
  f.fire('focus');await settle();
  assert.ok(f.notice.hidden && f.main.inert);
  f.expire(4000);
  assert.equal(f.notice.child.id,'practice-retry');
  assert.equal([...f.timers.values()].includes(6000),false);
  assert.ok([...f.timers.values()].includes(12000));
  f.onSession=null;finish();await settle();
  assert.ok(w.active() && f.notice.hidden && !f.main.inert);
});
