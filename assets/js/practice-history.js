// Read-only projection. A submission id, never the answer text, identifies an attempt.
const marker = '(请批改我的答案)\n';
// Only archives from this confirmed session may populate the current question.
export function chatFor(key, scope, archives, local) {
  if (!scope) return local;
  const [record, index] = key.split('#');
  const rows = new Map();
  for (const item of archives) {
    if (item?.siteKey !== 'gk' || item.recordKind !== 'conversation' ||
        (item.sessionKey || item.recordKey) !== `gk-${record}-q${index}`) continue;
    const {messages, meta} = item.payload || {};
    if (!Array.isArray(messages)) continue;
    const excluded = new Set();
    let last;
    for (const m of messages) {
      if (!m?.id || !m.content || typeof m.content !== 'string') continue;
      if (m.role === 'user') {
        last = m.id;
        if (m.content.startsWith(marker)) { excluded.add(m.id); continue; }
      } else if (m.role === 'assistant') {
        const replyTo = meta?.replyTo?.[m.id] || last;
        if (!replyTo || excluded.has(replyTo)) continue;
      } else continue;
      rows.set(m.id, {id:m.id, captureScope:scope, role:m.role, content:m.content,
        kind:'chat', createdAt:m.createdAt, replyTo:meta?.replyTo?.[m.id]});
    }
  }
  for (const m of local) if (m?.captureScope === scope) rows.set(m.id, m);
  return [...rows.values()];
}

export function attemptsFor(key, scope, operations, archives, local) {
  const [record, index] = key.split('#');
  const result = new Map(), requests = new Map(), replies = [], other = new Set();
  // Older requests lacked a parent. Only use a preceding same-session submission
  // when both the exact quoted turn and the original grading instruction survive.
  const previous = new Map();
  const ordered = [...operations].sort((a,b)=>(Date.parse(a.occurredAt)||0)-(Date.parse(b.occurredAt)||0));
  for (const op of ordered) {
    if (!scope || op.scope !== scope || op.siteKey !== 'gk' ||
        op.resourceKey !== `question:${record}:${index}` || !op.operationId) continue;
    if (op.action === 'question.submit') other.add(op.operationId);
    if (op.action === 'answer.submit' && typeof op.content?.text === 'string') {
      result.set(op.operationId, { id:op.operationId, at:op.occurredAt, text:op.content.text, session:op.sessionKey });
    }
    if (op.action === 'ai.request' && op.content?.taskType === 'feedback') {
      const original = previous.get(op.sessionKey);
      const prompt = op.content.prompt;
      const match = !op.parentOperationId && op.sessionKey && original?.action==='answer.submit' &&
        original.resourceVersion===op.resourceVersion && Date.parse(original.occurredAt)<Date.parse(op.occurredAt) &&
        typeof prompt==='string' && prompt.includes('学生：'+marker+original.content?.text+'\n\n') &&
        prompt.includes('【任务】请对学生当前的答案做批改') && !prompt.includes('【任务】请重新给出本题');
      requests.set(op.operationId,match ? {...op,parentOperationId:original.operationId} : op);
    }
    if (['ai.request','answer.submit','question.submit'].includes(op.action)) previous.set(op.sessionKey,op);
    if (op.action === 'assistant.reply' && op.status === 'succeeded' && op.content?.text) replies.push(op);
  }
  for (const reply of replies) {
    const request = requests.get(reply.parentOperationId);
    const row = request && result.get(request.parentOperationId);
    if (row && row.session === request.sessionKey && row.session === reply.sessionKey) row.reply = reply.content.text;
  }
  const add = (messages, source, links={}) => {
    if (!Array.isArray(messages)) return;
    messages.forEach((m, i) => {
      if (m?.role !== 'user' || typeof m.content !== 'string' || !m.content.startsWith(marker) || m.kind === 'chat') return;
      const id = m.id || source + '-' + i;
      if (other.has(id)) return;
      const row = result.get(id) || {id, text:m.content.slice(marker.length), at:m.createdAt};
      const paired = messages.find(n=>n?.role==='assistant' && (n.replyTo || links?.[n.id])===id);
      if (!row.reply && paired) row.reply = paired.content;
      const next = messages[i+1];
      if (!row.reply && next?.role==='assistant' && !next.replyTo && !links?.[next.id]) row.nearby = next.content;
      result.set(id, row);
    });
  };
  for (const item of archives) {
    if (item.siteKey === 'gk' && item.recordKind === 'conversation' &&
        (item.sessionKey || item.recordKey) === `gk-${record}-q${index}`) add(item.payload?.messages, 'archive-' + item.id, item.payload?.meta?.replyTo);
  }
  add(local, 'local');
  return [...result.values()].sort((a,b) => (Date.parse(a.at)||0) - (Date.parse(b.at)||0));
}

