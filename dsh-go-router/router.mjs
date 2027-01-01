#!/usr/bin/env node
/**
 * router.mjs — 独立模型路由进程（room/341cy）
 *
 * 对外暴露一个假模型 router/auto，内部按权重/顺序挑真模型转发给上游；
 * 429/503/超时自动换下一个，失败模型 60 秒跳过，5 分钟 2 次熔断 10 分钟；
 * SSE 流不缓冲透传，响应 model 字段改回假模型名；
 * 配置热加载，sync 拉上游模型，status 看状态，JSONL 日志。
 *
 * 规格蓝本：wwzwy/pi-route（pi-route-pool v1.4.3）行为语义，不搬代码。
 * 零依赖：只用 node 内置模块（node 18+ global fetch）。
 */
import { createServer } from 'node:http';
import { readFileSync, statSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { sanitizeToolMessages } from './sanitize-tools.mjs';
import { wrapChatBody, rescueChannelReject, isChannelReject, identityHeaders } from './channel-wrap.mjs';

const DIR = '/root/router-gw';
const CONFIG_PATH = join(DIR, 'router-config.json');
const STATE_PATH = join(DIR, 'router-state.json');
const LOG_PATH = join(DIR, 'router.log.jsonl');

// ---------- 日志 ----------
function log(action, extra = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), action, ...extra });
  try { writeFileSync(LOG_PATH, line + '\n', { flag: 'a' }); } catch {}
}

// ---------- 配置（热加载） ----------
let cfgCache = null;
let cfgMtime = 0;
function loadConfig(force = false) {
  try {
    const m = statSync(CONFIG_PATH).mtimeMs;
    if (!force && cfgCache && m === cfgMtime) return cfgCache;
    cfgCache = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    cfgMtime = m;
    return cfgCache;
  } catch (e) {
    if (cfgCache) return cfgCache; // 读坏了用旧的，不让服务挂
    log('config_error', { error: String(e) });
    return { pool: { virtualModel: 'router/auto', mode: 'weighted', entries: [] }, upstreams: [], failure: { skipSeconds: 60, circuitBreaker: { windowMinutes: 5, threshold: 2, openMinutes: 10 } }, recentPenalty: { seconds: 8, discount: 0.25 } };
  }
}

// ---------- 状态 ----------
function loadState() {
  try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); }
  catch { return { failures: {}, circuits: {}, recent: {} }; }
}
function saveState(state) {
  try { writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); } catch {}
}

// ---------- 原子写配置（20270101 加固）----------
// 裸 writeFileSync 覆盖写：写一半进程死 = 配置截断，loadConfig 静默回退空池、路由全死无告警。
// 改为 tmp+rename：rename 在同文件系统上是原子操作，截断文件永不存在。
// 串行化：sync / admin / message_end 各自读-改-写，无锁并发会互相覆盖（lost update）。
const cfgWriteQueue = Promise.resolve();
function writeConfigAtomic(obj) {
  const task = cfgWriteQueue.then(() => {
    const tmp = CONFIG_PATH + '.tmp';
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    renameSync(tmp, CONFIG_PATH);
  });
  cfgWriteQueue = task.catch(() => {}); // 排队不断链
  return task;
}

// ---------- state 定期清理（20270101）----------
// failures/circuits 只在 key 被挑中/检查时清；recent 只写不删 → state 随「曾用过的不同 key」单调增长。
// 每 10 分钟清一次：过期 failures/circuits 删除，不在当前池的孤儿 key 删除。
const STATE_PRUNE_MS = 10 * 60_000;
function pruneState() {
  try {
    const state = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    const cfgNow = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    const valid = new Set(((cfgNow.pool?.entries) || []).map((e) => e.upstream + '/' + e.model));
    const winMs = (cfgNow.failure?.circuitBreaker?.windowMinutes || 5) * 60000;
    let removed = 0;
    for (const k of Object.keys(state.failures || {})) {
      const f = state.failures[k];
      if (!valid.has(k) || (f.last && Date.now() - f.last > winMs)) { delete state.failures[k]; removed++; }
    }
    for (const k of Object.keys(state.circuits || {})) {
      const c = state.circuits[k];
      if (!valid.has(k) || (c.openUntil && Date.now() >= c.openUntil)) { delete state.circuits[k]; removed++; }
    }
    for (const k of Object.keys(state.recent || {})) {
      if (!valid.has(k)) { delete state.recent[k]; removed++; }
    }
    if (removed) { saveState(state); log('state_prune', { removed }); }
  } catch {}
}
setInterval(pruneState, STATE_PRUNE_MS);

// ---------- 挑选 ----------
function keyOf(entry) { return entry.upstream + '/' + entry.model; }

