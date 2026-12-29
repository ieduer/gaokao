import { mountQuestionParts, questionParts } from './question-parts.js?v=20261028-question-blanks';
import { renderQuestionBlanks } from './question-blanks.js';
/* AI 高考 — 新前端
 * 单页：目录 / 原文 / 题目 / AI 答案 / 用户答案 / 对话
 * - 简体中文界面
 * - data/all.json 已带 ai_answers / annotations 字段（由 scripts/generate-content.mjs 生成）
 * - 用户登录态由 https://my.bdfz.net/site-auth.js 注入的 BdfzIdentity 提供
 *   - 进度: syncProgress
 *   - 答案文本: syncProgress meta.text
 *   - 对话存档: recordConversation
 *   - 偏好/最后位置: recordEvent
 */

import { answerVersionSpecs, versionsForQuestion, reviewForQuestion } from './answer-versions.js';

const SITE_KEY = "gk";
// Same-origin AI route (functions/api/ai.js, 2026-11-18): the site's own function calls the shared gateway as a verified
// caller, so an explanation or a review is answered by Claude first, then OpenAI, then Gemini.
const AI_URL = "/api/ai";
const DISCUSSION_API = "/api/question-discussions";
// Exact data/all.json bytes, including the reversible source-review overlays.
let SOURCE_CONTENT_VERSION = null;
// Each loaded record keeps the version of the catalog (or full corpus) whose verified bytes it came from.
const recordContentVersion = new WeakMap();
const CONTENT_CATALOG_URL = "data/catalog.json";
const CONTENT_CATALOG_SCHEMA = "gk-content-catalog-v1";
const contentStore = { catalog: null, summaries: null, loaded: new Map(), pending: new Map(), lite: new WeakSet(), navigation: 0 };

const TYPES = [
  { key: "feilian",     label: "非连文本" },
  { key: "guwen",       label: "古文" },
  { key: "shici",       label: "诗词" },
  { key: "lunyu",       label: "论语" },
  { key: "moxie",       label: "默写" },
  { key: "honglou",     label: "红楼梦" },
  { key: "sanwen",      label: "散文" },
  { key: "yuyanjichu",  label: "语言基础运用" },
  { key: "weixiezuo",   label: "微写作" },
  { key: "dazuowen",    label: "大作文" },
];

const THEMES = ["mono"];

/* =========================================================
 * 全局状态
 * ======================================================= */
const state = {
  data: [],
  byId: new Map(),
  currentRecord: null,
  currentQIndex: null,
  readProgress: {},        // { recordId: 'in_progress' | 'done' }
  userAnswers: {},         // { 'recordId#qIndex': text }
  conversations: {},       // { 'recordId#qIndex': [{role,content}] }
  conversationKey: "",
  isThinking: false,
  catalogMode: "type",     // 'type' | 'year'
  discussionLoadSeq: 0,
  identityAuthenticated: false,
};

/* =========================================================
 * 工具
 * ======================================================= */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function getIdentity() { return window.BdfzIdentity || null; }

function getAuthedIdentity() {
  const id = getIdentity();
  return currentPage() && state.identityAuthenticated && id && typeof id === "object" ? id : null;
}

let workspace, restoring = false;
const currentPage = () => !workspace || workspace.same();
const storageName = name => (workspace?.prefix || '') + name;
async function confirmed() {
  return !workspace || await workspace.confirm();
}
function clearPractice() {
  state.identityAuthenticated = false;
  state.conversations = {};
  state.readProgress = {};
  state.currentRecord = null;
  state.conversationKey = '';
  state.byId.clear();
  state.discussionLoadSeq++;
  lastDetailedDrafts.clear();
  if (workspace) {
    workspace.history.operations.length = workspace.history.archives.length = 0;
    workspace.history.progress.clear();
  }
  $("#custom-dialog")?.close();
  for (const el of $$('main textarea, main input, #custom-dialog textarea, #custom-dialog input')) el.value = '';
  for (const el of $$('#chat-messages,#attempt-history,#questions,#active-question,#catalog-tree,#ai-answer-body,#passage')) el.replaceChildren();
}
function refreshAfterRead() {
  if (!state.currentRecord || !state.conversationKey || !currentPage()) return;
  // A later cursor may supersede a draft opened earlier. Never replace a new edit.
  for (const [kind,selector] of [['answer','#user-answer'],['ask','#chat-input']]) {
    const field=kind+':'+state.conversationKey;
    const row=readDraft(field), input=$(selector);
    if (!workspace.drafts.obsolete(row) || row.text!==input?.value) continue;
    const next=readDraft(field,true);
    input.value=kind==='ask' && next?.sent ? '' : next?.text || '';
    if (kind==='answer') {
      input._unmountQuestionParts?.();
      const rec=state.currentRecord;
      const q=rec.questions?.find(x=>Number(x.qIndex)===state.currentQIndex);
      if (q) mountQuestionParts(input,q,(_text,start,end)=>renderQuestionBody(rec,q,{start,end}));
      setText($('#answer-status'), input.value ? '已自动保存' : '');
    }
  }
  showHistory();
}

function showHistory() {
  if (!workspace || !state.currentRecord || !state.conversationKey) return;
  const key = state.conversationKey;
  const source = currentQuestionIdentity().sourceRecordId;
  workspace.show(key, state.conversations[key] || [], state.readProgress[state.currentRecord.id] === 'done' || state.readProgress[source]==='done');
}

// Full learning capture is independent of the legacy mutable display archive.
let detailedSession = '';
const lastDetailedDrafts=new Map();
function detailedContext(captureScope=window.BdfzLearningRecords?.scope || null) {
  const identity = currentQuestionIdentity();
  detailedSession ||= window.BdfzLearningRecords?.id() || `gk-session-${Date.now()}`;
  const reviewed = identity?.sourceRecord && (getReviewedQuestion(identity.sourceRecord, identity.sourceQIndex) || reviewForQuestion(identity.sourceRecord, identity.sourceQIndex));
  const contentVersion = identity?.sourceRecord ? recordContentVersion.get(identity.sourceRecord) : null;
  if (reviewed && !contentVersion) throw new Error('Source content has not finished loading');
  const resourceVersion = reviewed ? contentVersion : 'git-tree-sha1:3487023148584d9f649a91dbf0dd6a691065b124';
  return { sessionKey:detailedSession, resourceKey:`question:${identity?.sourceRecordId || 'unselected'}:${identity?.sourceQIndex || 0}`, resourceVersion, captureScope, sourceContext:{recordId:identity?.sourceRecordId || null,qIndex:identity?.sourceQIndex || null} };
}
function detailedCapture(action,content,options={},context=detailedContext()) {
  const service=window.BdfzLearningRecords;
  if(!service || (workspace && (!workspace.same() || context.captureScope!==workspace.scope)))return null;
  const operation=service.build(action,content,context,options),saved=service.record(operation);
  saved.catch(()=>{});return {operation,saved};
}
let detailedDraftChain=Promise.resolve();
function detailedDraft(text,kind,inputType='',prior) {
 const run=context=>{
  const key=[context.captureScope,context.sessionKey,context.resourceKey,kind].join(':');
  const capture=detailedCapture('draft.edit',{text,inputType},{contentOrigin:kind,revisesOperationId:prior ?? lastDetailedDrafts.get(key) ?? ''},context);
  if(capture)lastDetailedDrafts.set(key,capture.operation.operationId);
  return capture?.operation.operationId;
 };
 const initial=detailedContext();
 if(initial.captureScope)return run(initial);
 // Serialized so revision links keep their order while an early draft waits for the recorder scope.
 detailedDraftChain=detailedDraftChain.then(()=>readyCaptureScope(1500)).then(scope=>run({...initial,captureScope:scope}),()=>run(initial));
}
// The question, version, time and operation are fixed when the question is shown; only the owner may resolve later.
// At page load and right after a window focus the recorder is still being prepared, so wait for it (bounded) instead
// of storing a row no one owns. A scope other than the one this page last recorded under (an account switch) is not
// adopted: that exposure stays unattributed.
let lastExposureScope=null;
function detailedExposure(content) {
 const context=detailedContext(),options={actor:'system',contentOrigin:'source_text',occurredAt:new Date().toISOString(),operationId:window.BdfzLearningRecords?.id()};
 const capture=scope=>{if(scope)lastExposureScope=scope;detailedCapture('question.exposure',content,options,{...context,captureScope:scope});};
 if(context.captureScope){capture(context.captureScope);return;}
 const previous=lastExposureScope;
 readyCaptureScope().then(scope=>capture(scope&&(!previous||scope===previous)?scope:null),()=>capture(null));
}
function detailedMessage(role,content,captureScope=window.BdfzLearningRecords?.scope||null) {
  return {captureScope,id:window.BdfzLearningRecords?.id() || `gk-message-${Date.now()}-${Math.random()}`,createdAt:new Date().toISOString(),role,content};
}
// The recorder's scope exists only after prepare() has resolved. site-auth.js loads asynchronously, so the
// prepare() started at page load can fail with LEARNING_RECORDER_NOT_READY and was never retried; the first
// ask then captured a null scope and stayed unattributed for good (the recorder never adopts ownerless rows).
// A focus event also re-identifies the recorder. Wait for it, bounded; a signed-out reader stays unattributed.
async function readyCaptureScope(timeoutMs=4000) {
 if(workspace && !workspace.signed)return null;
 const service=window.BdfzLearningRecords;
 if(!service)return null;
 if(service.scope)return service.scope;
 const deadline=Date.now()+timeoutMs;
 while(Date.now()<deadline){
  try{
   const remaining=Math.max(0,deadline-Date.now());
   const recorder=await Promise.race([service.prepare(),new Promise(resolve=>setTimeout(()=>resolve(null),remaining))]);
   return recorder?.scope||service.scope||null;
  }catch(error){
   if(error?.code==='LEARNING_LOGIN_REQUIRED')return null;
   await new Promise(resolve=>setTimeout(resolve,250));
  }
 }
 return service.scope||null;
}
function initDetailedCapture() {
 const service=window.BdfzLearningRecords;if(!service)return;
 const notice = document.getElementById('learning-record-notice');
 const message = document.getElementById('learning-record-status');
 const retry = document.getElementById('learning-record-retry');
 function show({status, code}) {
   if (!notice || !message || !retry) return;
   const guest = code === 'LEARNING_LOGIN_REQUIRED';
   if (guest || status === 'saved') {
     notice.hidden = retry.hidden = true;
     message.textContent = '';
     return;
   }
   if (!['pending', 'needs_attention', 'storage_error', 'unattributed'].includes(status)) return;
   if (code === 'LEARNING_RECORDER_NOT_READY') return;
   // One drain may report an unrelated, unowned row after a failed save.
   if (status === 'unattributed' && !notice.hidden && !retry.hidden) return;
   notice.hidden = false;
   retry.hidden = status === 'unattributed';
   message.textContent = ({
     pending: '学习记录待同步，请保持联网。',
     needs_attention: '学习记录同步失败，请保留此页并重试。',
     storage_error: '本机存储异常，请先复制答案，再检查存储空间。',
     unattributed: '本机记录未确认身份，不会自动归入账号。',
   })[status];
 }
 window.addEventListener?.('bdfz:session-invalidated', () => show({code:'LEARNING_LOGIN_REQUIRED'}));
 service.onState(show);
 void readyCaptureScope(15000).catch(()=>{});
 retry?.addEventListener('click', async () => {
   if (retry.disabled || retry.hidden) return;
   retry.disabled = true;
   try {
     await service.retry();
   } catch (error) {
     show({status:'needs_attention', code:error?.code});
   } finally {
     retry.disabled = false;
   }
 });
}
function debounce(fn, ms = 600) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function answerStorageKey(recordId, qIndex) {
  return 'answer:'+recordId+'#'+qIndex;
}

function chatStorageKey(recordId, qIndex) {
  return `gk:chat:${recordId}#${qIndex}`;
}

function discussionNameStorageKey() {
  return "gk:discussion:name";
}

function progressItemKey(recordId, qIndex) {
  return `answer-${recordId}-q${qIndex}`;
}

function setText(node, text) {
  if (node) node.textContent = String(text ?? "");
}

async function copyText(text, successMsg = "已复制") {
  try {
    await navigator.clipboard.writeText(text);
    flashStatus(successMsg);
  } catch (e) {
    console.warn("copy failed", e);
    flashStatus("复制失败，请手动选择");
  }
}

function flashStatus(msg) {
  const node = $("#answer-status");
  if (!node) return;
  node.textContent = msg;
  clearTimeout(flashStatus._t);
  flashStatus._t = setTimeout(() => { node.textContent = ""; }, 2200);
}

function recordLabel(rec) {
  if (!rec) return "高考真题";
  if (rec.isExam) return rec.typeLabel;
  return `${rec.year === 9999 ? "样卷" : rec.year + " 年"} ${rec.typeLabel || rec.key}`;
}

function questionLabel(rec, qIndex) {
  return `${recordLabel(rec)} · 第 ${qIndex} 题`;
}

function questionSourceNotice(q) {
  const source = q?.sourceIdentity;
  if (!source) return "";
  const basis = source.basis === "contemporary_scan" ? "已核当时公布题图" : "依据公开文字转录，原卷扫描待核";
  return `题目来源：${source.year} 年北京卷第 ${source.originalNumber} 题（原题 ${source.sourceScore} 分；${basis}）。此为旧收录入口，原有学习记录和历史分值保留。`;
}