// The same question can be edited in many tabs. A submission consumes only
// the exact saved revision it cites. Old unlinked saves stay available.
export function remoteDrafts(operations,scope,resourceKey) {
  const revisions = new Map(), consumed = new Set();
  for (const op of operations) {
    if (!scope || op.scope!==scope || op.siteKey!=='gk' || op.resourceKey!==resourceKey || !op.operationId) continue;
    const kind = op.action==='answer.save' ? 'student_answer' : op.context?.contentOrigin;
    if (['answer.save','draft.edit'].includes(op.action) && ['student_answer','student_chat_draft'].includes(kind)) {
      revisions.set(op.operationId, {kind,text:op.content?.text});
      if (op.revisesOperationId) consumed.add(op.revisesOperationId);
    }
    if (['answer.submit','question.submit'].includes(op.action) && op.parentOperationId) consumed.add(op.parentOperationId);
  }
  return [...revisions].filter(([id,row])=>row.text&&!consumed.has(id)).map(([,row])=>row);
}

// Each editor writes its own slot, superseding only the exact revision it opened.
// A sibling edit stays available even after another tab submits the same text.
export function draftStore(storage, prefix, uuid, backup) {
  const opened = new Map(), pending = new Map(), retired = new Set();
  function reconcile(operations,scope) {
    // The tab backup can disappear while the older disk slot survives. The
    // account journal is authoritative only for the exact revisions it links.
    for (const op of operations) {
      if (!scope || op.scope!==scope || op.siteKey!=='gk') continue;
      if (['answer.save','draft.edit'].includes(op.action) && op.revisesOperationId) retired.add(op.revisesOperationId);
      if (['answer.submit','question.submit'].includes(op.action) && op.parentOperationId) retired.add(op.parentOperationId);
    }
  }
  const obsolete = row => !!row?.operationId && retired.has(row.operationId);
  function heads(key) {
    const name = prefix + 'draft:' + key + ':', rows = new Map(), replaced = new Set();
    for (const store of [storage,backup]) {
      try {
        for (let i=0;i<store?.length;i++) {
          const k = store.key(i);
          if (!k?.startsWith(name)) continue;
          const row = JSON.parse(store.getItem(k));
          if (row?.id && typeof row.text === 'string') rows.set(k,row);
        }
      } catch { /* Storage can be disabled. Current edits remain in memory. */ }
    }
    for (const [k,row] of pending) if (k.startsWith(name)) rows.set(k,row);
    for (const row of rows.values()) if (row.parent) replaced.add(row.parent);
    return [...rows.values()].filter(r=>!replaced.has(r.id) && !obsolete(r)).sort((a,b)=>b.time-a.time);
  }
  function open(key) {
    const rows = heads(key);
    const row = rows.find(r=>!r.sent && r.text) || rows[0];
    opened.set(key, {slot:uuid(), parent:row?.id, row});
    return row;
  }
  function write(key, text, sent = false, operationId = '') {
    if (!opened.has(key)) open(key);
    const edit = opened.get(key);
    // Once committed, leave the link to its parent intact on further edits.
    if (edit.row?.sent) {
      edit.slot = uuid();
      edit.parent = edit.row.id;
    }
    const row = {id:uuid(), operationId, text, sent, time:Date.now(), parent:edit.parent};
    // A quota failure must never change which operation a submit cites.
    edit.row = row;
    const name = prefix+'draft:'+key+':'+edit.slot;
    pending.set(name,row);
    try {
      storage.setItem(name,JSON.stringify(row));
      pending.delete(name);
      try { backup?.removeItem(name); } catch {}
    } catch (error) {
      try { backup?.setItem(name,JSON.stringify(row)); } catch {}
      throw error;
    }
    return row.id;
  }
  return {open, heads, write, reconcile, obsolete, current:key=>opened.get(key)?.row};
}