/** 条目当前是否可选（启用、权重>0、未熔断、60 秒内未失败） */
function isAvailable(entry, state, cfg, now) {
  if (!entry || entry.enabled === false || !(entry.weight > 0)) return false;
  const k = keyOf(entry);
  const f = state.failures[k];
  if (f && now - f.last < cfg.failure.skipSeconds * 1000) return false;
  const c = state.circuits[k];
  if (c) {
    if (now < c.openUntil) return false;
    // 熔断到期：清掉失败计数，计数从头来（朝霞 fresh-eyes 审出的 bug A）
    delete state.circuits[k];
    delete state.failures[k];
  }
  return true;
}

/** 加权随机挑一个（pi-route 语义：8 秒内用过的降权 25%） */
function pickWeighted(available, state, cfg, now) {
  const pen = cfg.recentPenalty;
  const scored = available.map((e) => {
    const k = keyOf(e);
    const last = state.recent[k] || 0;
    const discount = last && now - last < pen.seconds * 1000 ? pen.discount : 1;
    return { e, w: e.weight * discount };
  });
  const total = scored.reduce((s, x) => s + x.w, 0);
  if (total <= 0) return available[0] ?? null;
  let r = Math.random() * total;
  for (const x of scored) { r -= x.w; if (r <= 0) return x.e; }
  return scored[scored.length - 1].e;
}

/** ordered 模式：粘性，永远挑第一个可用的 */
function pickOrdered(available) { return available[0] ?? null; }

// ---------- 失败记账 ----------
function recordFailure(state, cfg, entry, now) {
  const k = keyOf(entry);
  const cb = cfg.failure.circuitBreaker;
  const winMs = cb.windowMinutes * 60000;
  let f = state.failures[k];
  if (!f || now - f.first > winMs) f = state.failures[k] = { first: now, count: 0 };
  f.count += 1;
  f.last = now;
  if (f.count >= cb.threshold) {
    state.circuits[k] = { openUntil: now + cb.openMinutes * 60000, since: now };
    log('circuit_open', { model: k, openMinutes: cb.openMinutes });
  }
  log('fail', { model: k, count: f.count });
}
function recordSuccess(state, entry) {
  const k = keyOf(entry);
  delete state.failures[k];
  delete state.circuits[k];
}

// ---------- 转发 ----------
function upstreamOf(cfg, id) { return cfg.upstreams.find(u => u.id === id); }

async function forwardOnce(cfg, entry, body, headers) {
  const up = upstreamOf(cfg, entry.upstream);
  if (!up) throw new Error('unknown upstream: ' + entry.upstream);
  let authHeader = null;
  if (up.auth?.type === 'bearer' && up.auth.tokenFile) {
    try { authHeader = 'Bearer ' + readFileSync(up.auth.tokenFile, 'utf8').trim(); }
    catch { authHeader = null; }
  }
  const url = up.baseUrl.replace(/\/$/, '') + '/chat/completions';
  // 渠道闸门身份头：只给 WB 上游加，且下游显式传来的头优先（不覆盖用户配置）
  const wrapCfg = up.channelWrap || {};
  const headersOut = wrapCfg.identityHeaders !== false
    ? { ...identityHeaders(), ...headers }
    : { ...headers };
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headersOut, ...(authHeader ? { authorization: authHeader } : {}) },
    body,
    signal: AbortSignal.timeout(120000), // 20270101：上游挂死不再永久悬挂（120s 与长流式任务兼容）
  });
  return res;
}