function questionRequiresImage(rec, qIndex) {
  const materials=rec?.isExam ? findExamSectionForQ(rec,qIndex)?.materials : rec?.materials;
  return (materials || []).some(material=>material.image?.required);
}

function questionDisplayScore(rec, qIndex) {
  const q=rec?.questions?.find(q=>Number(q.qIndex)===Number(qIndex));
  const points=reviewForQuestion(rec,qIndex)?.practiceScoring?.total ?? q?.sourceIdentity?.sourceScore ?? q?.score;
  return Number.isFinite(points)&&points>0 ? points : null;
}

function questionScoringNotice(rec, qIndex) {
  const guide=reviewForQuestion(rec,qIndex)?.practiceScoring;
  if(!guide)return "";
  return `练习参考：${guide.components.map(p=>`${p.label} ${p.points}分`).join("；")}。${guide.note}`;
}

function questionIdentity(rec, qIndex) {
  const displayQuestion = (rec?.questions || []).find((q) => Number(q.qIndex) === Number(qIndex)) || null;
  if (rec?.isExam && displayQuestion?.origRecId) {
    const sourceRecord = state.byId.get(displayQuestion.origRecId) || rec;
    return {
      displayQuestion,
      sourceRecord,
      sourceRecordId: displayQuestion.origRecId,
      sourceQIndex: Number(displayQuestion.origQIndex) || 1,
    };
  }
  return {
    displayQuestion,
    sourceRecord: rec,
    sourceRecordId: rec?.id || "unknown",
    sourceQIndex: Number(qIndex) || 1,
  };
}

function activeTypeKey() {
  const rec = state.currentRecord;
  if (!rec) return null;
  if (!rec.isExam) return rec.key;
  return findExamSectionForQ(rec, state.currentQIndex || 1)?.key || null;
}

function currentQuestionIdentity() {
  return questionIdentity(state.currentRecord, state.currentQIndex || 1);
}

/* =========================================================
 * Theme
 * ======================================================= */
function applyTheme(theme = "mono") {
  const nextTheme = THEMES.includes(theme) ? theme : "mono";
  document.documentElement.setAttribute("data-theme", nextTheme);
}

function loadStoredTheme() {
  return "mono";
}

/* =========================================================
 * 数据：加载 / 索引 / 进度
 * ======================================================= */
function applyReviewedSource(record) {
  const review = record.source_review;
  if (!review?.corrections?.length) return record;
  const reject = () => { throw new Error(`${record.id}: invalid source correction`); };
  if (review.schema !== 'gk-answer-review-v1') reject();
  const next = { ...record, materials: record.materials?.map(material => ({ ...material })) };
  const fields = new Set();
  for (const { field, from, to } of review.corrections) {
    if (!/^(topic|material[1-9]\d*)$/.test(field) || fields.has(field)
      || typeof from !== 'string' || !from || typeof to !== 'string' || from.length !== to.length || from === to
      || typeof next[field] !== 'string' || next[field].split(from).length !== 2) reject();
    fields.add(field);
    if (field !== 'topic') {
      const materials = next.materials?.filter(material => material.key === field) || [];
      if (materials.length !== 1 || materials[0].text !== next[field]) reject();
      materials[0].text = materials[0].text.replace(from, to);
    }
    next[field] = next[field].replace(from, to);
  }
  return next;
}

async function loadData() {
  const res = await fetch("data/all.json", { cache: "no-cache" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const raw = await res.text();
  const data = JSON.parse(raw).map(applyReviewedSource);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  SOURCE_CONTENT_VERSION = 'sha256:' + hexDigest(digest);
  for (const rec of data) recordContentVersion.set(rec, SOURCE_CONTENT_VERSION);
  contentStore.catalog = null;
  contentStore.summaries = null;
  state.data = data;
  state.byId = new Map(data.map((rec) => [rec.id, rec]));
  restoreLegacyLocalProgress();
  return data;
}

function hexDigest(buffer) {
  return Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, '0')).join('');
}

// The page reads the catalog and only the parts it opens. An older deployment (after a rollback) has no
// catalog; the full corpus then gives the same version for the same content.
async function loadContent(pendingCatalog = fetchCatalog().catch(() => null)) {
  const catalog = await pendingCatalog;
  if (!catalog) return loadData();
  adoptCatalog(catalog);
  restoreLegacyLocalProgress();
  return state.data;
}

