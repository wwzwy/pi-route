#!/usr/bin/env node
// 确保路由进程在 127.0.0.1:40124 运行；死了就 detached 拉起（同 WB 桥 ensure 模式）。
// 用法：node ensure-router.mjs        # 探活一次，死了拉起
//      node ensure-router.mjs loop   # 看门狗循环，每 30s 探活一次
import { spawn } from 'node:child_process';

const PORT = 40124;
const DIR = '/root/router-gw';

async function healthy() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/status`, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch { return false; }
}

function start() {
  const child = spawn(process.execPath, ['router.mjs'], {
    cwd: DIR,
    env: { ...process.env },
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
}

async function ensureOnce() {
  if (await healthy()) return 0;
  start();
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 400));
    if (await healthy()) return 0;
  }
  return 1;
}

if (process.argv[2] === 'loop') {
  // 看门狗：每 30s 探活，死了拉起
  (async () => {
    while (true) {
      const ok = await ensureOnce();
      if (!ok) console.error(new Date().toISOString(), 'ensure failed');
      await new Promise((r) => setTimeout(r, 30000));
    }
  })();
} else {
  process.exitCode = await ensureOnce();
}
