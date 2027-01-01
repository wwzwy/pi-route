#!/usr/bin/env node
// 看门狗（双守 + 独立冷却版，2026-12-31）：同时守护
//   ① 路由进程 127.0.0.1:40124（/root/router-gw/router.mjs）
//   ② WB 桥     127.0.0.1:8792（dsh-go-workbuddy/bridge/bridge.mjs）
// 为什么看桥：路由是全部下游流量的必经点，桥（8792）却只有 dsh-go 插件知道怎么拉起；
//   插件只在面板流量里才触发桥的惰性自愈——流量全走路由直打 8792 时桥死了没人管。
//   让路由的看门狗顺带守桥：桥死 ≤30s 必被发现并复活。
//
// 冷却规则（吸取 10:23–10:44 双死教训）：
//   两路各自独立，某路刚 spawn 后进入 45s 冷却；冷却期内只探活、不再重复 spawn，
//   避免启动慢（桥加载 core.js 需数秒）被误判失败再叠一个进程互相抢端口。
// 用法：node ensure-router.mjs        # 探活一次，缺谁补谁
//      node ensure-router.mjs loop   # 看门狗循环，每 30s 探活一次
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ROUTER_PORT = 40124;
const BRIDGE_PORT = 8792;
const ROUTER_DIR = '/root/router-gw';
const BRIDGE_DIR = '/root/.dsh/profiles/web/node_modules/dsh-go-workbuddy/bridge';
const TOKEN_FILE = '/root/.workbuddy-bridge-token';
const COOLDOWN_MS = 45000;
const WAIT_MS = 20000;

async function fetchOk(url, timeout = 2000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    return r.ok;
  } catch { return false; }
}

function startRouter() {
  const child = spawn(process.execPath, ['router.mjs'], {
    cwd: ROUTER_DIR,
    env: { ...process.env },
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
}

function startBridge() {
  let token = '';
  try { token = readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { /* 插件 ensureToken 会生成 */ }
  const child = spawn(process.execPath, ['bridge.mjs'], {
    cwd: BRIDGE_DIR,
    env: { ...process.env, WB_BRIDGE_TOKEN: token },
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
}

async function waitHealthy(url, budget = WAIT_MS, gap = 500) {
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, gap));
    if (await fetchOk(url)) return true;
  }
  return false;
}

// 独立守护一路：健康返回 0；冷却中返回 0（等它起）；拉起成功返回 0；真失败返回 1
async function ensureService({ name, url, start, cooldownUntil }) {
  if (await fetchOk(url)) return 0;
  if (Date.now() < cooldownUntil.value) return 0; // 刚拉过，给它时间，不重复 spawn
  console.log(new Date().toISOString(), `${name} down -> respawn`);
  cooldownUntil.value = Date.now() + COOLDOWN_MS;
  start();
  if (await waitHealthy(url)) {
    console.log(new Date().toISOString(), `${name} back`);
    return 0;
  }
  console.error(new Date().toISOString(), `${name} respawn FAILED (cooldown ${COOLDOWN_MS / 1000}s)`);
  return 1;
}

async function ensureOnce(state) {
  const a = await ensureService({
    name: 'router', url: `http://127.0.0.1:${ROUTER_PORT}/status`,
    start: startRouter, cooldownUntil: state.routerCooldownUntil,
  });
  const b = await ensureService({
    name: 'bridge', url: `http://127.0.0.1:${BRIDGE_PORT}/health`,
    start: startBridge, cooldownUntil: state.bridgeCooldownUntil,
  });
  return a || b ? 1 : 0;
}

const state = { routerCooldownUntil: { value: 0 }, bridgeCooldownUntil: { value: 0 } };

if (process.argv[2] === 'loop') {
  (async () => {
    while (true) {
      const exitCode = await ensureOnce(state);
      if (exitCode !== 0) console.error(new Date().toISOString(), 'ensure failed');
      await new Promise((r) => setTimeout(r, 30000));
    }
  })();
} else {
  process.exitCode = await ensureOnce(state);
}