async function fetchCatalog() {
  const res = await fetch(CONTENT_CATALOG_URL, { cache: "no-cache" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const catalog = JSON.parse(await res.text());
  const parts = Array.isArray(catalog?.parts) ? catalog.parts : [];
  const valid = catalog?.schemaVersion === CONTENT_CATALOG_SCHEMA && /^sha256:[a-f0-9]{64}$/.test(catalog.contentVersion)
    && parts.length > 0 && Array.isArray(catalog.records)
    && parts.every(p => Number.isInteger(p?.year) && Number.isInteger(p.bytes) && /^[a-f0-9]{64}$/.test(p.sha256)
      && p.path === `data/parts/${p.year}.${p.sha256.slice(0, 16)}.json`)
    && catalog.records.every(r => typeof r?.id === "string" && parts[r.part]?.year === r.year);
  if (!valid) throw new Error("题库目录格式不符");
  return catalog;
}

// Catalog entries carry only what the catalog, progress restore and default view read. Records already
// loaded stay until their year is opened again under the newer catalog.
function adoptCatalog(catalog) {
  const loaded = new Map(state.data.filter((rec) => !contentStore.lite.has(rec)).map((rec) => [rec.id, rec]));
  contentStore.catalog = catalog;
  contentStore.summaries = new Map(catalog.records.map((entry) => [entry.id, entry]));
  SOURCE_CONTENT_VERSION = catalog.contentVersion;
  state.data = catalog.records.map((entry) => {
    if (loaded.has(entry.id)) return loaded.get(entry.id);
    const { paperComplete, questionCount, part, ...lite } = entry;
    contentStore.lite.add(lite);
    return lite;
  });
  state.byId = new Map(state.data.map((rec) => [rec.id, rec]));
}

// Overlap one public paper with a pending sign-in. Don't read the previous
// position early or install any records before selecting the actual year.
let openingPaper;
function warmDefaultPaper(catalog) {
  const network = window.navigator?.connection;
  if (!catalog || workspace || network?.saveData || /2g/.test(network?.effectiveType)) return;
  const part = catalog.parts.filter(p=>p.year!==9999).sort((a,b)=>b.year-a.year).find(p=>{
    const rows = catalog.records.filter(row=>row.year===p.year);
    return rows.length && rows.every(row=>row.paperComplete);
  }) || catalog.parts[catalog.records[0]?.part]; // same first record fallback as init()
  if (!part) return;
  const bytes = verifiedPart(part);
  openingPaper = {part,bytes};
  bytes.catch(()=>{ if (openingPaper?.bytes===bytes) openingPaper = null; });
}
function fetchPart(part) {
  const warm = openingPaper;
  openingPaper = null;
  return warm?.part.sha256===part.sha256 && warm.part.bytes===part.bytes ? warm.bytes : verifiedPart(part);
}
// Part names are content addresses, so a cached copy is reused. The bytes are always checked: a path a
// newer deployment no longer has is answered with the site HTML and status 200.
async function verifiedPart(part) {
  for (const cache of ["force-cache", "reload"]) {
    const res = await fetch(part.path, { cache }).catch(() => null);
    if (!res?.ok) continue;
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength === part.bytes && hexDigest(await crypto.subtle.digest("SHA-256", bytes)) === part.sha256) return bytes;
  }
  throw new Error(`${part.year} 年题目校验失败`);
}

function loadPart(part) {
  if (!contentStore.pending.has(part.sha256)) {
    contentStore.pending.set(part.sha256, (async () => {
      const records = JSON.parse(new TextDecoder().decode(await fetchPart(part))).map(applyReviewedSource);
      const catalog = contentStore.catalog;
      const index = catalog ? catalog.parts.findIndex((p) => p.sha256 === part.sha256) : -1;
      if (index < 0) return;
      const ids = catalog.records.filter((entry) => entry.part === index).map((entry) => entry.id);
      if (records.length !== ids.length || records.some((rec, i) => rec?.id !== ids[i])) throw new Error(`${part.year} 年题目与目录不符`);
      for (const rec of records) recordContentVersion.set(rec, catalog.contentVersion);
      const byId = new Map(records.map((rec) => [rec.id, rec]));
      state.data = state.data.map((rec) => byId.get(rec.id) || rec);
      for (const rec of records) state.byId.set(rec.id, rec);
      contentStore.loaded.set(part.year, part.sha256);
    })().finally(() => contentStore.pending.delete(part.sha256)));
  }
  return contentStore.pending.get(part.sha256);
}

// If a part no longer verifies because a deploy replaced it, the newer catalog is adopted for further
// loads; parts from two versions are never mixed inside one year.
async function ensureYear(year, navigation = contentStore.navigation) {
  let refreshed = false;
  while (contentStore.catalog && navigation === contentStore.navigation) {
    const part = contentStore.catalog.parts.find((p) => p.year === Number(year));
    if (!part || contentStore.loaded.get(part.year) === part.sha256) return;
    try {
      await loadPart(part);
    } catch (error) {
      if (navigation !== contentStore.navigation) return;
      if (refreshed) throw error;
      refreshed = true;
      const latest = await fetchCatalog();
      // A different selection may already have installed a newer collection.
      if (navigation !== contentStore.navigation) return;
      if (latest.contentVersion === contentStore.catalog.contentVersion) throw error;
      adoptCatalog(latest);
      buildCatalog($("#catalog-search")?.value || "");
    }
  }
}

// Year buttons and the default paper read catalog summaries, so listing a year does not load it.
function yearSummary(year) {
  const records = state.data.filter((rec) => Number(rec.year) === Number(year));
  if (!records.length) return null;
  const summary = (rec) => contentStore.summaries?.get(rec.id) || {
    paperComplete: rec.source_evidence?.paper_complete === true,
    questionCount: (rec.questions?.length ? rec.questions : [{ qIndex: 1 }]).filter((q) => !q.sourceIdentity).length,
  };
  return {
    collectionComplete: records.every((rec) => summary(rec).paperComplete),
    questionCount: records.reduce((n, rec) => n + summary(rec).questionCount, 0),
  };
}

function loadLocalProgress() {
  try {
    state.readProgress = JSON.parse(localStorage.getItem(storageName("gk_progress")) || "{}") || {};
  } catch (_) { state.readProgress = {}; }
}

function saveLocalProgress() {
  try { localStorage.setItem(storageName("gk_progress"), JSON.stringify(state.readProgress)); } catch (_) {}
}

function readDraft(field, open=false) {
  try { return open ? workspace?.drafts.open(field) : workspace?.drafts.current(field); }
  catch { return null; }
}

function writeDraft(field, text, sent=false, operationId) {
  if (!workspace?.same()) return false;
  try { workspace.drafts.write(field, text, sent, operationId); return true; }
  catch { flashStatus("本机保存失败，请先复制草稿"); return false; }
}

function loadLocalAnswer(recordId, qIndex, open=false) {
  return readDraft(answerStorageKey(recordId,qIndex), open)?.text || '';
}

function saveLocalAnswer(recordId, qIndex, text) {
  return writeDraft(answerStorageKey(recordId,qIndex), text);
}

function loadLocalChat(recordId, qIndex) {
  try {
    if (!workspace?.same()) return [];
    const name = chatStorageKey(recordId, qIndex);
    const rows = JSON.parse(localStorage.getItem(storageName(name)) || '[]');
    if (rows.length) return rows;
    // Legacy text alone proves nothing. Only an explicit capture scope can establish ownership.
    if (workspace.signed) return JSON.parse(localStorage.getItem(name)||'[]').filter(m=>m.captureScope===workspace.scope);
  } catch {}
  return [];
}

function saveLocalChat(recordId, qIndex, messages) {
  if (!workspace?.same()) return;
  try {
    const name=storageName(chatStorageKey(recordId, qIndex));
    const rows=new Map(JSON.parse(localStorage.getItem(name)||'[]').map(m=>[m.id,m]));
    for (const message of messages) rows.set(message.id,message);
    localStorage.setItem(name, JSON.stringify([...rows.values()]));
  } catch { flashStatus("对话未能保存到本机"); }
  showHistory();
}

/* =========================================================
 * Catalog
 * ======================================================= */
function buildCatalog(filterText = "") {
  const tree = $("#catalog-tree");
  if (!tree) return;
  tree.innerHTML = "";

  const ft = filterText.trim().toLowerCase();

  if (state.catalogMode === "year") {
    buildCatalogByYear(tree, ft);
  } else {
    buildCatalogByType(tree, ft);
  }
}

function setCatalogOpen(open) {
  const catalog = $("#catalog");
  const toggle = $("#open-catalog-btn");
  const backdrop = $("#catalog-backdrop");
  if (!catalog) return;
  if (open && backdrop) backdrop.hidden = false;
  catalog.classList.toggle("open", Boolean(open));
  catalog.setAttribute("aria-hidden", String(!open));
  document.body.classList.toggle("catalog-open", Boolean(open));
  toggle?.setAttribute("aria-expanded", String(Boolean(open)));
  if (toggle) {
    toggle.setAttribute("aria-label", open ? "关闭题库" : "打开题库");
    toggle.title = open ? "关闭题库" : "打开题库";
  }
  if (open) {
    window.setTimeout(() => $("#catalog-search")?.focus(), 80);
  } else {
    window.setTimeout(() => {
      if (backdrop && !catalog.classList.contains("open")) backdrop.hidden = true;
    }, 200);
    toggle?.focus({ preventScroll: true });
  }
}

function suppressCatalogHover() {
  // 旧版依赖 hover 展开侧栏；新版抽屉只由明确的打开/关闭操作控制。
}

function enableCatalogAccordion(det, tree) {
  det.addEventListener("toggle", () => {
    if (!det.open) return;
    $$(".catalog-group", tree).forEach((group) => {
      if (group !== det) group.open = false;
    });
  });
}

function attachItemClick(li, recordId) {
  li.addEventListener("click", () => {
    selectRecord(recordId);
    setCatalogOpen(false);
    suppressCatalogHover();
    $("#passage")?.focus({ preventScroll: true });
  });
}

function makeCatalogItem(rec, labelText) {
  const li = document.createElement("li");
  li.className = "catalog-item";
  li.dataset.recordId = rec.id;
  li.setAttribute("role", "treeitem");
  li.innerHTML = `<span>${escapeHtml(labelText)}</span><span class="read-dot" aria-hidden="true"></span>`;
  const status = state.readProgress[rec.id];
  if (status === "done") li.classList.add("read");
  else if (status === "in_progress") li.classList.add("in-progress");
  if (state.currentRecord?.id === rec.id) li.setAttribute("aria-current", "true");
  attachItemClick(li, rec.id);
  return li;
}

function buildCatalogByType(tree, ft) {
  const groupsByType = new Map();
  for (const t of TYPES) groupsByType.set(t.key, { ...t, items: [] });

  for (const rec of state.data) {
    const g = groupsByType.get(rec.key);
    if (!g) continue;
    const text = `${rec.year ?? ""} ${rec.typeLabel || ""} ${rec.topic || ""}`.toLowerCase();
    if (ft && !text.includes(ft)) continue;
    g.items.push(rec);
  }

  for (const [, g] of groupsByType) {
    g.items.sort((a, b) => Number(b.year) - Number(a.year));
  }

  let totalShown = 0;
  for (const t of TYPES) {
    const g = groupsByType.get(t.key);
    if (!g.items.length) continue;
    totalShown += g.items.length;

    const det = document.createElement("details");
    det.className = "catalog-group";
    det.open = ft ? true : (activeTypeKey() ? activeTypeKey() === t.key : t.key === "guwen");
    det.innerHTML = `
      <summary>
        <span>${escapeHtml(t.label)}</span>
        <span class="catalog-count">${g.items.length}</span>
      </summary>
    `;
    const ul = document.createElement("ul");
    ul.className = "catalog-items";
    ul.setAttribute("role", "group");
    for (const rec of g.items) {
      const yearText = rec.year === 9999 ? "样卷" : `${rec.year} 年`;
      ul.appendChild(makeCatalogItem(rec, yearText));
    }
    det.appendChild(ul);
    tree.appendChild(det);
    enableCatalogAccordion(det, tree);
  }

  if (totalShown === 0) {
    const empty = document.createElement("p");
    empty.className = "catalog-empty";
    empty.textContent = "未找到匹配的试题";
    tree.appendChild(empty);
  }
}

function buildCatalogByYear(tree, ft) {
  const byYear = new Map();
  for (const rec of state.data) {
    const text = `${rec.year ?? ""} ${rec.typeLabel || ""} ${rec.topic || ""}`.toLowerCase();
    if (ft && !text.includes(ft)) continue;
    if (!byYear.has(rec.year)) byYear.set(rec.year, []);
    byYear.get(rec.year).push(rec);
  }

  if (!byYear.size) {
    const empty = document.createElement("p");
    empty.className = "catalog-empty";
    empty.textContent = "未找到匹配的年份";
    tree.appendChild(empty);
    return;
  }

  const list = document.createElement("div");
  list.className = "catalog-exam-list";
  const years = [...byYear.keys()].sort((a, b) => Number(b) - Number(a));
  for (const year of years) {
    const items = byYear.get(year);
    const exam = yearSummary(year);
    if (!exam) continue;
    const yearText = year === 9999 ? "样卷" : `${year} 年`;
    const examBtn = document.createElement("button");
    examBtn.type = "button";
    examBtn.className = "catalog-exam-btn";
    examBtn.dataset.examYear = String(year);
    examBtn.setAttribute("role", "treeitem");
    examBtn.innerHTML = `
      <span class="catalog-exam-year">${escapeHtml(yearText)}</span>
      <span class="catalog-exam-status">${exam.collectionComplete ? "整套练习" : "已收录题目"}</span>
      <span class="catalog-exam-meta">${items.length} 题型 · ${exam.questionCount} 题</span>
    `;
    examBtn.addEventListener("click", () => {
      selectYearExam(Number(year));
      setCatalogOpen(false);
      $("#active-question")?.focus({ preventScroll: true });
    });
    if (state.currentRecord?.examYear === Number(year)) examBtn.setAttribute("aria-current", "true");
    list.appendChild(examBtn);
  }
  tree.appendChild(list);
}

function refreshCatalogStatus() {
  $$("#catalog-tree .catalog-item").forEach((li) => {
    const id = li.dataset.recordId;
    li.classList.remove("read", "in-progress");
    li.removeAttribute("aria-current");
    const status = state.readProgress[id];
    if (status === "done") li.classList.add("read");
    else if (status === "in_progress") li.classList.add("in-progress");
    if (state.currentRecord?.id === id) li.setAttribute("aria-current", "true");
  });
  $$("#catalog-tree .catalog-exam-btn").forEach((button) => {
    const active = Number(button.dataset.examYear) === Number(state.currentRecord?.examYear);
    if (active) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  });
}

/* =========================================================
 * Annotations: 渲染原文（在文中插入 <span class="anno ...">）
 * ======================================================= */
function effectiveAnnoType(ann) {
  // Reviewed source marks retain their explicit type, including four-character
  // dotted phrases. Text length cannot establish a different printed mark.
  return ann.type;
}

function renderMaterialWithAnnotations(text, materialKey, allAnnos, qIndex) {
  const annos = allAnnos.filter((a) => a.material === materialKey && Number.isFinite(a.start) && Number.isFinite(a.end));
  if (!annos.length) return escapeHtml(text);
  annos.sort((a, b) => a.start - b.start || b.end - a.end);
  let cursor = 0;
  let out = "";
  for (const ann of annos) {
    if (ann.start < cursor) continue;
    const before = text.slice(cursor, ann.start);
    const mid = text.slice(ann.start, ann.end);
    out += escapeHtml(before);
    const eff = effectiveAnnoType(ann);
    const cls = `anno anno-${eff}`;
    const active = qIndex && Number(ann.qIndex) === Number(qIndex) ? " active" : "";
    out += `<span class="${cls}${active}" data-q-index="${ann.qIndex}" data-anno-type="${eff}" title="${escapeHtml(ann.rationale || "")}">${escapeHtml(mid)}</span>`;
    cursor = ann.end;
  }
  out += escapeHtml(text.slice(cursor));
  return out;
}

/* =========================================================
 * 渲染：原文 / 题目 / 工作区
 * ======================================================= */
function renderRecord(rec) {
  // Only the published corpus and its year collections may remain visible on return.
  // Clear the flag before rendering any user-written assignment.
  const reader = $("#reader");
  reader.dataset.publicPaper = "false";
  const passage = $("#passage");
  const questions = $("#questions");
  const toolbar = $("#reader-toolbar");
  passage.innerHTML = "";
  questions.innerHTML = "";
  toolbar.hidden = false;
  $("#question-nav").hidden = false;
  setText($("#paper-year"), rec.year === 9999 ? "样卷" : `${rec.year} 年`);
  setText($("#paper-type"), rec.isExam ? (rec.collectionComplete ? "整套试卷" : "已收录题目") : (rec.typeLabel || rec.key));

  const displayQuestions = rec.questions?.length
    ? rec.questions
    : [{ qIndex: 1, text: rec.topic || rec.material1 || "见材料与原文", score: null }];
  for (const q of displayQuestions) questions.appendChild(makeQuestionCard(q));

  const lastQ = state.currentRecord?.id === rec.id ? state.currentQIndex : null;
  const firstQ = displayQuestions[0]?.qIndex || 1;
  if (window.matchMedia("(max-width: 820px)").matches) $("#source-block").open = false;
  selectQuestion(lastQ || firstQ, { skipScroll: true });
  reader.dataset.publicPaper = String(recordContentVersion.has(rec) || rec.isExam===true);
}

function renderPassageBody(passage, rec, annos, {readOnly=false}={}) {
  if (rec.materials?.length) {
    for (const m of rec.materials) {
      const block = document.createElement("section");
      block.className = "material-block";
      block.dataset.material = m.key;
      block.innerHTML = `
        <header class="material-label">
          <span>${escapeHtml(m.label)}</span>
          ${readOnly ? "" : `<button class="ghost-btn small" type="button" data-action="copy-material" data-material="${m.key}">复制</button>`}
        </header>
        <div class="material-text" data-material="${m.key}">${renderMaterialWithAnnotations(m.text, m.key, annos, state.currentQIndex)}</div>
      `;
      if (m.image?.required && /^assets\/img\/[a-z0-9-]+\.jpg$/.test(m.image.asset || "")) {
        const figure=document.createElement("figure"), img=document.createElement("img"), caption=document.createElement("figcaption");
        img.src=`/${m.image.asset}`; img.alt=m.image.alt || m.label || "题目配图";
        img.style.maxWidth="100%"; img.style.height="auto";
        img.dataset.sourceImageSha256=m.image.sha256;
        caption.textContent="本题配图；请结合图片作答。即时 AI 暂不支持识图，请参阅已核查解析。";
        figure.append(img,caption);block.appendChild(figure);
      }
      passage.appendChild(block);
    }
  } else {
    const block = document.createElement("section");
    block.className = "material-block source-empty";
    block.innerHTML = `
      <div class="material-text">本题没有独立阅读材料，完整题干与作答要求已显示在上方。</div>
    `;
    passage.appendChild(block);
  }

  if (rec.annotation) {
    const ann = document.createElement("div");
    ann.className = "annotation-note";
    ann.textContent = rec.annotation;
    passage.appendChild(ann);
  }
}

function makeQuestionCard(q, opts = {}) {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "question-card";
  card.dataset.qIndex = String(q.qIndex);
  const sectionLabel = opts.sectionLabel || q.sectionLabel;
  card.textContent = String(q.qIndex);
  card.title = `第 ${q.qIndex} 题${sectionLabel ? ` · ${sectionLabel}` : ""}`;
  card.setAttribute("aria-label", card.title);
  card.addEventListener("click", () => selectQuestion(q.qIndex));
  return card;
}

function renderPassageForQuestion(rec, qIndex) {
  const passage = $("#passage");
  passage.innerHTML = "";
  let sourceRec = rec;
  let annos = Array.isArray(rec.annotations) ? rec.annotations : [];
  let summary = rec.typeLabel || rec.key;
  if (rec.isExam) {
    const sec = findExamSectionForQ(rec, qIndex);
    if (sec) {
      summary = sec.label;
      sourceRec = {
        materials: sec.materials || [],
        annotation: sec.annotation || "",
        topic: sec.topic || "",
      };
      annos = annos.filter((a) => Number(a.qIndex) >= sec.qStart && Number(a.qIndex) <= sec.qEnd);
    }
  }
  setText($("#source-summary"), summary || "与当前题相关");
  if (sourceRec.topic) {
    const topic = document.createElement("p");
    topic.className = "passage-topic";
    topic.textContent = sourceRec.topic;
    passage.appendChild(topic);
  }
  renderPassageBody(passage, sourceRec, annos);
}

function formatQuestionBody(text) {
  if (!text) return "";
  // 把题目里的 *字* 标记渲染成加点字外观
  return escapeHtml(text)
    .replace(/\*([^*\n]{1,10})\*/g, '<em class="qmark">$1</em>')
    .replace(/\n/g, "<br>");
}

function renderQuestionBody(rec, question, range) {
  const key = `question${question.origQIndex || question.qIndex}`;
  const marks = (rec.annotations || []).filter(mark => Number(mark.qIndex) === Number(question.qIndex) && mark.material === key);
  return renderQuestionBlanks(question.text, (text, start, end) => {
    // Annotations are offsets in the original full question, including in year
    // collections and multipart views. Shift only the fragment being rendered.
    const fragmentMarks = marks.filter(mark => mark.end > start && mark.start < end)
      .map(mark => ({ ...mark, start: Math.max(mark.start, start) - start, end: Math.min(mark.end, end) - start }));
    return marks.length ? renderMaterialWithAnnotations(text, key, fragmentMarks, question.qIndex).replace(/\n/g, '<br>')
      : formatQuestionBody(text);
  }, range);
}

function scrollCurrentQuestionIntoView() {
  const active = $("#active-question");
  const reader = $("#reader");
  const nav = $("#question-nav");
  if (!active || !reader || !nav) return;
  const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  if (window.matchMedia("(min-width: 1101px)").matches) {
    const readerPadding = Number.parseFloat(getComputedStyle(reader).paddingTop) || 0;
    const target = active.getBoundingClientRect().top - reader.getBoundingClientRect().top + reader.scrollTop - nav.offsetHeight - readerPadding - 8;
    reader.scrollTo({ top: Math.max(0, target), behavior });
    return;
  }
  const headerHeight = $(".site-header")?.offsetHeight || 0;
  const absoluteTop = active.getBoundingClientRect().top + window.scrollY;
  window.scrollTo({ top: Math.max(0, absoluteTop - headerHeight - nav.offsetHeight - 8), behavior });
}

function selectQuestion(qIndex, { skipScroll = false } = {}) {
  if (!state.currentRecord) return;
  const rec = state.currentRecord;
  const allQuestions = rec.questions?.length
    ? rec.questions
    : [{ qIndex: 1, text: rec.topic || rec.material1 || "见材料与原文" }];
  const requested = Number(qIndex) || 1;
  state.currentQIndex = allQuestions.some((q) => Number(q.qIndex) === requested)
    ? requested
    : Number(allQuestions[0].qIndex);
  let activeCard = null;
  $$(".question-card", $("#questions")).forEach((card) => {
    const match = Number(card.dataset.qIndex) === state.currentQIndex;
    card.setAttribute("aria-selected", String(match));
    card.setAttribute("aria-current", match ? "true" : "false");
    if (match) activeCard = card;
  });
  detailedExposure({question:allQuestions.find(q=>Number(q.qIndex)===state.currentQIndex),materials:rec.materials || [],annotation:rec.annotation || ''});
  renderPassageForQuestion(rec, state.currentQIndex);
  renderWorkpad();
  const position = allQuestions.findIndex((q) => Number(q.qIndex) === state.currentQIndex);
  setText($("#question-position"), `${position + 1} / ${allQuestions.length}`);
  $("#prev-question-btn").disabled = position <= 0;
  $("#next-question-btn").disabled = position >= allQuestions.length - 1;
  setText($("#header-context"), `${rec.year === 9999 ? "样卷" : rec.year + " 年"} · ${rec.isExam ? (rec.collectionComplete ? "整套试卷" : "已收录题目") : (rec.typeLabel || rec.key)}`);
  activeCard?.scrollIntoView({ behavior: skipScroll ? "auto" : "smooth", inline: "center", block: "nearest" });
  if (!skipScroll) scrollCurrentQuestionIntoView();
  rememberLastPosition();
}

function findExamSectionForQ(examRec, qIndex) {
  if (!examRec?.sections) return null;
  return examRec.sections.find((s) => qIndex >= s.qStart && qIndex <= s.qEnd) || null;
}

function stripAnswerVersionPrefix(text, label) {
  const normalizedLabel = label.replace("版本答案", " 版本答案").replace(/\s+/g, " ").trim();
  return String(text || "")
    .replace(new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[:：]?\\s*`), "")
    .replace(new RegExp(`^${normalizedLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[:：]?\\s*`), "")
    .trim();
}

function getReviewedQuestion(rec, qIndex) {
  const key = String(qIndex);
  const question = rec.questions?.find(q => String(q.qIndex) === key);
  const origin = rec.isExam && question
    ? state.data.find(r => r.id === question.origRecId) : rec;
  const originKey = rec.isExam ? String(question?.origQIndex) : key;
  const review = origin?.source_review;
  const answer = review?.schema === 'gk-answer-review-v1' && review.answers?.[originKey];
  return answer?.text ? { review, answer } : null;
}

function questionPointLabel(rec, qIndex) {
  const reviewed = getReviewedQuestion(rec, qIndex);
  if (reviewed) {
    const score = reviewed.answer.printedScore;
    return Number.isInteger(score) && score > 0 && score <= reviewed.review.printedGroupScore
      ? `${score} 分` : '配分待核';
  }
  const question = rec.questions?.find(q => String(q.qIndex) === String(qIndex));
  const score = questionDisplayScore(rec, qIndex);
  return score ? `练习参考满分${score}分` : '';
}

function getAnswerVersions(rec, qIndex) {
  const reviewed = getReviewedQuestion(rec, qIndex);
  const versions = versionsForQuestion(rec, qIndex).map(version => ({
    ...version, text: stripAnswerVersionPrefix(version.text, version.label),
    warning: reviewed?.answer.rejectedVersions?.includes(version.key)
      ? '此历史版本与来源核对结果冲突，保留供对照；请以上方订正为准。' : '',
  }));
  if (reviewed) versions.unshift({key:'source_review',label:'来源核对与订正',current:true,
    text:reviewed.answer.text,sourceNote:[reviewed.review.sourceNote,reviewed.review.scoreNote].filter(Boolean).join(' '),sources:reviewed.review.sources});
  return versions;
}

function renderAnswerVersions(aiBody, rec, qIndex) {
  const versions = getAnswerVersions(rec, qIndex);
  if (!versions.length) {
    aiBody.innerHTML = `<em style="color:var(--text-muted)">本题暂无预生成的 AI 答案。点击"让 AI 再讲一遍"现场生成。</em>`;
    appendAIAnswerNote(aiBody);
    return;
  }
  aiBody.innerHTML = "";
  const review = reviewForQuestion(rec, qIndex);
  if (review) {
    const status = document.createElement('p');
    status.className = 'answer-review-status';
    status.textContent = review.status === 'disputed'
      ? `待核查 · 暂停确定判分。${review.explanation}`
      : `已核查${review.correctOptions?.length ? ` · ${review.correctOptions.join('、')}` : ''}${review.reviewedAt ? ` · ${review.reviewedAt.slice(0,10)}` : ''}`;
    aiBody.appendChild(status);
    if (review.status !== 'disputed') {
      const explanation = document.createElement('p');
      explanation.className = 'answer-review-explanation';
      explanation.textContent = review.explanation;
      aiBody.appendChild(explanation);
    }
  }
  for (const version of versions) {
    const section = document.createElement(version.current ? 'section' : 'details');
    section.className = "ai-version";
    const title = document.createElement(version.current ? 'h4' : 'summary');
    title.textContent = `${version.label}${version.current ? ' · 当前版本' : version.independentlyReviewed ? ' · 独立对照' : version.inReview ? ' · 本轮复核' : ' · 历史对照'}${version.assessment?.matchesConclusion === false ? ' · 与核查结论不同' : ''}`;
    const text = document.createElement("div");
    text.className = "ai-version-text";
    text.textContent = version.text;
    section.appendChild(title);
    if (version.assessment?.note) {
      const note = document.createElement('p');
      note.className = 'answer-review-explanation'; note.textContent = version.assessment.note;
      section.appendChild(note);
    }
    if (version.model || version.generatedAt) {
      const metadata = document.createElement('p');
      metadata.className = 'answer-provenance';
      metadata.textContent = [version.model, version.generatedAt?.slice(0,10)].filter(Boolean).join(' · ');
      section.appendChild(metadata);
    }
    section.appendChild(text);
    if (version.historicalSource) {
      const source = version.historicalSource, context = document.createElement('details');
      const label = document.createElement('summary'), body = document.createElement('div');
      label.textContent = '查看此版本对应的旧题面';
      body.className = 'ai-version-text';
      body.textContent = [source.topic, ...(source.materials || []).map(m => m.text),
        source.annotation, ...(source.questions || []).map(q => q.text)].filter(Boolean).join('\n\n');
      context.append(label, body); section.appendChild(context);
    }
    if (version.warning || version.sourceNote) {
      const note = document.createElement('p');
      note.className = 'ai-answer-note';
      note.textContent = version.warning || version.sourceNote;
      if (version.warning) section.insertBefore(note, text);
      else section.appendChild(note);
    }
    for (const [index, source] of (version.sources || []).entries()) {
      if (!/^https:\/\/(img\.eol\.cn|gaokao\.eol\.cn|cdn\.gaokzx\.com)\//.test(source.url)) continue;
      const link = document.createElement('a');
      link.href = source.url;
      link.textContent = `核对来源 ${index + 1}（${source.page}）`;
      link.rel = 'noopener noreferrer';
      link.target = '_blank';
      section.appendChild(link);
    }
    aiBody.appendChild(section);
  }
  if (review?.sources?.length) {
    const sources = document.createElement('p'); sources.className = 'answer-provenance';
    sources.appendChild(document.createTextNode('核查依据：'));
    review.sources.forEach((source, index) => {
      if (index) sources.appendChild(document.createTextNode('；'));
      let url;
      try { const parsed = new URL(source.url); if (['http:','https:'].includes(parsed.protocol)) url = parsed.href; } catch {}
      const item = document.createElement(url ? 'a' : 'span'); item.textContent = source.title || '题目材料';
      if (url) { item.href = url; item.target = '_blank'; item.rel = 'noopener noreferrer'; }
      sources.appendChild(item);
    });
    aiBody.appendChild(sources);
  }
  appendAIAnswerNote(aiBody);
}

function appendAIAnswerNote(aiBody) {
  const note = document.createElement("p");
  note.className = "ai-answer-note";
  note.textContent = "模型解析供比较与理解；遇到分歧，请结合原文与题目来源核查。";
  aiBody.appendChild(note);
}

/* ============  Workpad（右侧面板）  ============ */
function renderWorkpad() {
  const rec = state.currentRecord;
  if (!rec) {
    $("#workpad-title").textContent = "—";
    $("#active-question").hidden = true;
    $("#ai-answer-block").hidden = true;
    $("#copy-question-btn").hidden = true;
    renderDiscussionPanel();
    return;
  }
  const qIndex = state.currentQIndex || 1;
  const q = (rec.questions || []).find((item) => Number(item.qIndex) === Number(qIndex)) || {
    qIndex,
    text: rec.topic || rec.material1 || "见材料与原文",
    score: null,
  };
  const identity = questionIdentity(rec, qIndex);

  $("#workpad-title").textContent = questionLabel(rec, qIndex);
  const displayScore=questionDisplayScore(rec,qIndex),scoringNotice=questionScoringNotice(rec,qIndex);

  const activeBox = $("#active-question");
  activeBox.hidden = false;
  activeBox.innerHTML = `
    <header class="active-question-header">
      <span class="active-question-number">第 ${qIndex} 题</span>
      <span class="active-question-section">${[q.sectionLabel, questionPointLabel(rec, qIndex)].filter(Boolean).map(escapeHtml).join(' · ') || '完整题干'}</span>
    </header>
    <div class="active-question-body">${renderQuestionBody(rec,q)}</div>
    ${q.sourceIdentity ? `<p class="annotation-note">${escapeHtml(questionSourceNotice(q))}</p>` : ""}
    ${scoringNotice ? `<p class="annotation-note">${escapeHtml(scoringNotice)}</p>` : ""}
  `;
  const historicalSources = identity.sourceRecord?.source_history || [];
  for (const source of historicalSources) {
    const oldQuestion = source.questions?.find(item => Number(item.qIndex) === identity.sourceQIndex);
    if (!oldQuestion) continue;
    const detail = document.createElement("details"), summary = document.createElement("summary"), body = document.createElement("div");
    summary.textContent = "查看修正前的收录题面";
    body.className = "ai-version-text";
    body.textContent = [source.topic, ...(source.materials || []).map(m => m.text), source.annotation, oldQuestion.text].filter(Boolean).join("\n\n");
    detail.append(summary, body); activeBox.appendChild(detail);
  }
  $("#copy-question-btn").hidden = false;
  $("#copy-question-btn").dataset.qIndex = String(qIndex);

  // AI 答案
  const aiBlock = $("#ai-answer-block");
  const aiBody = $("#ai-answer-body");
  setText($(".answer-count", aiBlock), `${getAnswerVersions(rec, qIndex).length} 个版本`);
  const wasOpen = aiBlock.open;
  aiBlock.hidden = false;
  aiBlock.open = wasOpen;
  renderAnswerVersions(aiBody, rec, qIndex);

  // 用户答案：从存储里恢复
  const storedAnswer = loadLocalAnswer(identity.sourceRecordId, identity.sourceQIndex, true);
  $("#user-answer")._unmountQuestionParts?.();
  $("#user-answer").value = storedAnswer;
  mountQuestionParts($("#user-answer"), q, (_text, start, end) => renderQuestionBody(rec, q, { start, end }));
  $("#answer-status").textContent = storedAnswer ? "已自动保存" : "";

  // 对话：从存储里恢复
  state.conversationKey = `${identity.sourceRecordId}#${identity.sourceQIndex}`;
  const local = loadLocalChat(identity.sourceRecordId, identity.sourceQIndex);
  const messages = workspace?.conversation(state.conversationKey, local) ?? local;
  state.conversations[state.conversationKey] = messages;
  renderChatMessages(messages);
  const ask = readDraft('ask:'+state.conversationKey, true);
  if ($("#chat-input")) $("#chat-input").value = ask?.sent ? '' : ask?.text || '';
  showHistory();
  renderDiscussionPanel();
}

/* ============  对话渲染  ============ */
function renderChatMessages(messages) {
  const box = $("#chat-messages");
  box.innerHTML = "";
  if (!messages.length) {
    box.innerHTML = `<p style="color:var(--text-muted);font-size:.9rem;margin:.4rem 0">还没有对话。提交答案让 AI 批改，或直接在下方提问。</p>`;
    return;
  }
  for (const m of messages) {
    const div = document.createElement("div");
    div.className = `chat-message ${m.role === "user" ? "user" : "assistant"}`;
    div.textContent = m.content;
    box.appendChild(div);
  }
  box.scrollTop = box.scrollHeight;
}

function materialsForDiscussion(rec) {
  if (!rec) return [];
  const structured = Array.isArray(rec.materials) ? rec.materials : [];
  if (structured.length) {
    return structured
      .map((m) => ({
        label: m.label || m.key || "材料",
        text: m.text || "",
      }))
      .filter((m) => m.text);
  }
  return ["material1", "material2", "material3"]
    .map((key, idx) => ({
      label: `材料 ${idx + 1}`,
      text: rec[key] || "",
    }))
    .filter((m) => m.text);
}

function buildDiscussionContext(sourceRec, sourceQIndex, questionText) {
  if (!sourceRec) return null;
  const versions = getAnswerVersions(sourceRec, sourceQIndex);
  return {
    recordTitle: questionLabel(sourceRec, sourceQIndex),
    topic: sourceRec.topic || "",
    materials: materialsForDiscussion(sourceRec),
    sourceNote: sourceRec.annotation || "",
    questionText: questionText || "",
    answerVersions: versions.map((v) => ({
      label: v.label,
      text: [v.warning, v.text, v.sourceNote].filter(Boolean).join('\n'),
    })),
  };
}

function discussionTargetForCurrentQuestion() {
  const rec = state.currentRecord;
  if (!rec) return null;
  const qIndex = state.currentQIndex || 1;
  const q = (rec.questions || []).find((item) => Number(item.qIndex) === Number(qIndex));
  if (rec.isExam && q?.origRecId) {
    const origRec = state.byId.get(q.origRecId);
    const origQIndex = Number(q.origQIndex || 1);
    return {
      recordId: q.origRecId,
      qIndex: origQIndex,
      questionTitle: questionLabel(origRec || rec, origQIndex),
      questionText: q.text || "",
      context: buildDiscussionContext(origRec || rec, origQIndex, q.text || ""),
    };
  }
  return {
    recordId: rec.id,
    qIndex: Number(qIndex),
    questionTitle: questionLabel(rec, qIndex),
    questionText: q?.text || rec.topic || "",
    context: buildDiscussionContext(rec, qIndex, q?.text || rec.topic || ""),
  };
}

function discussionApiUrl(target) {
  const url = new URL(DISCUSSION_API, window.location.origin);
  url.searchParams.set("recordId", target.recordId);
  url.searchParams.set("qIndex", String(target.qIndex));
  return url.toString();
}

function isStaticLocalPreview() {
  return ["127.0.0.1", "localhost", "::1"].includes(window.location.hostname);
}

function renderDiscussionPanel() {
  const shell = $("#discussion-shell");
  const panel = $("#question-discussion");
  if (!shell || !panel) return;
  const target = discussionTargetForCurrentQuestion();
  if (!target) {
    shell.hidden = true;
    panel.hidden = true;
    return;
  }

  shell.hidden = false;
  panel.hidden = !shell.open;
  panel.dataset.recordId = target.recordId;
  panel.dataset.qIndex = String(target.qIndex);
  $("#discussion-content").value = "";
  $("#discussion-status").textContent = "";
  const nameInput = $("#discussion-name");
  if (nameInput && !nameInput.value) {
    try { nameInput.value = localStorage.getItem(storageName(discussionNameStorageKey())) || ""; } catch (_) {}
  }

  if (shell.open) loadQuestionDiscussion(target);
}

async function loadQuestionDiscussion(target) {
  const seq = ++state.discussionLoadSeq;
  const itemsBox = $("#discussion-items");
  const issueLink = $("#discussion-issue-link");
  const forumLink = $("#discussion-forum-link");
  if (!itemsBox || !issueLink || !forumLink) return;

  issueLink.hidden = true;
  forumLink.hidden = true;
  if (isStaticLocalPreview()) {
    itemsBox.innerHTML = `<p class="discussion-empty">本地静态预览不加载 GitHub 讨论；部署到 gk.bdfz.net 后可读取本题 issue。</p>`;
    return;
  }
  itemsBox.innerHTML = `<p class="discussion-empty">正在载入本题公开讨论…</p>`;

  try {
    const res = await fetch(discussionApiUrl(target), { headers: { accept: "application/json" } });
    const data = await res.json().catch(() => ({}));
    if (seq !== state.discussionLoadSeq) return;
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);

    if (data.issue?.html_url) {
      issueLink.href = data.issue.html_url;
      issueLink.textContent = `issue #${data.issue.number}`;
      issueLink.hidden = false;
    }
    if (data.issue?.discourse_url) {
      forumLink.href = data.issue.discourse_url;
      forumLink.hidden = false;
    }
    renderDiscussionItems(Array.isArray(data.items) ? data.items : []);
  } catch (err) {
    if (seq !== state.discussionLoadSeq) return;
    itemsBox.innerHTML = `<p class="discussion-empty">本题讨论暂时无法载入。可以稍后重试；提交入口仍会把原题和现有 AI 答案同步到 GitHub 与论坛。</p>`;
    $("#discussion-status").textContent = err.message || "讨论服务暂不可用";
  }
}

function stripDiscussionMeta(body) {
  return String(body || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
}

function renderDiscussionItems(items) {
  const itemsBox = $("#discussion-items");
  if (!itemsBox) return;
  if (!items.length) {
    itemsBox.innerHTML = `<p class="discussion-empty">还没有公开讨论。你可以先写下本题答案的问题或自己的理解。</p>`;
    return;
  }

  itemsBox.innerHTML = "";
  for (const item of items) {
    const card = document.createElement("article");
    card.className = "discussion-item";
    const typeLabel = item.type === "issue" ? "issue 正文" : "回覆";
    const time = item.created_at ? new Date(item.created_at).toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }) : "";
    card.innerHTML = `
      <div class="discussion-item-meta">
        <span>${escapeHtml(item.author || "GitHub")} · ${escapeHtml(typeLabel)}</span>
        ${time ? `<a href="${escapeHtml(item.html_url || "#")}" target="_blank" rel="noopener">${escapeHtml(time)}</a>` : ""}
      </div>
      <div class="discussion-item-body"></div>
    `;
    $(".discussion-item-body", card).textContent = stripDiscussionMeta(item.body) || "（无正文）";
    itemsBox.appendChild(card);
  }
}

async function submitQuestionDiscussion() {
  if (!await confirmed()) return;
  const target = discussionTargetForCurrentQuestion();
  if (!target) {
    flashStatus("请先选择一道题");
    return;
  }

  const contentInput = $("#discussion-content");
  const nameInput = $("#discussion-name");
  const status = $("#discussion-status");
  const submitBtn = $("#submit-discussion-btn");
  const content = contentInput.value.trim();
  const displayName = nameInput.value.trim();

  if (!content) {
    status.textContent = "先写下讨论内容";
    contentInput.focus();
    return;
  }
  if (isStaticLocalPreview()) {
    status.textContent = "本地静态预览不能提交；部署后由 Pages Function 写入 GitHub issue。";
    return;
  }

  try {
    if (displayName) localStorage.setItem(storageName(discussionNameStorageKey()), displayName);
    else localStorage.removeItem(storageName(discussionNameStorageKey()));
  } catch (_) {}

  submitBtn.disabled = true;
  status.textContent = "正在提交到 GitHub issue…";
  try {
    const res = await fetch(DISCUSSION_API, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        recordId: target.recordId,
        qIndex: target.qIndex,
        displayName,
        content,
        questionTitle: target.questionTitle,
        pageUrl: window.location.href,
        context: target.context,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    contentInput.value = "";
    if (data.discourse && data.discourse.ok === false) {
      status.textContent = `已提交 GitHub；论坛同步失败：${data.discourse.error || "unknown"}`;
    } else {
      status.textContent = data.action === "created" ? "已创建本题 issue 并同步论坛" : "已提交到本题 issue 并同步论坛";
    }
    loadQuestionDiscussion(target);
  } catch (err) {
    status.textContent = err.message || "提交失败";
  } finally {
    submitBtn.disabled = false;
  }
}

/* =========================================================
 * 整年试卷（compound record）
 * ======================================================= */
function buildYearExam(year) {
  const numYear = Number(year);
  const records = state.data.filter((r) => Number(r.year) === numYear);
  if (!records.length) return null;

  // 按真实卷子题型顺序排序
  const typeOrder = new Map(TYPES.map((t, i) => [t.key, i]));
  records.sort((a, b) => (typeOrder.get(a.key) ?? 99) - (typeOrder.get(b.key) ?? 99));

  const sections = [];
  const flatQuestions = [];
  const flatAnnotations = [];
  const flatAiAnswers = {};
  const flatAnswerVersions = {};
  const flatAnswerReviews = {};
  const flatAnswerReviewHistory = {};
  const flatCurrentVersions = {};
  let qCounter = 0;
  let totalScore = 0;

  for (const rec of records) {
    const sectionStart = qCounter + 1;
    const sourceQs = (rec.questions && rec.questions.length)
      ? rec.questions
      : [{ qIndex: 1, text: rec.topic || rec.material1 || "(详见原文)", score: null }];
    // Legacy links keep their original storage identity. New year collections
    // include the canonical source once, never the wrong-year compatibility entry.
    const subQs = sourceQs.filter(q => !q.sourceIdentity);
    if (!subQs.length) continue;

    // 把每道小题映射到 flat qIndex
    const localQMap = new Map();    // origQIndex → newQIndex
    for (const q of subQs) {
      qCounter += 1;
      localQMap.set(q.qIndex, qCounter);
      flatQuestions.push({
        qIndex: qCounter,
        text: q.text,
        ...(q.questionParts ? {questionParts: q.questionParts} : {}),
        score: questionDisplayScore(rec,q.qIndex),
        origRecId: rec.id,
        origQIndex: q.qIndex,
        sectionLabel: rec.typeLabel || rec.key,
      });
      // AI 答案搬运
      const ans = rec.ai_answers?.[String(q.qIndex)];
      if (ans) flatAiAnswers[String(qCounter)] = ans;
      const review = reviewForQuestion(rec, q.qIndex);
      if (review) flatAnswerReviews[String(qCounter)] = review;
      if (rec.answer_review_history?.[String(q.qIndex)])
        flatAnswerReviewHistory[String(qCounter)] = rec.answer_review_history[String(q.qIndex)];
      flatCurrentVersions[String(qCounter)] = review?.currentVersion || rec.ai_answer_current_version;
      for (const spec of answerVersionSpecs(rec)) {
        const versionAnswer = rec.ai_answer_versions?.[spec.key]?.answers?.[String(q.qIndex)];
        if (versionAnswer) {
          const original = rec.ai_answer_versions[spec.key];
          const slot = flatAnswerVersions[spec.key] ||= { label: spec.label, model: spec.model, answers: {}, provenance: {} };
          slot.answers[String(qCounter)] = versionAnswer;
          const provenance = original.provenance?.[String(q.qIndex)];
          if (provenance) slot.provenance[String(qCounter)] = provenance;
          else if (original.generated_at) slot.provenance[String(qCounter)] = { generatedAt: original.generated_at };
        }
      }
      totalScore += questionDisplayScore(rec,q.qIndex) || 0;
    }

    // 注释 qIndex 也要按 map 重写
    for (const ann of rec.annotations || []) {
      const newQ = localQMap.get(Number(ann.qIndex));
      if (!newQ) continue;
      flatAnnotations.push({ ...ann, qIndex: newQ });
    }

    sections.push({
      recId: rec.id,
      key: rec.key,
      label: rec.typeLabel || rec.key,
      topic: rec.topic || "",
      annotation: rec.annotation || "",
      materials: rec.materials || [],
      qStart: sectionStart,
      qEnd: qCounter,
      subQs,
    });
  }

  // A count of record groups cannot certify a complete original paper.
  const collectionComplete = records.every(r => r.source_evidence?.paper_complete === true);
  return {
    id: `exam-${numYear}`,
    isExam: true,
    examYear: numYear,
    year: numYear,
    key: "_exam",
    typeLabel: `${numYear === 9999 ? "样卷" : numYear + " 年"}${collectionComplete ? "整套试卷" : "已收录题目"}`,
    topic: `${sections.length} 个题组，共 ${flatQuestions.length} 个作答单元。`,
    collectionComplete,
    sections,
    questions: flatQuestions,
    annotations: flatAnnotations,
    ai_answers: flatAiAnswers,
    ai_answer_versions: flatAnswerVersions,
    answer_reviews: flatAnswerReviews,
    answer_review_history: flatAnswerReviewHistory,
    ai_answer_current_versions: flatCurrentVersions,
    totalScore,
  };
}

// Resolves false when the year could not be loaded or a later selection superseded this one.
async function loadForSelection(year) {
  const navigation = ++contentStore.navigation;
  try {
    await ensureYear(year, navigation);
  } catch (err) {
    if (navigation === contentStore.navigation) flashStatus(`题目加载失败：${err.message}`);
    return false;
  }
  return navigation === contentStore.navigation;
}

// qIndex opens that question directly (renderRecord falls back to the first if it does not exist), so a restore records
// one exposure instead of the first question followed by the restored one.
async function selectYearExam(year, { qIndex } = {}) {
  if (!await loadForSelection(year) || !currentPage()) return false;
  const exam = buildYearExam(year);
  if (!exam) { flashStatus("找不到该年的试卷"); return false; }
  state.byId.set(exam.id, exam);
  state.currentRecord = exam;
  state.currentQIndex = Number(qIndex) || 1;
  markRecordViewed(exam);
  renderRecord(exam);
  refreshCatalogStatus();
  $("#passage")?.scrollTo({ top: 0, behavior: "smooth" });
  rememberLastPosition();
  return true;
}

/* =========================================================
 * 选中记录
 * ======================================================= */
async function selectRecord(recordId, { qIndex } = {}) {
  const entry = state.byId.get(recordId);
  if (!entry || !await loadForSelection(entry.year) || !currentPage()) return false;
  const rec = state.byId.get(recordId);
  if (!rec || contentStore.lite.has(rec)) return false;
  state.currentRecord = rec;
  state.currentQIndex = Number(qIndex) || rec.questions?.[0]?.qIndex || 1;
  markRecordViewed(rec);
  renderRecord(rec);
  refreshCatalogStatus();
  $("#passage")?.scrollTo({ top: 0, behavior: "smooth" });
  rememberLastPosition();
  return true;
}

function markRecordViewed(rec) {
  if (restoring) return;
  if (state.readProgress[rec.id] !== "done") {
    state.readProgress[rec.id] = "in_progress";
    saveLocalProgress();
  }
  if (state.readProgress[rec.id] !== "done") syncProgressUpstream(rec, "in_progress", 30);
}

function markRecordDone(rec) {
  state.readProgress[rec.id] = "done";
  saveLocalProgress();
  syncProgressUpstream(rec, "done", 100);
}

async function syncProgressUpstream(rec, recState, percent) {
  if (!getAuthedIdentity() || !await confirmed() || (recState!=="done" && state.readProgress[rec.id]==="done")) return;
  getAuthedIdentity()?.syncProgress?.({
    siteKey: SITE_KEY,
    itemKey: `paper-${rec.id}`,
    itemTitle: recordLabel(rec),
    itemGroup: rec.typeLabel || rec.key,
    itemType: "paper",
    state: recState,
    progressPercent: percent,
    meta: { recordId: rec.id, year: rec.year, key: rec.key },
  })?.catch?.(() => {});
}

async function rememberLastPosition() {
  if (!state.currentRecord) return;
  // 本地立刻持久化，刷新可恢复
  try {
    localStorage.setItem(storageName("gk_last_position"), JSON.stringify({
      recordId: state.currentRecord.id,
      qIndex: state.currentQIndex,
    }));
  } catch (_) {}
  if (restoring) return;
  const key = state.conversationKey;
  if (!getAuthedIdentity() || !await confirmed() || !state.currentRecord || key!==state.conversationKey) return;
  getAuthedIdentity()?.recordEvent?.({
    siteKey: SITE_KEY,
    recordKey: "gk-last-position",
    title: `最近阅读 ${recordLabel(state.currentRecord)}`,
    summary: `第 ${state.currentQIndex} 题`,
    itemGroup: "navigation",
    itemType: "last-position",
    payload: {
      recordId: state.currentRecord.id,
      qIndex: state.currentQIndex,
    },
  })?.catch?.(() => {});
}

/* =========================================================
 * AI 调用
 * ======================================================= */
async function callAI(prompt, taskType = "chat", { requiresImage = false, parentOperationId = "", guard = async()=>true, context } = {}) {
  if(requiresImage)throw new Error("本题需要识图，即时 AI 暂未支持。请保留作答并参阅已核查解析");
  const captureContext=context || detailedContext();
  const request=detailedCapture('ai.request',{prompt,taskType},{actor:'system',status:'pending',contentOrigin:'request_context',parentOperationId},captureContext);
  if(!request)throw new Error('学习记录服务尚未就绪，请保留页面后重试');
  await request.saved;
  if (!await guard()) throw Error("登录状态已变更");
  const controller = new AbortController();
  // 70 s: above the site function's 65 s wait for the gateway's 60 s credit lane.
  const timeout = window.setTimeout(() => controller.abort(), 70000);
  try {
    const res = await fetch(AI_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Project-Name": "gk.bdfz.net",
        "X-Task-Type": taskType,
        "X-Thinking-Level": "low",
        // The captured request operation id travels with the call so the gateway and ledger correlate it.
        "X-Request-ID": String(request.operation.operationId),
      },
      body: JSON.stringify({ prompt }),
    });
    const rawResponse = await res.text();
    if (!await guard()) throw Error("登录状态已变更");
    let json;
    try { json = JSON.parse(rawResponse); }
    catch {
      const unparsed=detailedCapture('ai.response.unparsed',{httpStatus:res.status,text:rawResponse},{actor:'system',status:'failed',parentOperationId:request.operation.operationId,contentOrigin:'transport_result'},captureContext);
      if(unparsed)await unparsed.saved.catch(()=>{});
      throw new Error('AI 回覆格式無法辨識，原始回覆已交由學習記錄保存');
    }
    if (!res.ok) {
      const detail=typeof json?.error==='string'?json.error:'上游请求失败';
      const responseRecord=detailedCapture('ai.response.error',{httpStatus:res.status,error:detail,errorCode:typeof json?.error_code==='string'?json.error_code:null,answer:typeof json?.answer==='string'?json.answer:null},{actor:'system',status:'failed',parentOperationId:request.operation.operationId,contentOrigin:'transport_result'},captureContext);
      if(responseRecord)await responseRecord.saved.catch(()=>{});
      throw new Error(`HTTP ${res.status}: ${detail.slice(0, 220)}`);
    }
    if (typeof json?.answer!=="string" || !json.answer) throw new Error("AI 没有返回内容");
    const reply=detailedCapture('assistant.reply',{text:json.answer},{actor:'assistant',status:'succeeded',parentOperationId:request.operation.operationId,contentOrigin:'ai_reply',assessment:{reportedModel:typeof json.model==='string'?json.model:null,modelProvenance:typeof json.model==='string'?'response_declared':'not_reported'}},captureContext);
    if(reply)await reply.saved.catch(()=>{});
    if (!await guard()) throw Error("登录状态已变更");
    return json.answer;
  } catch (err) {
    detailedCapture('ai.failure',{errorClass:err?.name || 'Error'},{actor:'system',status:'failed',parentOperationId:request.operation.operationId,contentOrigin:'transport_result'},captureContext);
    if (err?.name === "AbortError") throw new Error("请求超过 45 秒，结果未确认（没有自动重试；再试会重新调用 AI）");
    throw err;
  } finally {
    window.clearTimeout(timeout);
  }
}

function setAIControlsBusy(busy, status = "") {
  for (const selector of ["#grade-btn", "#regenerate-ai-btn", "#chat-submit-btn"]) {
    const button = $(selector);
    if (button) button.disabled = busy;
  }
  $("#workpad")?.setAttribute("aria-busy", String(busy));
  setText($("#chat-status"), status);
}

function buildContextPrompt(rec, qIndex, userTurn, mode = "chat") {
  const lines = [];
  const reviewed = getReviewedQuestion(rec, qIndex);
  const pointLabel = questionPointLabel(rec, qIndex);
  lines.push("你是一位精通北京高考语文的资深教师，正在帮一位学生理解某一道真题。请用规范现代汉语（简体中文）作答，不要使用 **粗体** 或 *斜体* 这类格式标记，可以用普通的「标题：内容」分段。");
  lines.push("");

  // 整套试卷模式：只把当前小题所在的那个大题的原文带上，避免上下文过长
  if (rec.isExam) {
    const sec = findExamSectionForQ(rec, qIndex);
    lines.push(`【试卷】${rec.year} 年 北京高考 · ${rec.collectionComplete ? "整套试卷" : "已收录题目"}`);
    if (sec) {
      lines.push(`【当前大题】${sec.label}${sec.topic ? `——${sec.topic}` : ""}`);
      for (const m of sec.materials || []) {
        lines.push(`【${m.label}】`);
        lines.push(m.text);
      }
      if (sec.annotation) lines.push(`【原书注释】${sec.annotation}`);
    }
  } else {
    lines.push(`【试卷】${rec.year} 年 北京高考 · ${rec.typeLabel || rec.key}`);
    if (rec.topic) lines.push(`【说明】${rec.topic}`);
    if (rec.materials?.length) {
      for (const m of rec.materials) {
        lines.push(`【${m.label}】`);
        lines.push(m.text);
      }
    }
    if (rec.annotation) lines.push(`【原书注释】${rec.annotation}`);
  }

  const activeQ = (rec.questions || []).find((q) => Number(q.qIndex) === Number(qIndex));
  const displayScore=questionDisplayScore(rec,qIndex),review=reviewForQuestion(rec,qIndex),guide=review?.practiceScoring;
  const canEstimate=review?.status!=='disputed'&&guide?.mode!=='qualitative_only'&&(reviewed ? pointLabel!=='配分待核' : displayScore!==null);
  if (activeQ) {
    lines.push(`【当前小题】第 ${qIndex} 题${pointLabel ? `（${pointLabel}）` : ""}：`);
    lines.push(activeQ.text);
    if(guide)lines.push(`【练习计分说明】${questionScoringNotice(rec,qIndex)}`);
  } else if (rec.topic) {
    lines.push(`【当前题目】${rec.topic}`);
  }

  // 题目对应的原文片段
  const annos = (rec.annotations || []).filter((a) => Number(a.qIndex) === Number(qIndex));
  if (annos.length) {
    lines.push(`【题目所考查的原文片段】`);
    for (const a of annos) {
      const tlabel = { dot: "加点字", underline: "画线句", wave: "关键句", highlight: "重点" }[a.type] || "原文";
      lines.push(`- ${tlabel}：${a.anchor}${a.rationale ? `（${a.rationale}）` : ""}`);
    }
  }

  // 用户已有答案
  const identity = questionIdentity(rec, qIndex);
  const userAnswer = loadLocalAnswer(identity.sourceRecordId, identity.sourceQIndex);
  if (userAnswer) {
    lines.push(`【学生当前的答案】`);
    lines.push(userAnswer);
  }

  // The reviewed reference governs new feedback; retained models stay in the UI/history.
  const aiAns = rec.ai_answers?.[String(qIndex)];
  if (reviewed) {
    lines.push('【经来源核对的学习参考】');
    lines.push(reviewed.answer.text);
    lines.push([reviewed.review.sourceNote, reviewed.review.scoreNote].filter(Boolean).join('\n'));
    lines.push('旧模型答案和此前对话可能含已订正的错误；发生冲突时依据本次来源核对，不沿用旧说。这里的学习参考不冒充正式评分细则。');
    if (pointLabel === '配分待核' || !canEstimate) {
      lines.push('本小问配分或分项评分依据尚未核定。题干及历史记录中保留的分数不能作为本次评分上限；只给定性评语，不给数字得分、满分、百分比或等级，不推算分项配分。');
    } else {
      lines.push(`题面核对确认本小问配分为${pointLabel}；如需估分，须标明学习估分及依据，不称正式成绩。`);
    }
  } else if (aiAns) {
    lines.push(`【AI 之前给出的参考答案】`);
    lines.push(aiAns);
  }

  // 之前的对话
  const messages = state.conversations[state.conversationKey] || [];
  if (messages.length) {
    lines.push(`【此前的对话】`);
    for (const m of messages.slice(-12)) {
      lines.push(`${m.role === "user" ? "学生" : "AI"}：${m.content}`);
    }
  }

  lines.push("");
  if (mode === "review") {
    const parts=questionParts((rec.questions||[]).find(q=>Number(q.qIndex)===Number(qIndex)));
    if(parts.length)lines.push(`逐项批阅：${parts.map(p=>p.label).join('、')}。逐项说明答案与依据，未作答须明确说明；限选题按原题要求处理，不扣未选题的分。不得只评第一项或猜测小题分值。`);
    lines.push("【任务】请对学生当前的答案做批改，给出：");
    lines.push(reviewed && pointLabel === '配分待核'
      ? '1) 一行定性总评，说明配分待核，本次不估分；'
      : canEstimate ? '1) 一行总评与练习估分；有分项时逐项反馈后相加，不把合并题当成一道选择题，不声称官方评分；'
        : '1) 只给定性总评，不猜测满分、分项分配或得分；本题分值或评分依据尚不充分；');
    lines.push("2) 答得好的地方（一两条）；");
    lines.push("3) 失分点（具体到要点）；");
    lines.push("4) 标准答案要点 / 答题区间，结合原文哪一句；");
    lines.push("5) 一句话改写示范或下一步训练建议。");
  } else if (mode === "regenerate") {
    lines.push("【任务】请重新给出本题的详细解析与答案，结构清晰，依据原文。");
  } else {
    lines.push(`【学生此时的追问】${userTurn}`);
    lines.push("【任务】请基于上述全部信息，自然、有针对性地回答学生的追问，并尽量结合原文具体句子或字词说明依据。");
  }
  return lines.join("\n");
}

async function dispatchChat(userTurn) {
  if (!state.currentRecord) {
    flashStatus("请先在左侧选一道题");
    return;
  }
  if (state.isThinking) return;
  state.isThinking = true;
  setAIControlsBusy(true, "AI 正在回应…");
  const rec = state.currentRecord;
  const qIndex = state.currentQIndex;
  const captureScope=await readyCaptureScope();
  if (!await confirmed() || rec!==state.currentRecord || qIndex!==state.currentQIndex || $("#chat-input").value.trim()!==userTurn) {
    state.isThinking=false;
    setAIControlsBusy(false);
    return;
  }
  const context = detailedContext(captureScope);
  const askKey='ask:'+state.conversationKey;
  const askRevision=readDraft(askKey);
  const askId=askRevision?.id;
  const identity = questionIdentity(rec, qIndex);
  const conversationKey = `${identity.sourceRecordId}#${identity.sourceQIndex}`;
  const messages = state.conversations[conversationKey] || [];
  const turn=detailedMessage('user',userTurn,captureScope);turn.kind='chat';messages.push(turn);
  const submissionCapture=detailedCapture('question.submit',{text:userTurn},{operationId:turn.id,parentOperationId:askRevision?.text.trim()===userTurn ? askRevision.operationId : '',occurredAt:turn.createdAt,status:'succeeded'},detailedContext(captureScope));
  state.conversations[conversationKey] = messages;
  renderChatMessages(messages);
  saveLocalChat(identity.sourceRecordId, identity.sourceQIndex, messages);

  const thinking = document.createElement("div");
  thinking.className = "chat-message assistant thinking";
  thinking.textContent = "AI 正在思考……";
  $("#chat-messages").appendChild(thinking);
  $("#chat-messages").scrollTop = $("#chat-messages").scrollHeight;

  const prompt = buildContextPrompt(rec, qIndex, userTurn, "chat");
  try {
    if(!submissionCapture)throw new Error('学习记录服务尚未就绪，请保留页面后重试');
    await submissionCapture.saved;
    if (!await confirmed()) return;
    if (askId && askId===readDraft(askKey)?.id) {
      writeDraft(askKey,'',true);
      if (state.conversationKey===conversationKey) $("#chat-input").value='';
    }
    const answer = await callAI(prompt, "chat", {requiresImage:questionRequiresImage(rec,qIndex),parentOperationId:turn.id,guard:confirmed,context});
    if (!currentPage()) return;
    thinking.remove();
    messages.push({...detailedMessage('assistant',answer,captureScope),replyTo:turn.id});
    state.conversations[conversationKey] = messages;
    if (state.conversationKey === conversationKey) renderChatMessages(messages);
    saveLocalChat(identity.sourceRecordId, identity.sourceQIndex, messages);
    archiveConversation(identity, messages);
  } catch (err) {
    if (!currentPage()) return;
    thinking.remove();
    const errMsg = `跟 AI 的连接出了点问题：${err.message || err}。试着再发一遍？`;
    messages.push(detailedMessage('system',errMsg,captureScope));
    state.conversations[conversationKey] = messages;
    if (state.conversationKey === conversationKey) renderChatMessages(messages);
    saveLocalChat(identity.sourceRecordId, identity.sourceQIndex, messages);
  } finally {
    state.isThinking = false;
    setAIControlsBusy(false, "");
  }
}

async function gradeUserAnswer() {
  if (!state.currentRecord) return;
  if (state.isThinking) return;
  const originalAnswer = $("#user-answer").value;
  const text = originalAnswer.trim();
  if (!text) {
    flashStatus("先把答案写下来再让 AI 批改");
    $("#user-answer").focus();
    return;
  }
  const rec = state.currentRecord;
  const qIndex = state.currentQIndex;
  const field = 'answer:'+state.conversationKey;
  const revision = readDraft(field)?.id;
  state.isThinking = true;
  setAIControlsBusy(true, "AI 正在批改…");
  const captureScope=await readyCaptureScope();
  if (!await confirmed() || rec!==state.currentRecord || qIndex!==state.currentQIndex ||
      originalAnswer!==$("#user-answer").value || revision!==readDraft(field)?.id) {
    state.isThinking=false;
    setAIControlsBusy(false);
    return;
  }
  const context = detailedContext(captureScope);
  const identity = questionIdentity(rec, qIndex);
  const conversationKey = `${identity.sourceRecordId}#${identity.sourceQIndex}`;
  // 视为一次"由 AI 批改"事件
  const messages = state.conversations[conversationKey] || [];
  const submission=detailedMessage('user',`(请批改我的答案)\n${originalAnswer}`,captureScope);
  messages.push(submission);
  const submissionCapture=detailedCapture('answer.submit',{text:originalAnswer},{operationId:submission.id,parentOperationId:readDraft(field)?.text===originalAnswer ? readDraft(field).operationId : '',occurredAt:submission.createdAt,status:'succeeded'},detailedContext(captureScope));
  state.conversations[conversationKey] = messages;
  renderChatMessages(messages);
  saveLocalChat(identity.sourceRecordId, identity.sourceQIndex, messages);

  const thinking = document.createElement("div");
  thinking.className = "chat-message assistant thinking";
  thinking.textContent = "AI 正在批改你的答案……";
  $("#chat-messages").appendChild(thinking);
  $("#chat-messages").scrollTop = $("#chat-messages").scrollHeight;

  const prompt = buildContextPrompt(rec, qIndex, "", "review");
  state.isThinking = true;
  setAIControlsBusy(true, "AI 正在批改…");
  try {
    if(!submissionCapture)throw new Error('学习记录服务尚未就绪，请保留页面后重试');
    await submissionCapture.saved;
    if (!await confirmed()) return;
    const answer = await callAI(prompt, "feedback", {requiresImage:questionRequiresImage(rec,qIndex),parentOperationId:submission.id,guard:confirmed,context});
    if (!currentPage()) return;
    if (revision && revision===readDraft(field)?.id) writeDraft(field, originalAnswer, true);
    thinking.remove();
    messages.push({...detailedMessage('assistant',answer,captureScope),replyTo:submission.id});
    state.conversations[conversationKey] = messages;
    if (state.conversationKey === conversationKey) renderChatMessages(messages);
    saveLocalChat(identity.sourceRecordId, identity.sourceQIndex, messages);
    markRecordDone(rec);
    showHistory();
    refreshCatalogStatus();
    syncAnswerUpstream(rec, qIndex, text);
    archiveConversation(identity, messages);
  } catch (err) {
    if (!currentPage()) return;
    thinking.remove();
    messages.push(detailedMessage('system',`批改失败：${err.message || err}。再试一次？`,captureScope));
    if (state.conversationKey === conversationKey) renderChatMessages(messages);
    saveLocalChat(identity.sourceRecordId, identity.sourceQIndex, messages);
  } finally {
    state.isThinking = false;
    setAIControlsBusy(false, "");
  }
}

async function regenerateAIAnswer() {
  if (!state.currentRecord) return;
  if (state.isThinking) return;
  const rec = state.currentRecord;
  const qIndex = state.currentQIndex;
  const aiBody = $("#ai-answer-body");
  const original = aiBody.textContent;
  aiBody.innerHTML = `<em style="color:var(--text-muted)">AI 正在重新讲解……</em>`;
  const prompt = buildContextPrompt(rec, qIndex, "", "regenerate");
  state.isThinking = true;
  setAIControlsBusy(true, "AI 正在生成解析…");
  try {
    if (!await confirmed() || rec!==state.currentRecord || qIndex!==state.currentQIndex) return;
    const answer = await callAI(prompt, "feedback", {requiresImage:questionRequiresImage(rec,qIndex),guard:confirmed});
    if (!currentPage()) return;
    // 写入 in-memory（不落到 data 文件）
    if (!rec.ai_answers) rec.ai_answers = {};
    rec.ai_answers[String(qIndex)] = answer;
    if (state.currentRecord === rec && Number(state.currentQIndex) === Number(qIndex)) {
      aiBody.textContent = answer;
      appendAIAnswerNote(aiBody);
    }
  } catch (err) {
    if (state.currentRecord === rec && Number(state.currentQIndex) === Number(qIndex)) {
      aiBody.textContent = `生成失败：${err.message || err}\n\n${original}`;
      appendAIAnswerNote(aiBody);
    }
  } finally {
    state.isThinking = false;
    setAIControlsBusy(false, "");
  }
}

async function syncAnswerUpstream(rec, qIndex, text) {
  if (!getAuthedIdentity() || !await confirmed()) return;
  const identity = questionIdentity(rec, qIndex);
  const sourceRec = identity.sourceRecord;
  getAuthedIdentity()?.syncProgress?.({
    siteKey: SITE_KEY,
    itemKey: progressItemKey(identity.sourceRecordId, identity.sourceQIndex),
    itemTitle: questionLabel(sourceRec, identity.sourceQIndex),
    itemGroup: sourceRec?.typeLabel || sourceRec?.key,
    itemType: "answer",
    state: "done",
    progressPercent: 100,
    meta: {
      recordId: identity.sourceRecordId,
      qIndex: identity.sourceQIndex,
      text: text.slice(0, 8000),
    },
  })?.catch?.(() => {});
}

async function archiveConversation(identity = currentQuestionIdentity(), providedMessages = null) {
  if (!getAuthedIdentity() || !await confirmed()) return;
  if (!identity?.sourceRecordId) return;
  const rec = identity.sourceRecord;
  const qIndex = identity.sourceQIndex;
  const key = `${identity.sourceRecordId}#${qIndex}`;
  const messages = providedMessages || state.conversations[key];
  if (!messages?.length) return;
  const owner=window.BdfzLearningRecords?.scope;
  if(!owner || messages.some(message=>message.captureScope!==owner))return;
  // A new turn may extend a legacy snapshot, but never replace it with just this tab's turns.
  const sessionKey = `${SITE_KEY}-${identity.sourceRecordId}-q${qIndex}`;
  if (workspace?.history.loading || workspace?.history.partial) return;
  const archive = workspace?.history.archives.find(row=>row.siteKey===SITE_KEY && row.recordKind==='conversation' &&
    (row.sessionKey || row.recordKey)===sessionKey);
  const combined = new Map();
  for (const m of archive?.payload?.messages || []) combined.set(m.id || Symbol(),m);
  for (const m of loadLocalChat(identity.sourceRecordId,qIndex)) if (m.captureScope===owner) combined.set(m.id,m);
  for (const m of messages) combined.set(m.id,m);
  getAuthedIdentity()?.recordConversation?.({
    siteKey: SITE_KEY,
    sessionKey: `${SITE_KEY}-${identity.sourceRecordId}-q${qIndex}`,
    title: questionLabel(rec, qIndex).slice(0, 80),
    summary: messages[messages.length - 1]?.content?.slice(0, 120) || "高考对话",
    sourceUrl: window.location.href,
    messages: [...combined.values()].map(m => ({ id:m.id, role:m.role, content:m.content, createdAt:m.createdAt })),
    meta: { recordId: identity.sourceRecordId, qIndex,
      replyTo: {...archive?.payload?.meta?.replyTo,...Object.fromEntries([...combined.values()].filter(m=>m.replyTo).map(m=>[m.id,m.replyTo]))} },
  })?.catch?.(() => {});
}

/* =========================================================
 * 自定义题（日常作业）
 * ======================================================= */
async function submitCustomAssignment(form) {
  const data = Object.fromEntries(new FormData(form));
  const questionText = String(data.questionText || "").trim();
  const referenceAnswer = String(data.referenceAnswer || "").trim();
  const userAnswer = String(data.userAnswer || "").trim();
  const score = Number(data.score) || 0;
  if (!questionText || !userAnswer || !score) {
    flashStatus("请填写完整");
    return;
  }
  // 把自定义题展示在 workpad 里，并发起一次批改
  state.currentRecord = {
    id: `custom-${Date.now().toString(36)}`,
    year: "日常",
    key: "custom",
    typeLabel: "日常作业",
    topic: questionText.slice(0, 100),
    materials: [],
    questions: [{ qIndex: 1, text: questionText, score }],
    ai_answers: {},
    annotations: [],
    customMeta: { referenceAnswer, score, userAnswer },
  };
  state.byId.set(state.currentRecord.id, state.currentRecord);
  state.currentQIndex = 1;
  renderRecord(state.currentRecord);
  $("#user-answer").value = userAnswer;
  saveLocalAnswer(state.currentRecord.id, 1, userAnswer);
  // 触发批改
  await gradeUserAnswer();
}

/* =========================================================
 * 初始化 / 事件绑定
 * ======================================================= */
function initThemePicker() {
  applyTheme(loadStoredTheme());
}

function initCatalog() {
  buildCatalog("");
  const search = $("#catalog-search");
  if (search) {
    search.addEventListener("input", debounce((e) => buildCatalog(e.target.value), 200));
  }
  $("#open-catalog-btn")?.setAttribute("aria-controls", "catalog");
  $("#open-catalog-btn")?.setAttribute("aria-expanded", "false");
  $("#open-catalog-btn")?.addEventListener("click", () => {
    setCatalogOpen(!$("#catalog")?.classList.contains("open"));
  });
  $("#close-catalog-btn")?.addEventListener("click", () => {
    setCatalogOpen(false);
  });
  $("#catalog-backdrop")?.addEventListener("click", () => setCatalogOpen(false));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $("#catalog")?.classList.contains("open")) {
      setCatalogOpen(false);
    }
  });
  // 题型 / 年份 切换
  $$(".catalog-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.catalogMode = btn.dataset.mode;
      $$(".catalog-tab").forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
      buildCatalog(search?.value || "");
    });
  });
}