export async function openWorkspace({ready, invalidate, refresh}) {
  const recorder = window.BdfzLearningRecords;
  recorder?.manageLifecycle?.();
  const markerKey = 'gk:active-workspace';
  let closed = false, generation = 0, checking = true, owner, scope, markerValue;
  let storage, retry, inFlight, siblingMarker;
  let opening, triedStartup = false;
  let autoRetry = true, retryable = true;
  try { storage = window.localStorage; } catch {}
  const notice = document.getElementById('practice-notice');
  const message = notice.querySelector?.('[role="status"]') || notice;
  const preview = notice.querySelector?.('details');
  const sync = document.getElementById('learning-record-notice');
  // The opening sequence waits for its own foreground check after suspension.
  let resumeOpening;
  const whenActive = () => {
    if (!same() || !checking) return Promise.resolve(!closed);
    return new Promise(resolve => { resumeOpening = resolve; });
  };
  let reopenDialog, restoreField;
  const cover = (value, returning = false) => {
    if (returning && document.activeElement?.matches?.('#main textarea, #main input, #custom-dialog textarea, #custom-dialog input')) {
      restoreField = document.activeElement;
    }
    // A modal makes everything outside it inert, including the reconnect button.
    if (value) {
      const modal = document.querySelector?.('#custom-dialog[open], #print-dialog[open]');
      if (modal) {
        reopenDialog = modal;
        modal.close();
      }
    }
    // Default to hiding everything. On return CSS can reveal only the public
    // reader and static labels. The entire practice remains inert until verified.
    notice.classList?.toggle('practice-locked', value && !returning);
    notice.classList?.toggle('practice-returning', returning);
    for (const node of document.querySelectorAll('#main,#catalog,#catalog-backdrop,#custom-dialog,.site-header')) {
      node.inert = value;
      node.style.visibility = value && !(returning && node.classList?.contains('site-header')) ? 'hidden' : '';
    }
    // A recorder failure is a separate problem. Never offer a save as an identity retry.
    if (sync?.style) sync.style.display = value ? 'none' : '';
    if (!value && reopenDialog) {
      reopenDialog.showModal();
      reopenDialog = null;
    }
    if (!value && restoreField) {
      if (restoreField.isConnected && document.activeElement===document.body) restoreField.focus({preventScroll:true});
      restoreField = null;
    }
  };
  const stop = () => {
    if (closed) return;
    closed = true;
    restoreField = null;
    opening = null;
    resumeOpening?.(false);
    resumeOpening = null;
    if (preview) preview.hidden = true;
    generation++;
    const wake = retry;
    retry = null;
    cover(true);
    recorder?.invalidate();
    invalidate();
    notice.hidden = false;
    message.textContent = '登录状态有变，当前内容已隐藏。';
    const link = document.createElement('a');
    link.href = location.href;
    link.textContent = '重新打开练习';
    message.append(link);
    if (markerValue===undefined) wake?.();
  };
  const pause = (action, slow = false) => {
    if (closed) return;
    checking = true;
    cover(true, markerValue!==undefined);
    retry = action;
    notice.hidden = false;
    if (markerValue===undefined) {
      message.textContent = autoRetry && retryable && window.navigator?.onLine!==false
        ? '连接中断，正在自动重试…'
        : '暂时连不上练习，请保留原页面。';
      if (preview) preview.hidden = false;
    } else {
      message.textContent = slow ? '连接较慢，练习已保留。' : '暂时无法恢复练习，请检查网络后重试。';
    }
    const button = document.createElement('button');
    button.id = 'practice-retry';
    button.type = 'button';
    button.className = 'secondary-btn';
    button.textContent = '重新连接';
    button.onclick = reconnect;
    message.append(button);
  };
  function reconnect() {
    if (!retry || closed || document.hidden) return;
    const action = retry;
    retry = null;
    if (markerValue===undefined) message.textContent = '正在打开练习…';
    action();
  }
  cover(true);
  window.addEventListener('bdfz:session-invalidated', () => {
    try { storage?.setItem(markerKey, crypto.randomUUID()); } catch {}
    stop();
  });
  window.addEventListener('storage', e => {
    if (e.key === null) return stop();
    if (e.key !== markerKey || e.newValue === markerValue) return;
    // Another tab may finish the very same startup first. Defer only a
    // well-formed workspace marker, never a removal or a revocation nonce.
    if (markerValue===undefined && (e.newValue==='guest' || /^[a-f0-9]{64}$/.test(e.newValue))
        && (!siblingMarker || siblingMarker===e.newValue)) {
      siblingMarker = e.newValue;
      return;
    }
    stop();
  });
  window.addEventListener('online', () => {
    if (retry && (markerValue!==undefined || (autoRetry && retryable))) reconnect();
    else if (markerValue!==undefined) resume();
  });

  // A transport error, a missing response and an explicit signed-out session are distinct.
  const bounded = async (read, ms) => {
    let timer;
    try {
      return await Promise.race([read(), new Promise(resolve => { timer = setTimeout(()=>resolve(null), ms); })]);
    } catch (err) {
      if ([401,403].includes(err?.status) || err?.code==='LEARNING_LOGIN_REQUIRED') stop();
      if (err?.retryAfterSeconds || (err?.status && err.status<500)) retryable = false;
      return null;
    } finally { clearTimeout(timer); }
  };
  const sessionOwner = s => s?.authenticated === true ? s.user?.slug || null : s?.authenticated === false ? '' : null;
  // Opening and returning tolerate the full SDK deadline. Keep the shorter write guard.
  const session = async () => sessionOwner(await bounded(()=>window.BdfzIdentity?.getSession?.(), checking ? 12000 : 6000));
  // Give an already running preparation time to finish. Never fall back to an
  // anonymous workspace (or broadcast a guest marker) on an inconclusive read.
  const readScope = startup => bounded(async () => {
    if (!startup && recorder?.scope) return recorder.scope;
    if (recorder?.prepareWorkspace) return (await recorder.prepareWorkspace(startup))?.scope || null;
    if (!recorder?.prepare) return ready();
    return (await recorder.prepare())?.scope || null;
  }, 20000);
  const same = () => {
    if (closed) return false;
    try { if (storage && storage.getItem(markerKey)!==markerValue) stop(); } catch {}
    if (recorder?.scope && recorder.scope!==scope) stop();
    if (opening && (!opening.current() || recorder?.scope!==scope)) stop();
    return !closed;
  };
  let signed = false;
  function reveal() {
    retry = null;
    checking = false;
    resumeOpening?.(true);
    resumeOpening = null;
    if (preview) {
      preview.hidden = true;
      notice.scrollTop = 0;
    }
    notice.hidden = signed;
    message.textContent = signed ? '' : '身份未确认。仅在本页暂存，登录后请重新打开练习。';
    cover(false);
    // Neither a busy IndexedDB inbox nor a failed sync is a login failure.
    if (signed && recorder?.prepareWorkspace) void recorder.resume().catch(()=>{});
  }

  // One server session binds the opening records and the recorder context.
  // A legacy SDK/server or a retry still verifies around the context request.
  async function start() {
    if (closed) return false;
    let startup;
    if (!triedStartup && recorder?.prepareWorkspace && window.BdfzIdentity?.takePracticeStartup) {
      triedStartup = true;
      // Distinguish unsupported (resolved null) from timeout / network failure.
      const result = await bounded(async()=>({snapshot:await window.BdfzIdentity.takePracticeStartup('gk')}),12000);
      if (!result || closed) return false;
      startup = result.snapshot;
      if (startup && !startup.current()) return false;
    }
    const first = startup ? sessionOwner(startup.session) : await session();
    if (closed || first===null) return false;
    if (owner!==undefined && owner!==first) { stop(); return false; }
    owner = first;
    const initial = owner ? await readScope(startup) : null;
    if (closed || (owner && !initial)) return false;
    if (scope && scope!==initial) { stop(); return false; }
    scope = initial;
    if (startup) {
      if (!startup.current()) return false;
      if (owner && (startup.context?.scope!==scope || recorder.scope!==scope)) { stop(); return false; }
      opening = owner ? startup : null;
      return true;
    }
    const second = await session();
    if (closed || second===null) return false;
    if (second!==owner || (owner && recorder?.scope!==initial)) { stop(); return false; }
    return true;
  }
  notice.hidden = false;
  while (!closed) {
    retryable = true;
    message.textContent = '正在打开练习…';
    // A slow response is still useful. Offer public papers without opening
    // the private workspace or writing any guest marker.
    const slow = setTimeout(()=>{
      if (closed) return;
      message.textContent = '仍在确认登录状态，请保留原页面。';
      if (preview) preview.hidden = false;
    }, 2500);
    const ok = await start();
    clearTimeout(slow);
    if (closed) return null;
    if (ok) break;
    if (!window.BdfzIdentity || !recorder) {
      message.textContent = '登录服务暂时无法加载。';
      if (preview) preview.hidden = false;
      const link = document.createElement('a');
      link.href = location.href;
      link.textContent = '重新加载';
      message.append(link);
      return null;
    }
    // One automatic retry per new page. Online, foreground and the button
    // share a single wake-up. A rejection or logout cannot be retried here.
    await new Promise(resolve=>{
      let timer;
      const wake = () => {
        clearTimeout(timer);
        window.removeEventListener('focus', foreground);
        document.removeEventListener?.('visibilitychange', foreground);
        autoRetry = false;
        resolve();
      };
      const foreground = () => { if (window.navigator?.onLine!==false) reconnect(); };
      pause(wake);
      if (autoRetry && retryable) {
        window.addEventListener('focus', foreground);
        document.addEventListener('visibilitychange', foreground);
        timer = setTimeout(foreground, 800);
      }
    });
    if (!closed && owner) recorder.invalidate();
  }
  if (closed) return null;
  if (siblingMarker && siblingMarker!==(scope || 'guest')) { stop(); return null; }
  signed = !!(owner && scope);
  let guest = crypto.randomUUID();
  try {
    if (signed) sessionStorage.removeItem('gk:guest');
    else {
      guest = sessionStorage.getItem('gk:guest') || guest;
      sessionStorage.setItem('gk:guest',guest);
    }
  } catch {}
  const prefix = 'gk:v2:' + (signed ? scope : guest) + ':';
  markerValue = signed ? scope : 'guest';
  try { storage?.setItem(markerKey, markerValue); } catch {}

  let focusedReturn = false;
  const suspend = () => {
    if (closed) return;
    focusedReturn = false;
    generation++;
    opening = null;
    checking = true;
    inFlight = null;
    notice.hidden = true;
    message.textContent = '';
    cover(true, true);
  };
  async function verify(n) {
    const current = () => n===generation && same();
    const next = await session();
    if (!current()) return false;
    if (next===null) return null;
    if (next!==owner) { stop(); return false; }
    if (signed && !recorder?.scope) {
      const actual = await readScope();
      if (!current()) return false;
      if (!actual) return null;
      if (actual!==scope) { stop(); return false; }
      // A slow recorder can finish after another account has signed in.
      const last = await session();
      if (!current()) return false;
      if (last===null) return null;
      if (last!==owner) { stop(); return false; }
    }
    return current();
  }
  async function confirm() {
    if (!same() || checking) return false;
    const n = generation;
    const ok = await verify(n);
    if (ok===null && n===generation) { suspend(); pause(resume); }
    return ok===true && n===generation && !checking;
  }
  function resume() {
    if (closed || document.hidden || inFlight) return;
    suspend();
    const n = generation;
    retry = null;
    if (signed) recorder.invalidate();
    else if (recorder?.scope) { stop(); return; }
    // A slow check may still succeed. Offer a retry without destroying its result.
    const slow = setTimeout(()=>{
      if (n===generation) pause(()=>{ inFlight = null; resume(); }, true);
    }, 4000);
    inFlight = verify(n).then(ok=>{
      if (closed || n!==generation || document.hidden) return;
      if (ok) {
        focusedReturn = document.hasFocus?.() === true;
        reveal();
      } else pause(resume);
    }).finally(()=>{
      clearTimeout(slow);
      if (n===generation) inFlight = null;
    });
  }
  // Visibility, pageshow and focus can describe the same return, even after
  // verification finishes. A real departure always disarms this deduplication.
  function foreground() {
    if (closed || document.hidden || (focusedReturn && !checking && same())) return;
    resume();
  }
  window.addEventListener('blur', ()=>{ focusedReturn = false; });
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', e=>{ if(e.persisted) foreground(); });
  window.addEventListener('focus', foreground);
  document.addEventListener('visibilitychange', ()=>document.hidden ? suspend() : foreground());
  if (document.hidden) suspend(); else reveal();
  const history = {operations:[], archives:[], progress:new Map(), after:0, partial:false, loading:false};
  const read = async path => {
    if (!signed || !same()) return null;
    try {
      const response = await window.BdfzIdentity.api(path);
      if (await confirm()) return response;
      history.partial = true;
    } catch (err) {
      if ([401,403].includes(err.status)) stop();
      history.partial = true;
    }
    return null;
  };
  // Initial reads come from a single bound session or from independent
  // requests followed by an owner check. Later pages always check afresh.
  const archivesPath = '/api/data-records?site=gk&kind=conversation&limit=200';
  const operationsPath = cursor => '/api/learning-operations?siteKey=gk&limit=100&after=' + cursor;
  function applyArchives(res) {
    history.archives = Array.isArray(res?.records) ? res.records : [];
    if (!Array.isArray(res?.records) || history.archives.length===200) history.partial = true;
  }
  function applyPage(res) {
    if (!Array.isArray(res?.items)) { history.partial = true; return false; }
    for (const item of res.items) {
      const op = item?.operation;
      if (item.siteKey==='gk' && op?.scope===scope && ['answer.submit','question.submit','ai.request','assistant.reply','answer.save','draft.edit'].includes(op.action)) history.operations.push(op);
    }
    if (res.nextCursor!==null && !(Number.isSafeInteger(res.nextCursor) && res.nextCursor>history.after)) {
      history.partial = true;
      return false;
    }
    history.after = res.nextCursor;
    return true;
  }
  function finishRead() {
    history.loading = false;
    if (same() && !checking) {
      drafts.reconcile(history.operations,scope);
      refresh();
    }
  }
  function applyInitial({progress,conversation,events,operations},needPosition) {
    applyArchives(conversation);
    for (const page of operations) if (!applyPage(page)) break;
    if (!progress?.items || (needPosition && !events?.records)) history.partial = true;
    return {progress, events};
  }
  async function loadInitial(needPosition) {
    if (!signed || history.loading || checking || !same()) return null;
    if (opening) {
      const startup = opening;
      opening = null;
      try { return applyInitial(startup,needPosition); }
      finally { finishRead(); }
    }
    const n = generation;
    const valid = () => n===generation && same() && !checking;
    history.loading = true;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && setTimeout(()=>controller.abort(), 8000);
    const request = async path => {
      try { return await window.BdfzIdentity.api(path, {signal:controller?.signal}); }
      catch (error) {
        if ([401,403].includes(error?.status)) { stop(); controller?.abort(); }
        return null;
      }
    };
    try {
      const other = Promise.all([
        request('/api/progress?site=gk'), request(archivesPath),
        needPosition ? request('/api/data-records?site=gk&kind=event&limit=200') : undefined,
      ]);
      // Only cursors depend on the preceding page. Stage up to the same four pages.
      const ops = [];
      let after = 0;
      while (ops.length < 4 && valid()) {
        const page = await request(operationsPath(after));
        ops.push(page);
        if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.nextCursor) || page.nextCursor<=after) break;
        after = page.nextCursor;
      }
      const [progress, archives, events] = await other;
      if (!valid() || !await confirm() || !valid()) { history.partial = true; return null; }
      return applyInitial({progress,conversation:archives,events,operations:ops},needPosition);
    } finally {
      if (controller) clearTimeout(timer);
      finishRead();
    }
  }
  async function load() {
    if (!signed || history.loading || !same()) return;
    history.loading = true;
    try {
      if (history.after===0) applyArchives(await read(archivesPath));
      for (let page=0; page<4 && history.after!==null && same(); page++) {
        if (!applyPage(await read(operationsPath(history.after)))) break;
      }
    } finally { finishRead(); }
  }
  let backup;
  try { backup = window.sessionStorage; } catch {}
  const drafts = draftStore(storage, prefix, ()=>crypto.randomUUID(), backup);
  function show(key, local, completed) {
    const box = document.getElementById('attempt-history');
    if (!same() || !box) return;
    const attempts = attemptsFor(key,scope,history.operations,history.archives,local);
    const progress = history.progress.get(key);
    const add = (tag,text) => {
      const el = document.createElement(tag);
      el.textContent = text;
      box.append(el);
      return el;
    };
    box.replaceChildren();
    add('summary', '历次作答（'+attempts.length+'）'+(completed?' · 本卷已完成':'')+(progress?.done?' · 本题已完成':''));
    for (const [i,row] of attempts.entries()) {
      const at = Date.parse(row.at);
      add('h4', '第 '+(i+1)+' 次'+(Number.isFinite(at)?' · '+new Date(at).toLocaleString('zh-CN'):''));
      add('p','原答\n'+row.text);
      add('p', row.reply ? '批阅完成\n'+row.reply : '暂无可核对的批阅结果');
      if (!row.reply && row.nearby) add('p','相邻回复（对应关系待核对）\n'+row.nearby);
    }
    const resourceKey='question:'+key.replace('#',':');
    if (history.after===null) {
      for (const row of remoteDrafts(history.operations,scope,resourceKey)) {
        const label = row.kind==='student_answer'?'账号作答草稿':'账号提问草稿';
        add('p', label+'（保存版本）\n'+row.text);
      }
    }
    if (progress?.text) add('p','账号最近保存的答案\n'+progress.text);
    for (const [type,label] of [['answer','作答'],['ask','提问']]) {
      try {
        const field = type+':'+key;
        for (const r of drafts.heads(field)) {
          if (!r.sent && r.text && r.id!==drafts.current(field)?.id) add('p','其他分页的'+label+'草稿\n'+r.text);
        }
      } catch { history.partial=true; }
    }
    if (history.partial) add('p','部分记录暂未载入，请保留本机草稿。');
    if (signed && history.after!==null) {
      const more = add('button', history.loading?'正在读取…':'继续读取记录');
      more.type='button';
      more.disabled=history.loading;
      more.onclick=load;
    }
    box.hidden = false;
  }
  const conversation = (key, local) => same() ? chatFor(key, scope, history.archives, local) : [];
  return {signed,scope,prefix,same,confirm,read,whenActive,loadInitial,load,show,history,drafts,conversation,active:()=>same()&&!checking};
}