/** 思考强度适配：每个模型按上游声明的 supportedEfforts 选最近档，不声明则原样透传 */
const EFFORT_ORDER = ['off', 'none', 'low', 'medium', 'high', 'xhigh', 'max'];
function normalizeEffort(entry, effort, state, cfg) {
  const caps = cfg.modelEfforts?.[entry.upstream + '/' + entry.model] || cfg.modelEfforts?.[entry.model];
  const supported = caps?.supportedEfforts;
  if (!Array.isArray(supported) || supported.length === 0) return effort; // 未知模型：原样透传，沿用能力 400 换模型
  if (supported.includes(effort)) return effort;
  const idx = EFFORT_ORDER.indexOf(effort);
  if (idx < 0) return supported.includes(caps.defaultEffort) ? caps.defaultEffort : supported[0];
  // 优先向下取最近可用档（避免意外更贵/更长思考），其次向上
  for (let i = idx - 1; i >= 0; i--) if (supported.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  for (let i = idx + 1; i < EFFORT_ORDER.length; i++) if (supported.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  return supported[0];
}

/** 可重试的状态码（与 pi-route 的可重试错误一致） */
function retryableStatus(code) { return code === 429 || code === 503 || code === 500 || code === 502 || code === 504 || code === 529; }

// ---------- HTTP 服务 ----------
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const cfg = loadConfig();
  try {
    // GET /v1/models —— 假模型 + 池内启用的具体模型（面板里都能选）
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const vm = cfg.pool?.virtualModel || 'router/auto';
      const allEfforts = [...new Set(Object.values(cfg.modelEfforts || {}).flatMap((c) => c?.supportedEfforts || []))];
      const effortCard = (id) => {
        const caps = cfg.modelEfforts?.[id];
        if (!caps?.supportedEfforts?.length && id !== vm) return {};
        const supported = id === vm ? (allEfforts.length ? allEfforts : ['high']) : caps.supportedEfforts;
        return { reasoning_efforts: supported, ...(caps?.defaultEffort ? { default_reasoning_effort: caps.defaultEffort } : {}) };
      };
      const data = [{ id: vm, object: 'model', owned_by: 'router-gw', ...effortCard(vm) }];
      for (const e of cfg.pool?.entries || []) {
        if (e.enabled !== false) data.push({ id: e.model, object: 'model', owned_by: 'router-gw', ...effortCard(e.model) });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data }));
      return;
    }

    // GET /status —— 池状态
    if (req.method === 'GET' && url.pathname === '/status') {
      const state = loadState();
      const now = Date.now();
      const rows = (cfg.pool?.entries || []).map((e) => {
        const k = keyOf(e);
        const f = state.failures[k];
        const c = state.circuits[k];
        return {
          model: k,
          enabled: e.enabled !== false,
          weight: e.weight,
          mode: cfg.pool?.mode,
          tripped: !!c && now < c.openUntil,
          circuitUntil: c?.openUntil || null,
          lastFail: f?.last || null,
          lastUsed: state.recent[k] || null,
        };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ virtualModel: cfg.pool?.virtualModel, entries: rows, now: new Date(now).toISOString() }));
      return;
    }

    // GET /admin —— 一键按钮管理面板（主人自己点，不用碰 JSON）
    if (req.method === 'GET' && url.pathname === '/admin') {
      const state = loadState();
      const now = Date.now();
      const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); // 20270101：单引号也要转义，否则模型名含 ' 可破 onclick JS
      const entries = cfg.pool?.entries || [];
      // 仅显示排序：已启用排在前面（保持各自原相对顺序）；禁用后自动回到原位置。不写回配置、不影响轮换。
      const sortedRows = entries.map((e, idx) => ({ e, idx })).sort((a, b) =>
        (b.e.enabled !== false ? 1 : 0) - (a.e.enabled !== false ? 1 : 0) || a.idx - b.idx
      );
      const rows = sortedRows.map(({ e }) => {
        const k = keyOf(e);
        const c = state.circuits[k];
        return `<tr>
<td>${esc(e.model)}</td>
<td>${esc(e.upstream)}</td>
<td>${e.enabled !== false ? '✅' : '⬜'}</td>
<td class="tripped">${c && now < c.openUntil ? '🔴熔断' : ''}</td>
<td><input class="w" type="number" min="0" value="${e.weight}" data-key="${esc(e.upstream + '/' + e.model)}"></td>
<td><button class="btn" onclick="act('toggle','${esc(e.upstream)}','${esc(e.model)}')">${e.enabled !== false ? '禁用' : '启用'}</button></td>
</tr>`;
      }).join('');
      const ups = (cfg.upstreams || []).map((u) => `<option value="${esc(u.id)}">${esc(u.id)} — ${esc(u.baseUrl)}</option>`).join('');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store, no-cache, must-revalidate' });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>路由池管理</title>