function initWorkpadBindings() {
  // 答案自动保存
  const answerInput = $("#user-answer");
  answerInput?.addEventListener("input", (e) => {
    if (!state.currentRecord || !currentPage()) return;
    const field = 'answer:'+state.conversationKey;
    const op = detailedDraft(e.target.value,'student_answer',e.inputType || '',readDraft(field)?.operationId || '');
    if (writeDraft(field,e.target.value,false,op)) flashStatus("草稿已保存到本机");
  });

  $("#save-answer-btn")?.addEventListener("click", () => {
    if (!state.currentRecord || !currentPage()) return;
    const text = answerInput.value;
    const field = 'answer:'+state.conversationKey;
    const op = detailedCapture('answer.save',{text},{status:'succeeded',revisesOperationId:readDraft(field)?.operationId || ''});
    if (writeDraft(field,text,false,op?.operation.operationId)) flashStatus("草稿已保存到本机");
  });

  $("#copy-answer-btn")?.addEventListener("click", () => {
    if (!answerInput.value) { flashStatus("还没写答案"); return; }
    copyText(answerInput.value, "我的答案已复制");
  });

  $("#grade-btn")?.addEventListener("click", () => gradeUserAnswer());

  $("#copy-question-btn")?.addEventListener("click", () => {
    const rec = state.currentRecord; if (!rec) return;
    const q = (rec.questions || []).find((x) => Number(x.qIndex) === Number(state.currentQIndex));
    const txt = q ? q.text : (rec.topic || "");
    copyText(txt, "题目已复制");
  });

  $("#copy-ai-answer-btn")?.addEventListener("click", () => {
    const txt = $("#ai-answer-body").innerText;
    copyText(txt, "AI 答案已复制");
  });

  $("#regenerate-ai-btn")?.addEventListener("click", () => regenerateAIAnswer());

  $("#copy-chat-btn")?.addEventListener("click", () => {
    const messages = state.conversations[state.conversationKey] || [];
    if (!messages.length) { flashStatus("没有可复制的对话"); return; }
    const txt = messages.map((m) => `${m.role === "user" ? "我" : "AI"}：\n${m.content}`).join("\n\n----\n\n");
    copyText(txt, "对话已复制");
  });

  $("#chat-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("#chat-input");
    const v = input.value.trim();
    if (!v) return;
    dispatchChat(v);
  });

  $("#chat-input")?.addEventListener("input", e => {
    if (!state.currentRecord || !currentPage()) return;
    const field = 'ask:'+state.conversationKey;
    const op = detailedDraft(e.target.value,'student_chat_draft',e.inputType || '',readDraft(field)?.operationId || '');
    writeDraft(field, e.target.value, false, op);
  });
  $("#chat-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      $("#chat-form").requestSubmit();
    }
  });

  $("#discussion-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    submitQuestionDiscussion();
  });

  $("#discussion-shell")?.addEventListener("toggle", (e) => {
    if (!e.currentTarget.open) {
      $("#question-discussion").hidden = true;
      state.discussionLoadSeq += 1;
      return;
    }
    renderDiscussionPanel();
  });
}

function initQuestionNavigation() {
  const move = (delta) => {
    const rec = state.currentRecord;
    if (!rec) return;
    const questions = rec.questions?.length ? rec.questions : [{ qIndex: 1 }];
    const current = questions.findIndex((q) => Number(q.qIndex) === Number(state.currentQIndex));
    const next = questions[current + delta];
    if (next) selectQuestion(next.qIndex);
  };
  $("#prev-question-btn")?.addEventListener("click", () => move(-1));
  $("#next-question-btn")?.addEventListener("click", () => move(1));
}

function initPassageDelegate() {
  // 点击原文中的 annotation -> 选择对应题目
  $("#passage")?.addEventListener("click", (e) => {
    const span = e.target.closest(".anno");
    if (span && span.dataset.qIndex) {
      selectQuestion(Number(span.dataset.qIndex));
    }
    const copyBtn = e.target.closest('[data-action="copy-material"]');
    if (copyBtn) {
      const rec = state.currentRecord; if (!rec) return;
      const m = rec.materials?.find((x) => x.key === copyBtn.dataset.material);
      if (m) copyText(m.text, `${m.label}已复制`);
    }
    const copyQBtn = e.target.closest('[data-action="copy-inline-q"]');
    if (copyQBtn) {
      const rec = state.currentRecord; if (!rec) return;
      const q = rec.questions?.find((x) => Number(x.qIndex) === Number(copyQBtn.dataset.qIndex));
      if (q) copyText(q.text, `第 ${q.qIndex} 题已复制`);
    }
    const copyExamBtn = e.target.closest('[data-action="copy-exam"]');
    if (copyExamBtn) {
      const rec = state.currentRecord; if (!rec?.isExam) return;
      const parts = [];
      parts.push(`【${rec.typeLabel}】`);
      for (const sec of rec.sections) {
        parts.push(`\n── ${sec.label} ──`);
        if (sec.topic) parts.push(sec.topic);
        for (const m of sec.materials) parts.push(`【${m.label}】\n${m.text}`);
        if (sec.annotation) parts.push(sec.annotation);
        for (const q of rec.questions.filter((x) => x.qIndex >= sec.qStart && x.qIndex <= sec.qEnd)) {
          const pointLabel = questionPointLabel(rec, q.qIndex);
          parts.push(`\n第 ${q.qIndex} 题${pointLabel ? `（${pointLabel}）` : ""}：${q.text}`);
        }
      }
      copyText(parts.join("\n"), "整套题目已复制");
    }
  });
}