<style>
body{font-family:system-ui;margin:2em;background:#f6f7f9;color:#222}
h1{font-size:1.2em} table{border-collapse:collapse;background:#fff;width:100%}
td,th{border:1px solid #ddd;padding:.5em;font-size:.9em} th{background:#eee}
.w{width:5em} .btn{cursor:pointer;padding:.3em .8em;border:1px solid #888;border-radius:4px;background:#fff}
.btn:hover{background:#e8f0fe}
input[type=text],input[type=number]{padding:.3em;border:1px solid #bbb;border-radius:4px}
.addbox{margin-top:1.5em;background:#fff;padding:1em;border-radius:6px}
.tripped{color:#c00;font-weight:bold}
.note{color:#666;font-size:.85em}
#status{position:sticky;top:0;background:#fffbe6;border:1px solid #e0c97a;padding:.5em .8em;border-radius:4px;margin:0 0 1em;display:none;font-size:.9em}
</style></head><body>
<div id="status"></div>
<h1>路由池管理（保存即生效，不用重启） <span class="note" style="font-weight:normal">页面版本 v2026-12-27.22 · 若看不到这行字请按 Ctrl+F5 强制刷新</span></h1>
<p class="note">假模型 <b>router/auto</b> 对外；池内条目按权重轮换，失败自动换下一个。熔断中的模型会自动绕开。</p>
<table><tr><th>模型</th><th>上游</th><th>启用</th><th>状态</th><th>权重</th><th>操作</th></tr>
${rows}</table>
<p class="note">改完权重点「保存权重」；增删模型用下面的表单。</p>
<button class="btn" onclick="saveWeights()">保存权重</button>
<button class="btn" onclick="syncModels()">同步上游模型清单</button>
<div class="addbox" id="dshgoBox">
<h3>从 dsh-go 导入模型</h3>
<p class="note">读取你在 dsh-go 里已配置的通道，勾选模型一键搬进池子（新条目默认停用，搬完在下面表格点「启用」才参与轮换）。注意：路由没有 dsh-go 通道的密钥，远程通道导入后调用可能 401，可在下面填密钥；Anthropic 协议的通道（智谱）v1 不支持。</p>
<button class="btn" onclick="loadDshGo()">读取 dsh-go 通道清单</button>
<span id="dshgoList"></span>
</div>
<div class="addbox">
<h3>添加模型进池</h3>
<p class="note">模型名要和上游 /v1/models 里的一致（可点上面的「同步上游模型清单」先看有哪些）。</p>
<label>上游 <select id="up">${ups}<option value="__new">＋ 新上游（手动填端点）</option></select></label><br><br>
<span id="newUp" style="display:none"><label>新上游 id <input id="upId" type="text" placeholder="myapi"></label><br><br>
<label>端点 baseUrl <input id="upUrl" type="text" placeholder="http://127.0.0.1:xxxx/v1"></label><br><br></span>
<label>模型名 <input id="model" type="text" placeholder="gpt-xxx"></label><br><br>
<label>权重 <input id="weight" type="number" min="0" value="80"></label><br><br>
<button class="btn" onclick="addModel()">添加进池</button>
</div>
<script>
function setStatus(msg, isErr){
  const el = document.getElementById('status');
  el.textContent = msg;
  el.style.display = 'block';
  el.style.background = isErr ? '#ffe9e9' : '#fffbe6';
  el.style.borderColor = isErr ? '#e09a9a' : '#e0c97a';
  if(!isErr){ setTimeout(function(){ if(el.textContent === msg) el.style.display = 'none'; }, 8000); }
}
async function act(action, upstream, model){
  const body = {action};
  if(upstream) body.upstream = upstream;
  if(model) body.model = model;
  await fetch('/admin/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  location.reload();
}
async function addModel(){
  const up = document.getElementById('up').value;
  const model = document.getElementById('model').value.trim();
  if(!model){setStatus('模型名不能空', true);return}
  const body = {action:'add', upstream: up, model, weight: Number(document.getElementById('weight').value)||0};
  if(up === '__new'){
    body.upId = document.getElementById('upId').value.trim();
    body.upUrl = document.getElementById('upUrl').value.trim();
    if(!body.upId || !body.upUrl){setStatus('新上游要填 id 和端点', true);return}
  }
  const r = await fetch('/admin/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const j = await r.json();
  if(j.error){ setStatus('失败：'+j.error, true); return; }
  setStatus('已添加，刷新中…');
  setTimeout(function(){ location.reload(); }, 600);
}
async function saveWeights(){
  const weights = {};
  document.querySelectorAll('input.w').forEach(function(el){ weights[el.dataset.key] = Number(el.value); });
  await fetch('/admin/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'saveWeights',weights})});
  location.reload();
}
async function syncModels(){
  setStatus('正在同步上游模型清单…');
  try{
    const r = await fetch('/sync-models',{method:'POST'});
    const j = await r.json();
    setStatus('同步完成：新增 ' + (j.added||0) + ' 个模型（新模型默认停用，要在表格里点启用才参与轮换）');
  }catch(e){ setStatus('同步失败：' + e.message, true); return; }
  setTimeout(function(){ location.reload(); }, 1200);
}
async function loadDshGo(){
  setStatus('正在读取 dsh-go 通道清单…');
  let r, j;
  try{ r = await fetch('/admin/dshgo'); j = await r.json(); }
  catch(e){ setStatus('读取失败：' + e.message, true); return; }
  if(j.error){ setStatus(j.error, true); return; }
  if(!j.channels || !j.channels.length){ setStatus('没读到 dsh-go 通道（文件不存在或为空）', true); return; }
  let h = '';
  for(const c of j.channels){
    const note = c.protocol === 'anthropic' ? '（Anthropic 协议，v1 不支持）' : (c.baseUrl.includes('127.0.0.1') ? '' : '（路由无此通道密钥，可能 401）');
    h += '<fieldset style="margin:.6em 0;border:1px solid #ccc"><legend>' + esc(c.name) + '（' + esc(c.id) + '）' + note + '</legend>';
    for(const m of c.models){
      h += '<label style="margin-right:1em"><input type="checkbox" class="dshm" data-up="' + esc(c.id) + '" data-model="' + esc(m) + '"> ' + esc(m) + '</label>';
    }
    h += '</fieldset>';
  }
  document.getElementById('dshgoList').innerHTML = h + '<br><label>导入权重 <input id="dshw" type="number" min="0" value="80"></label> <label>密钥（可空，远程通道用） <input id="dshToken" type="text" placeholder="sk-xxx"></label><br><button class="btn" onclick="importDshGo()">导入选中进池</button>';
  setStatus('读到了 ' + j.channels.length + ' 个通道，已列在下面，勾选后点「导入选中进池」');
  document.getElementById('dshgoList').scrollIntoView({behavior:'smooth'});
}
async function importDshGo(){
  const groups = {};
  document.querySelectorAll('.dshm:checked').forEach(function(el){
    (groups[el.dataset.up] = groups[el.dataset.up] || []).push({ model: el.dataset.model, enabled: false, weight: Number(document.getElementById('dshw').value) || 80 });
  });
  const keys = Object.keys(groups);
  if(!keys.length){ setStatus('先勾选要导入的模型', true); return; }
  const upToken = document.getElementById('dshToken').value.trim();
  for(const chId of keys){
    const body = { action:'importDshGo', channelId: chId, models: groups[chId] };
    if(upToken) body.upToken = upToken;
    await fetch('/admin/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  }
  setStatus('已导入，刷新中…');
  setTimeout(function(){ location.reload(); }, 800);
}
document.getElementById('up').onchange = function(){
  document.getElementById('newUp').style.display = this.value === '__new' ? '' : 'none';
};
</script></body></html>`);
      return;
    }

    // GET /admin/dshgo —— 读取 dsh-go 已配置的通道清单（只读数据文件，不 import 它的代码）
    if (req.method === 'GET' && url.pathname === '/admin/dshgo') {
      const file = cfg.dshGoChannelsFile || '/root/.dsh/dsh-go/agents/model-channels.json';
      let channels = [];
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        channels = (raw.channels || []).filter((c) => {
          const base = c.endpoints?.openai || '';
          if (!base) return false;                        // 没有 OpenAI 端点的跳过
          if (c.id === 'router-local') return false;      // 跳过路由自己的通道
          if (base.includes('127.0.0.1:40124')) return false; // 跳过指向路由自己的
          return true;
        }).map((c) => {
          const base = c.endpoints?.openai || '';
          const isAnthropic = /\/anthropic|\/messages\b/.test(base);
          return { id: c.id, name: c.name, baseUrl: base, transport: c.transport || 'direct', models: c.models || [], protocol: isAnthropic ? 'anthropic' : 'openai' };
        });
      } catch (e) {
        log('admin_dshgo_read_error', { error: String(e) });
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '读 dsh-go 通道清单失败：' + String(e) }));
        return;
      }
      log('admin_dshgo_read', { channels: channels.length });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ channels }));
      return;
    }

    // POST /admin/action —— 按钮点击的后端动作
    if (req.method === 'POST' && url.pathname === '/admin/action') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const cfg0 = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
      const findEntry = (up, model) => (cfg0.pool?.entries || []).find((e) => e.upstream === up && e.model === model);
      if (body.action === 'toggle') {
        const e = findEntry(body.upstream, body.model);
        if (!e) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'entry not found' })); return; }
        e.enabled = e.enabled === false;
        await writeConfigAtomic(cfg0);
        log('admin_toggle', { model: keyOf(e), enabled: e.enabled });
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
        return;
      }
      if (body.action === 'saveWeights') {
        const map = new Map();
        for (const e of cfg0.pool?.entries || []) map.set(e.upstream + '/' + e.model, e);
        let n = 0;
        for (const [k, w] of Object.entries(body.weights || {})) {
          const [up, model] = k.split('/');
          const e = map.get(k);
          if (e && Number.isFinite(Number(w))) { e.weight = Math.max(0, Number(w)); n++; }
        }
        await writeConfigAtomic(cfg0);
        log('admin_weights', { changed: n });
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
        return;
      }
      if (body.action === 'add') {
        if (body.upstream === '__new') {
          if (!body.upId || !body.upUrl) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'upId 和 upUrl 必填' })); return; }
          if ((cfg0.upstreams || []).some((u) => u.id === body.upId)) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: '上游 id 已存在' })); return; }
          cfg0.upstreams.push({ id: body.upId, baseUrl: body.upUrl, auth: { type: 'none' } });
        }
        if (!findEntry(body.upstream, body.model)) {
          cfg0.pool.entries.push({ upstream: body.upstream, model: body.model, enabled: true, weight: Number(body.weight) || 80 });
          log('admin_add', { model: body.upstream + '/' + body.model });
        }
        await writeConfigAtomic(cfg0);
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
        return;
      }
      if (body.action === 'syncModels') {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
        return;
      }
      if (body.action === 'importDshGo') {
        // 从 dsh-go 通道导入模型进池：上游按端点去重复用；条目已存在则更新权重/开关
        const file = cfg0.dshGoChannelsFile || '/root/.dsh/dsh-go/agents/model-channels.json';
        let ch = null;
        try { ch = (JSON.parse(readFileSync(file, 'utf8')).channels || []).find((c) => c.id === body.channelId); } catch (e) {}
        if (!ch) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'dsh-go channel not found' })); return; }
        const baseUrl = ch.endpoints?.openai;
        if (!baseUrl) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'channel has no openai endpoint' })); return; }
        const ups = cfg0.upstreams || (cfg0.upstreams = []);
        const existUp = ups.find((u) => u.baseUrl === baseUrl);
        // 20270101：id 也要查重——dsh-go 通道 id 与已有 upstream 同名但端点不同时，
        // 直接 push 会造出两个同 id 条目，upstreamOf 的 find 取第一个 → 转发到错误端点
        const idTaken = (id) => ups.some((u) => u.id === id && u !== existUp);
        const upId = existUp ? existUp.id : (idTaken(ch.id) ? baseUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '').replace(/[^\w.-]/g, '_') + '@' + Date.now() : ch.id);
        if (!existUp) ups.push({ id: upId, baseUrl, auth: { type: 'bearer', token: body.upToken || '' } });
        const added = [], updated = [];
        for (const m of body.models || []) {
          const e = findEntry(upId, m.model);
          if (e) {
            if (Number.isFinite(Number(m.weight))) e.weight = Math.max(0, Number(m.weight)); // 已存在：只更新权重，不碰启用状态
            updated.push(keyOf(e));
          } else {
            cfg0.pool.entries.push({ upstream: upId, model: m.model, enabled: m.enabled !== false, weight: Number(m.weight) || 80 });
            added.push(upId + '/' + m.model);
          }
        }
        await writeConfigAtomic(cfg0);
        log('admin_import_dshgo', { channel: ch.id, added, updated });
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ added, updated }));
        return;
      }
      res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'unknown action' }));
      return;
    }

    // POST /sync-models —— 拉上游模型清单，新模型默认 enabled=false weight=80
    if (req.method === 'POST' && url.pathname === '/sync-models') {
      const errors = [];
      const added = [];
      for (const up of cfg.upstreams || []) {
        let authHeader = null;
        if (up.auth?.type === 'bearer' && up.auth.tokenFile) {
          try { authHeader = 'Bearer ' + readFileSync(up.auth.tokenFile, 'utf8').trim(); } catch {}
        }
        let ids = [];
        const paths = ['/models', '/models?region=global']; // 国内区 + 国际区都拉，global 模型自带前缀不会撞名
        for (const p of paths) {
          try {
            const mres = await fetch(up.baseUrl.replace(/\/$/, '') + p, { headers: { ...(authHeader ? { authorization: authHeader } : {}) } });
            if (mres.ok) {
              const mj = await mres.json();
              ids.push(...(mj.data || []).map((m) => m.id).filter(Boolean));
            } else if (p === '/models') {
              errors.push({ upstream: up.id, error: 'models http ' + mres.status });
            }
          } catch (e) { if (p === '/models') errors.push({ upstream: up.id, error: String(e) }); }
        }
        ids = [...new Set(ids)];
        for (const id of ids) added.push({ upstream: up.id, model: id });
      }
      // 合并式写回：读一份全新的配置，只把新增条目按 up+model 去重并入，
      // 不整体替换 pool——避免回滚 sync 期间 admin 面板对权重/开关的改动（读改写竞态）。
      const fresh = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
      const pool = fresh.pool ?? (fresh.pool = {});
      const entries = pool.entries ?? (pool.entries = []);
      const have = new Set(entries.map((e) => e.upstream + '/' + e.model));
      const reallyAdded = [];
      for (const a of added) {
        if (have.has(a.upstream + '/' + a.model)) continue;
        entries.push({ upstream: a.upstream, model: a.model, enabled: false, weight: 80 });
        reallyAdded.push(a);
      }
      await writeConfigAtomic(fresh);
      cfgCache = null; loadConfig(true);
      log('sync_models', { added: reallyAdded.length, errors: errors.length, details: reallyAdded.slice(0, 50) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ added: reallyAdded.length, items: reallyAdded, errors }));
      return;
    }

    // POST /v1/chat/completions —— 核心
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body = Buffer.concat(chunks);
      let isStream = false;
      let requestedEffort = null;
      // agent适配：清洗 tool_calls / tool 配对断序、缺失与孤儿结果，防上游 11148 (tool_call_sequence_broken)
      try {
        const parsedBody = JSON.parse(body.toString('utf8'));
        isStream = parsedBody.stream === true;
        requestedEffort = typeof parsedBody.reasoning_effort === 'string' ? parsedBody.reasoning_effort
          : (typeof parsedBody.reasoning?.effort === 'string' ? parsedBody.reasoning.effort : null);
        const sanitized = sanitizeToolMessages(parsedBody.messages);
        if (sanitized.changed) {
          const beforeCount = Array.isArray(parsedBody.messages) ? parsedBody.messages.length : 0;
          parsedBody.messages = sanitized.messages;
          body = Buffer.from(JSON.stringify(parsedBody), 'utf8');
          log('sanitize_tools', { fixes: sanitized.fixes, msgCountBefore: beforeCount, msgCountAfter: sanitized.messages.length });
        }
      } catch { /* body 解析不了按原样转发，上游会正常拒 */ }
      // 请求包装（11128 渠道闸门）：独立于 dsh-go/WB 插件，发前确定性改写，
      // 只对本路由的上游生效；升级后从配置热加载开关，可随时关掉对比
      const wrapCfg = (cfg.upstreams || []).find((u) => u.channelWrap)?.channelWrap || {};
      if (wrapCfg.enabled !== false) {
        const wrapped = wrapChatBody(body, wrapCfg);
        if (wrapped.changed) {
          body = wrapped.body;
          log('channel_wrap', { transforms: wrapped.transforms });
        }
      }
      const state = loadState();
      const now = Date.now();
      const vm = cfg.pool?.virtualModel || 'router/auto';
      let requested = null;
      try { requested = JSON.parse(body.toString('utf8')).model; } catch { /* body 解析不了按假模型走 */ }

      // 请求打具体模型名 = 直连该模型（面板直选）；打假模型名 = 池内按权重/顺序轮换
      let locked = null;
      if (requested && requested !== vm) {
        locked = (cfg.pool?.entries || []).find((e) => e.model === requested && e.enabled !== false) ?? null;
      }

      let available = (cfg.pool?.entries || []).filter((e) => isAvailable(e, state, cfg, now));
      if (locked) {
        if (!isAvailable(locked, state, cfg, now)) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'model ' + requested + ' cooling/tripped; use router/auto to rotate', type: 'model_unavailable' } }));
          return;
        }
        available = [locked]; // 直连锁定，失败仍按池逻辑换下一个
      }
      if (available.length === 0) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'router pool empty: no available model (all cooling/tripped/disabled)', type: 'router_pool_empty' } }));
        log('pool_empty', {});
        return;
      }

      const maxAttempts = available.length;
      let lastErr = null;
      let downstreamStarted = false; // 流已写给下游后不再重试（月晕故障测试审出的 bug）
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const chosen = cfg.pool?.mode === 'ordered' ? pickOrdered(available) : pickWeighted(available, state, cfg, now);
        if (!chosen) break;
        const k = keyOf(chosen);
        state.recent[k] = Date.now();
        // 每轮按实际选中的模型重写 body.model + 思考强度字段。
        // 20270101 修：此前从未改写 model——桥收到的是请求原文 router/auto，桥把它当模型名
        // 先打一次上游（必失败）再落到桥自己的 FREE_MODELS 兜底池，路由的权重/熔断/冷却全被绕过。
        // 现在把 model 改成选中条目的全名（带 global: 前缀，桥的 regionOf 靠前缀分区）。
        let attemptBody = body;
        {
          try {
            const pb = JSON.parse(body.toString('utf8'));
            if (typeof pb === 'object' && pb !== null && !Array.isArray(pb)) {
              pb.model = chosen.model;
              if (requestedEffort) {
                const effort = normalizeEffort(chosen, requestedEffort, state, cfg);
                if (effort) {
                  if (typeof pb.reasoning_effort === 'string') pb.reasoning_effort = effort;
                  if (pb.reasoning && typeof pb.reasoning.effort === 'string') pb.reasoning.effort = effort;
                  if (effort !== requestedEffort) log('effort_adapt', { model: k, from: requestedEffort, to: effort });
                } else {
                  delete pb.reasoning_effort;
                  if (pb.reasoning && typeof pb.reasoning === 'object') delete pb.reasoning.effort;
                  log('effort_strip', { model: k, from: requestedEffort });
                }
              }
              attemptBody = Buffer.from(JSON.stringify(pb), 'utf8');
            }
          } catch { /* 解析失败原样转发 */ }
        }
        log('pick', { model: k, attempt, mode: cfg.pool?.mode, effort: requestedEffort });
        try {
          let rres = await forwardOnce(cfg, chosen, attemptBody, { 'content-type': 'application/json' });
          if (retryableStatus(rres.status)) {
            recordFailure(state, cfg, chosen, Date.now());
            // 20270101：记录上游错误响应体摘要（此前只看状态码，502 的真实原因全丢）
            let errBody = '';
            try { errBody = (await rres.text()).replace(/\s+/g, ' ').slice(0, 300); } catch {}
            lastErr = { status: rres.status, model: k, body: errBody };
            log('switch', { from: k, reason: 'http ' + rres.status, attempt, body: errBody });
            available = available.filter((e) => keyOf(e) !== k); // 池内换下一个
            continue;
          }
          if (!rres.ok) {
            const text = await rres.text();
            // 模型专属能力错误（如「不支持这个思考档」）：换下一个模型，不透传给用户
            const capabilityErr = rres.status === 400 && /reasoning effort|UNSUPPORTED_REASONING|does not support/i.test(text);
            if (capabilityErr && available.length > 1) {
              recordFailure(state, cfg, chosen, Date.now());
              lastErr = { status: 400, model: k, capability: true };
              log('switch', { from: k, reason: 'capability 400', attempt });
              available = available.filter((e) => keyOf(e) !== k); // 池内换下一个
              continue;
            }
            // 11128 渠道闸门拒绝：不换模型、不回传错误，在本地按救援阶梯改 body 重试
            if (wrapCfg.enabled !== false && isChannelReject(rres.status, text) && !downstreamStarted) {
              let rescuedBody = null;
              let rung = 0;
              for (; rung < 2; rung += 1) {
                rescuedBody = rescueChannelReject(attemptBody, rung);
                if (!rescuedBody) continue;
                const rr = await forwardOnce(cfg, chosen, rescuedBody, { 'content-type': 'application/json' });
                if (rr.ok) {
                  rres = rr;
                  log('channel_rescue_ok', { model: k, rung });
                  break;
                }
                const rtext = await rr.text();
                if (!isChannelReject(rr.status, rtext)) {
                  res.writeHead(rr.status, { 'content-type': rr.headers.get('content-type') || 'application/json' });
                  res.end(rtext);
                  log('channel_rescue_other', { model: k, rung, status: rr.status });
                  saveState(state);
                  return;
                }
                log('channel_rescue_fail', { model: k, rung });
              }
              if (!rres.ok) {
                res.writeHead(rres.status, { 'content-type': rres.headers.get('content-type') || 'application/json' });
                res.end(text);
                log('passthrough_error', { model: k, status: rres.status, channel_reject: true });
                saveState(state);
                return;
              }
            } else {
              // 其余非重试错误（4xx 等）：原样回给下游，不算失败、不换模型
              res.writeHead(rres.status, { 'content-type': rres.headers.get('content-type') || 'application/json' });
              res.end(text);
              log('passthrough_error', { model: k, status: rres.status });
              saveState(state);
              return;
            }
          }
          // 成功
          recordSuccess(state, chosen);
          const ct = rres.headers.get('content-type') || '';
          if (isStream || ct.includes('text/event-stream')) {
            // SSE 逐块透传不缓冲，边过边把 model 字段改回假模型名
            res.writeHead(200, {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
            });
            downstreamStarted = true;
            const vmName = vm;
            const reader = rres.body.getReader();
            const dec = new TextDecoder();
            let lineBuf = ''; // 只缓冲"半行"，整行即写即走，不缓冲整段流
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                lineBuf += dec.decode(value, { stream: true });
                let idx;
                while ((idx = lineBuf.indexOf('\n')) >= 0) {
                  let line = lineBuf.slice(0, idx);
                  lineBuf = lineBuf.slice(idx + 1);
                  if (line.endsWith('\r')) line = line.slice(0, -1);
                  if (line.startsWith('data:')) {
                    const payload = line.slice(5).trim();
                    if (payload && payload !== '[DONE]') {
                      try {
                        const j = JSON.parse(payload);
                        // 只改写 chunk 对象的顶层 model，工具参数里同名字符串不动（朝霞审出的 bug B）
                        if (j && typeof j === 'object' && j.object === 'chat.completion.chunk' && 'model' in j) j.model = vmName;
                        line = 'data: ' + JSON.stringify(j);
                      } catch { /* 非 JSON 的 data 行原样过 */ }
                    }
                  }
                  res.write(line + '\n');
                }
              }
              if (lineBuf) res.write(lineBuf);
            } finally { reader.releaseLock?.(); }
            res.end();
          } else {
            const text = await rres.text();
            try {
              const j = JSON.parse(text);
              if (j && typeof j === 'object' && 'model' in j) j.model = vm;
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(j));
            } catch {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(text);
            }
          }
          log('ok', { model: k, stream: isStream });
          saveState(state);
          return;
        } catch (e) {
          if (downstreamStarted) {
            // 流已写给下游：不再重试，直接干净收尾，不再误记失败
            log('stream_broken', { model: k, reason: String(e).slice(0, 120) });
            try { res.end(); } catch {}
            saveState(state);
            return;
          }
          // 超时/连接失败 = 失败
          recordFailure(state, cfg, chosen, Date.now());
          lastErr = { error: String(e), model: k };
          log('switch', { from: k, reason: String(e).slice(0, 120), attempt });
          available = available.filter((e2) => keyOf(e2) !== k);
          continue;
        }
      }
      // 池内全灭：把最后一个错误原样回给下游（dsh-go fallbackIds 兜底）
      saveState(state);
      if (lastErr?.status) {
        res.writeHead(lastErr.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'router: all pool models failed; last error from ' + lastErr.model, type: 'router_pool_exhausted', upstreamStatus: lastErr.status } }));
      } else {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'router: all pool models failed; ' + (lastErr?.error || 'unknown'), type: 'router_pool_exhausted' } }));
      }
      log('pool_exhausted', { lastErr });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found: ' + req.method + ' ' + url.pathname } }));
  } catch (e) {
    log('server_error', { error: String(e) });
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: String(e) } }));
  }
});

const cfg = loadConfig(true);
const port = (cfg.listen || '127.0.0.1:40124').split(':')[1] || 40124;
server.listen(Number(port), '127.0.0.1', () => {
  log('start', { port, virtualModel: cfg.pool?.virtualModel, mode: cfg.pool?.mode, entries: (cfg.pool?.entries || []).length });
  console.log('router-gw listening on 127.0.0.1:' + port + ' virtualModel=' + cfg.pool?.virtualModel);
});