function initCustomDialog() {
  const dlg = $("#custom-dialog");
  $("#open-custom-btn")?.addEventListener("click", () => {
    dlg?.showModal();
  });
  dlg?.querySelector('[data-action="cancel"]')?.addEventListener("click", () => dlg.close());
  dlg?.querySelector("form")?.addEventListener("submit", (e) => {
    if (e.submitter?.dataset?.action === "cancel") return;
    e.preventDefault();
    submitCustomAssignment(e.target);
    dlg.close();
  });
}

// Only the public, hash-checked paper is available while sign-in is pending.
// Do not initialize a guest workspace, restore drafts or record this preview.
function initPaperPreview(pendingCatalog) {
  const panel = $("#paper-preview");
  if (!panel) return;
  const select = $("select", panel), paper = $("article", panel);
  let catalog;
  async function show() {
    if (!panel.open || panel.hidden || select.disabled) return;
    select.disabled = true;
    paper.textContent = "正在加载真题…";
    try {
      if (!catalog) {
        catalog = await pendingCatalog || await fetchCatalog();
        for (const {year} of catalog.parts.filter(p=>p.year!==9999).sort((a,b)=>b.year-a.year)) {
          select.add(new Option(year+" 年", String(year)));
        }
        select.hidden = false;
      }
      const part = catalog.parts.find(p=>p.year===Number(select.value));
      const bytes = await fetchPart(part);
      if (panel.hidden) return;
      const page = document.createDocumentFragment();
      for (const rec of JSON.parse(new TextDecoder().decode(bytes)).map(applyReviewedSource)) {
        const questions = rec.questions?.filter(q=>!q.sourceIdentity);
        if (!questions?.length) continue;
        const heading = document.createElement("h3");
        heading.textContent = rec.topic || rec.typeLabel;
        page.append(heading);
        if (rec.materials?.length) renderPassageBody(page, rec, rec.annotations || [], {readOnly:true});
        for (const question of questions) {
          const body = document.createElement("div");
          body.className = "active-question-body";
          body.innerHTML = renderQuestionBody(rec, question);
          page.append(body);
        }
      }
      paper.replaceChildren(page);
    } catch {
      paper.textContent = "真题加载失败，请检查网络后收起并重新展开。";
    } finally {
      select.disabled = false;
    }
  }
  select.addEventListener("change", show);
  panel.addEventListener("toggle", show);
}

async function init() {
  // Only public bytes may overlap authentication. Adoption reads scoped storage later.
  const catalog = fetchCatalog().catch(() => null);
  catalog.then(warmDefaultPaper);
  initPaperPreview(catalog);
  const {openWorkspace} = await import('./practice-history.js?v=20261228-return');
  workspace = await openWorkspace({ready:readyCaptureScope,invalidate:clearPractice,refresh:refreshAfterRead});
  if (!workspace) return;
  state.identityAuthenticated = workspace.signed;
  initDetailedCapture();
  initThemePicker();
  initCustomDialog();
  initPassageDelegate();
  initWorkpadBindings();
  initQuestionNavigation();

  loadLocalProgress();

  try {
    await loadContent(catalog);
  } catch (err) {
    $("#catalog-tree").innerHTML = `<p class="catalog-empty" style="color:var(--danger)">题目数据加载失败：${escapeHtml(err.message)}</p>`;
    return;
  }
  if (!currentPage()) return;

  // site-auth.js creates the widget itself. Registering the key must not start
  // a second session refresh or another automatic replay.
  try { getIdentity()?.ensureWidget?.({ siteKey: SITE_KEY }); } catch (_) {}
  if (!await workspace.whenActive()) return;
  const saved = readLastPosition();
  let initial = await workspace.loadInitial(!saved?.recordId);
  if (workspace.signed && !initial && await workspace.whenActive()) {
    // Suspended or superseded: read again only after the fresh foreground check.
    initial = await workspace.loadInitial(!saved?.recordId);
  }
  if (!await workspace.whenActive()) return;
  await hydrateProgressFromServer(initial?.progress ?? null);
  if (!currentPage()) return;
  initCatalog();

  // 尝试恢复上次位置
  restoring = true;
  await restoreLastPosition(saved, initial?.events);
  if (!currentPage()) return;
  if (!state.currentRecord) {
    const availableYears = [...new Set(state.data.map((rec) => Number(rec.year)))]
      .filter((year) => Number.isFinite(year) && year !== 9999)
      .sort((a, b) => b - a);
    const defaultYear = availableYears.find((year) => yearSummary(year)?.collectionComplete);
    if (defaultYear) await selectYearExam(defaultYear);
    else if (state.data[0]) await selectRecord(state.data[0].id);
  }
  restoring = false;
}

function progressState(item) {
  if (item?.state === "done" || item?.state === "completed") return "done";
  if (item?.state !== "in_progress") return null;
  return Number(item.meta?.progressPercent ?? item.progressPercent) >= 100 ? "done" : "in_progress";
}

function mergeReadProgress(recordId, status) {
  if (status && state.readProgress[recordId] !== "done") state.readProgress[recordId] = status;
}

function restoreLegacyLocalProgress() {
  try {
    const legacy = JSON.parse(localStorage.getItem(storageName("gaokao_read_progress")) || "{}");
    const groups = new Map();
    for (const rec of state.data) {
      const key = `${rec.key}-${rec.year}`;
      groups.set(key, (groups.get(key) || 0) + 1);
    }
    for (const rec of state.data) {
      const key = `${rec.key}-${rec.year}`;
      if (groups.get(key) !== 1) continue;
      const status = legacy[key];
      if (status === "done" || status === "in_progress") mergeReadProgress(rec.id, status);
    }
    saveLocalProgress();
  } catch (_) {}
}

async function hydrateProgressFromServer(snapshot) {
  const id = getAuthedIdentity();
  if (!id?.api) return;
  try {
    const path = `/api/progress?site=${encodeURIComponent(SITE_KEY)}`;
    const res = snapshot !== undefined ? snapshot : workspace ? await workspace.read(path) : await id.api(path);
    if (!Array.isArray(res?.items)) return;
    const aliases = new Map();
    const legacyCounts = new Map();
    for (const rec of state.data) {
      const key = rec.legacy_progress_key;
      if (key) legacyCounts.set(key, (legacyCounts.get(key) || 0) + 1);
    }
    for (const rec of state.data) {
      aliases.set(`paper-${rec.id}`, rec.id);
      if (legacyCounts.get(rec.legacy_progress_key) === 1) {
        for (const prefix of ["question", "answer"]) aliases.set(`${prefix}-${rec.legacy_progress_key}`, rec.id);
      }
    }
    const years = new Set(state.data.map((rec) => Number(rec.year)));
    for (const it of res.items) {
      if (it?.siteKey !== SITE_KEY) continue;
      const answer = /^answer-(.+)-q(\d+)$/.exec(it.itemKey);
      if (answer && workspace) workspace.history.progress.set(answer[1]+'#'+answer[2], {done:progressState(it)==='done',text:it.meta?.text});
      let recId = aliases.get(it.itemKey);
      const exam = String(it.itemKey || "").match(/^paper-exam-(\d+)$/);
      if (!recId && exam && years.has(Number(exam[1]))) recId = `exam-${exam[1]}`;
      if (recId) mergeReadProgress(recId, progressState(it));
    }
    saveLocalProgress();
    refreshCatalogStatus();
  } catch (_) {}
}

function readLastPosition() {
  try { return JSON.parse(localStorage.getItem(storageName("gk_last_position")) || "null"); } catch (_) { return null; }
}

async function restoreLastPosition(saved = readLastPosition(), events) {
  // 用户已经手动选择了题目就别覆盖
  if (state.currentRecord) return;
  const restorePayload = async (payload) => {
    if (!payload?.recordId) return false;
    const examMatch = String(payload.recordId).match(/^exam-(\d+)$/);
    if (!examMatch && !state.byId.has(payload.recordId)) return false;
    const open = { qIndex: payload.qIndex };
    if (examMatch) await selectYearExam(Number(examMatch[1]), open);
    else await selectRecord(payload.recordId, open);
    return true;
  };
  if (saved?.recordId) {
    if (state.currentRecord) return;  // 又被用户抢先选了
    if (await restorePayload(saved)) return;
  }
  const id = getAuthedIdentity();
  if (id?.api) {
    try {
      // A malformed local position can still fall back to an independently checked read.
      const res = events !== undefined ? events : saved?.recordId ? await workspace.read('/api/data-records?site=gk&kind=event&limit=200') : null;
      if (state.currentRecord) return;
      const item = res?.records?.find(row=>row.siteKey==="gk" && row.recordKey==="gk-last-position");
      const payload = item?.payload || {};
      await restorePayload(payload);
    } catch (_) {}
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}

// 调试入口（生产可保留，体积可忽略）
window.gkState = state;
window.gkSelectRecord = selectRecord;
window.gkSelectQuestion = selectQuestion;
