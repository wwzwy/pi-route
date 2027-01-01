/**
 * Smart Router Extension (双池路由：免费执行池 / 积分规划池)
 *
 * 配置来自 D:\software\pi\agent\router-config.json：
 *   - enabled=false 或 weight=0 的模型不参与路由
 *   - weight 越大越常被选中（加权随机）
 *   - 数组顺序 = 路线优先级（retry 时按序切换）
 *   - rateLimitPerMin > 0 时每分钟限流，超限自动跳过
 *
 * 管理（两种方式）：
 *   1) 交互向导：/route-config          （循环菜单，可返回上级，改完不退出）
 *   2) 命令直改：/route-config free 3 weight 50
 *                /route-config free 3 enable
 *                /route-config free 3 limit 0
 *                /route-config free 3 up
 *                /route-config show
 *      —— web 里弹窗不灵时用命令直改（参数不会弹窗）
 *
 * 熔断（circuit breaker）：
 *   - message_end 监听失败：stopReason=error 记一次失败
 *   - 5 分钟内失败 3 次 → 熔断 10 分钟，路由自动绕开
 *   - 成功一次即清零；熔断到期自动恢复
 *   - /route-reset 强制清空熔断状态
 *
 * 用法: /model 选 Free 或 Plan；/route 看路线。
 */

import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncModels, syncBackup } from "./sync-models.ts";
import { tokensCommand } from "./token-stats.ts";

interface PhysicalModel {
  provider: string;
  id: string;
  tier: "免费" | "积分";
  enabled: boolean;
  weight: number;
  rateLimitPerMin: number;
  fallback?: boolean;
  /** 403 临时禁用到期时间（ISO），到期自动恢复。不设=不限。 */
  disabledUntil?: string;
}

interface RouterConfig {
  pools: { free: PhysicalModel[]; plan: PhysicalModel[] };
}

interface RouterState {
  index: number;
}

type RouterRequest = ModelRouteRequest<RouterState>;

const CONFIG_PATH = join(process.env.PI_CODING_AGENT_DIR || "", "router-config.json");
const MODELS_PATH = join(process.env.PI_CODING_AGENT_DIR || "", "models.json");

/** 「🏠 回主菜单」信号：任何深层面板选出这个，就一路弹回 /route-config 主面板 */
class GoMainMenu extends Error {}

// ===================== 密钥管理（provider 级去重）=====================
// key 是 provider（渠道账号）级的，一个 provider 下挂多个 model id。
// 所以换密钥入口必须按 provider 去重，不能放在模型行。

interface KeyTarget {
  provider: string;
  envName: string;
  modelCount: number;   // 该 provider 在 models.json 里的模型数
  poolRows: number;     // 该 provider 在路由池里占几行（free+plan）
  configured: boolean;  // 当前进程是否已加载该环境变量
  literal: boolean;     // models.json 里是否硬编码了明文 key
}

function envNameFor(provider: string): string {
  return "PI_KEY_" + provider.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
}

/** 列出所有可换密钥的 provider（按 models.json 去重，标注池内占比） */
function listKeyTargets(): KeyTarget[] {
  let models: { providers?: Record<string, { models?: Array<{ id: string }>; apiKey?: string }> };
  try { models = JSON.parse(readFileSync(MODELS_PATH, "utf8")); }
  catch { return []; }
  let cfg: RouterConfig;
  try { cfg = loadConfig(); } catch { cfg = { pools: { free: [], plan: [] } }; }

  const poolRows = new Map<string, number>();
  for (const pool of [cfg.pools.free, cfg.pools.plan]) {
    for (const pm of pool) poolRows.set(pm.provider, (poolRows.get(pm.provider) ?? 0) + 1);
  }

  const out: KeyTarget[] = [];
  for (const [provider, p] of Object.entries(models.providers ?? {})) {
    const envName = envNameFor(provider);
    const raw = p.apiKey ?? "";
    out.push({
      provider,
      envName,
      modelCount: p.models?.length ?? 0,
      poolRows: poolRows.get(provider) ?? 0,
      configured: !!process.env[envName],
      literal: !!raw && !raw.startsWith("$") && !raw.startsWith("!"),
    });
  }
  // 池内在用的排前面，其次按模型数
  out.sort((a, b) => (b.poolRows - a.poolRows) || (b.modelCount - a.modelCount));
  return out;
}

/** 写用户级环境变量（不进 argv：key 通过子进程环境变量传入） */
async function persistUserEnv(envName: string, value: string): Promise<void> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const psCommand =
    "[Environment]::SetEnvironmentVariable($env:PI_TARGET_ENV,$env:PI_TARGET_VAL,'User')";
  await execFileAsync(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psCommand],
    {
      env: { ...process.env, PI_TARGET_ENV: envName, PI_TARGET_VAL: value },
      timeout: 20000,
      windowsHide: true,
    },
  );
}

/** 从 models.json 读某 provider 的 baseUrl（用于探测） */
function providerBaseUrl(provider: string): string {
  try {
    const models = JSON.parse(readFileSync(MODELS_PATH, "utf8"));
    return String(models.providers?.[provider]?.baseUrl ?? "").replace(/\/+$/, "");
  } catch { return ""; }
}

/** 用候选 key 请求 {baseUrl}/models 探测是否可用；不改动任何状态 */
async function probeKey(provider: string, candidateKey: string): Promise<{ ok: boolean; detail: string }> {
  const baseUrl = providerBaseUrl(provider);
  if (!baseUrl) return { ok: false, detail: "models.json 里该渠道没有 baseUrl，无法测试" };
  try {
    const res = await fetch(baseUrl + "/models", {
      headers: { Authorization: `Bearer ${candidateKey}` },
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) return { ok: true, detail: `HTTP ${res.status}` };
    const text = (await res.text()).replace(/\s+/g, " ").slice(0, 200);
    return { ok: false, detail: `HTTP ${res.status}: ${text}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/** 换一个 provider 的 key：先探测 → 立即生效 + 后台持久化 */
async function rotateKey(
  target: KeyTarget,
  rawValue: string,
  ctx: ExtensionContext,
): Promise<void> {
  const value = rawValue.trim();
  if (!value) { ctx.ui.notify("已取消（空值）", "info"); return; }
  if (value.length < 8) { ctx.ui.notify("⚠️ key 长度异常（<8），已中止", "error"); return; }

  // 0) 测试期：用候选 key 探测，失败则不覆盖旧 key
  ctx.ui.notify(`🔍 正在测试 ${target.provider} 的新密钥…`, "info");
  const probe = await probeKey(target.provider, value);
  if (!probe.ok) {
    ctx.ui.notify(`❌ 测试失败，旧密钥保持不变：\n${probe.detail}`, "error");
    return;
  }

  // 1) 测试通过，当前进程立即生效——Pi 每次 getAuth 都实时读 process.env
  process.env[target.envName] = value;

  // 2) 持久化到用户环境变量（重启后仍在）
  let persisted = true;
  let persistError = "";
  try { await persistUserEnv(target.envName, value); }
  catch (e) {
    persisted = false;
    persistError = e instanceof Error ? e.message : String(e);
  }

  const head = value.slice(0, 6);
  const tail = value.slice(-4);
  const lines = [
    `✅ ${target.provider} 密钥已更换（测试通过: ${probe.detail}）`,
    `   环境变量: ${target.envName}`,
    `   新值: ${head}…${tail}（长度 ${value.length}）`,
    `   影响范围: models.json 中 ${target.modelCount} 个模型` +
      (target.poolRows ? `，路由池内 ${target.poolRows} 行` : "（未参与路由）"),
    "",
    persisted ? "✅ 已写入用户环境变量，重启后仍有效" : `⚠️ 已在本进程生效，但持久化失败：${persistError}`,
    "🔒 当前进程无需重启即可使用新 key",
  ];
  ctx.ui.notify(lines.join("\n"), persisted ? "info" : "warning");
}

// ===================== 新增渠道向导 ======================
/** 最小 chat 请求探测：验证 baseUrl + key + 模型 id 是否真的可用 */
async function probeModel(
  baseUrl: string, apiKey: string, modelId: string,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const url = baseUrl.replace(/\/+$/, "") + "/chat/completions";
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
        stream: false,
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) return { ok: true, detail: "HTTP 200" };
    const text = (await res.text()).replace(/\s+/g, " ").slice(0, 200);
    return { ok: false, detail: `HTTP ${res.status}: ${text}` };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

/** 解析新增渠道的大文本框（每行 字段=值） */
const PROVIDER_FIELDS: Array<{ key: string; label: string; sample: string }> = [
  { key: "名字", label: "渠道名", sample: "internai_direct" },
  { key: "网址", label: "API 网址(baseUrl)", sample: "https://example.com/v1" },
  { key: "接口", label: "接口类型", sample: "openai-completions" },
  { key: "密钥", label: "API Key", sample: "粘贴完整 key；本地服务(Ollama)填 ollama" },
  { key: "模型", label: "模型ID(逗号分隔)", sample: "Sage-A1.5, glm-5.3-flash" },
];
function parseProviderForm(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue; // 忽略空行和注释说明行
    const idx = line.indexOf("=");
    if (idx < 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}
function providerFormTemplate(values: Record<string, string> = {}): string {
  const header = PROVIDER_FIELDS
    .map(f => `# ${f.key}：${f.label}${f.key === "接口" ? "（可留空，默认 openai-completions）" : `（示例：${f.sample}）`}`)
    .join("\n");
  return `${header}\n${PROVIDER_FIELDS.map(f => `${f.key}=${values[f.key] ?? ""}`).join("\n")}`;
}

/** 校验并测试表单：返回 { ok, badField, badLine, result } */
async function validateProviderForm(
  values: Record<string, string>,
  models: { providers?: Record<string, any> },
): Promise<{ ok: boolean; badField?: string; message: string; apiKey?: string; baseUrl?: string; provider?: string; ids?: string[]; api?: string; results?: Array<{ id: string; ok: boolean; detail: string }> }> {
  // 1) 渠道名
  const provider = (values["名字"] ?? "").trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(provider))
    return { ok: false, badField: "名字", message: "渠道名只能字母开头，且只含字母/数字/下划线" };
  if (models.providers?.[provider])
    return { ok: false, badField: "名字", message: `渠道名 ${provider} 已存在，换一个` };
  // 2) 网址
  const baseUrl = (values["网址"] ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(baseUrl))
    return { ok: false, badField: "网址", message: "网址必须以 http:// 或 https:// 开头" };
  // 3) 接口（默认 openai-completions）
  const api = (values["接口"] ?? "").trim() || "openai-completions";
  // 4) 密钥（本地服务如 Ollama 不校验长度，填 ollama 即可）
  const apiKey = (values["密钥"] ?? "").trim();
  if (!apiKey)
    return { ok: false, badField: "密钥", message: "密钥不能为空（本地服务如 Ollama 填 ollama 即可）" };
  // 5) 模型ID
  const ids = (values["模型"] ?? "").split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
  if (!ids.length)
    return { ok: false, badField: "模型", message: "至少填一个模型 ID" };

  // 6) 实际探测：key 打 /models 验证渠道（用表单里的 baseUrl，新渠道尚未写入 models.json）
  try {
    const res = await fetch(baseUrl + "/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const t = (await res.text()).replace(/\s+/g, " ").slice(0, 200);
      return { ok: false, badField: "密钥", message: `密钥测试失败（旧配置未改动）：HTTP ${res.status}: ${t}` };
    }
  } catch (e) {
    return { ok: false, badField: "网址", message: `网址/密钥测试失败（旧配置未改动）：${e instanceof Error ? e.message : String(e)}` };
  }
  const results: Array<{ id: string; ok: boolean; detail: string }> = [];
  for (const id of ids) results.push({ id, ...(await probeModel(baseUrl, apiKey, id)) });
  const report = results.map(r => `${r.ok ? "✅" : "❌"} ${r.id} — ${r.detail}`).join("\n");
  const okList = results.filter(r => r.ok);
  if (!okList.length)
    return { ok: false, badField: "模型", message: `模型全部测试失败（旧配置未改动）：\n${report}` };

  return {
    ok: true, message: report, provider, baseUrl, api, apiKey, ids, results,
  };
}

/** 新增渠道完整向导（办法一：一个大文本框 + 统一测试/完成） */
async function addProviderWizard(ctx: ExtensionContext): Promise<void> {
  let models: { providers?: Record<string, any> };
  try { models = JSON.parse(readFileSync(MODELS_PATH, "utf8")); }
  catch (e) { ctx.ui.notify(`❌ 读 models.json 失败: ${String(e)}`, "error"); return; }

  ctx.ui.notify("⚠️ 面板输入框是明文，密钥会显示在屏幕上", "warning");

  // 1) 一个大文本框，循环：测试 / 完成 / 取消
  let values: Record<string, string> = {};
  let validated: Awaited<ReturnType<typeof validateProviderForm>> | null = null;
  for (;;) {
    const text = await ctx.ui.editor(
      "新增渠道（每行 字段=值；填完选测试或完成）",
      providerFormTemplate(values),
    );
    if (text == null) { ctx.ui.notify("已取消", "info"); return; }
    values = parseProviderForm(text);
    validated = null; // 内容可能被改过，测试作废

    const act = await ctx.ui.select("填好了？", ["🧪 测试", "✅ 完成并写入", "↻ 重新编辑", "🏠 回主菜单", "← 取消"]);
    if (!act || act === "← 取消") { ctx.ui.notify("已取消", "info"); return; }
    if (act === "🏠 回主菜单") throw new GoMainMenu();
    if (act === "↻ 重新编辑") continue;

    ctx.ui.notify("🔍 正在测试（key + 所有模型）…", "info");
    validated = await validateProviderForm(values, models);

    if (act === "🧪 测试") {
      if (!validated.ok) {
        // 问题字段清空，提示重填
        ctx.ui.notify(
          `❌ ${validated.message}\n👉 已清空【${validated.badField}】这一格，请重新填写后点测试。`,
          "error",
        );
        if (validated.badField) values[validated.badField] = "";
        continue;
      }
      ctx.ui.notify(`✅ 测试通过：\n${validated.message}\n现在选「完成并写入」即可保存。`, "info");
      continue;
    }

    // ✅ 完成并写入：必须先测过且通过，否则强制先测
    if (!validated.ok) {
      ctx.ui.notify(
        `❌ 未通过测试，不能写入：${validated.message}\n👉 已清空【${validated.badField}】这一格。`,
        "error",
      );
      if (validated.badField) values[validated.badField] = "";
      continue;
    }
    break;
  }

  // validated 已通过，取出结果
  const { provider, baseUrl, api, apiKey, results } = validated!;
  const okList = (results ?? []).filter(r => r.ok);
  const failList = (results ?? []).filter(r => !r.ok);
  const report = (results ?? []).map(r => `${r.ok ? "✅" : "❌"} ${r.id} — ${r.detail}`).join("\n");
  const ids = (results ?? []).map(r => r.id);

  // 2) 加入哪个池
  const poolChoice = await ctx.ui.select("把模型加入哪个池？", [
    "免费池（free）", "积分池（plan）", "先不入池（只加目录）", "🏠 回主菜单", "← 取消",
  ]);
  if (poolChoice === "🏠 回主菜单") throw new GoMainMenu();
  if (!poolChoice || poolChoice === "← 取消") { ctx.ui.notify("已取消", "info"); return; }

  // 7) 密钥存环境变量：本进程立即生效 + 用户级持久化（不进文件）
  const envName = envNameFor(provider);
  process.env[envName] = apiKey;
  let persisted = true;
  try { await persistUserEnv(envName, apiKey); } catch { persisted = false; }

  // 8) 写 models.json（apiKey 只写 $ENV 引用）
  const modelDefs = okList.map(r => {
    const l = r.id.toLowerCase();
    const ctxWindow = l.includes("max") || l.includes("pro") ? 1000000 : 200000;
    const maxTokens = l.includes("flash") || l.includes("turbo") ? 200000 : 64000;
    return { id: r.id, name: r.id, contextWindow: ctxWindow, maxTokens };
  });
  models.providers = models.providers ?? {};
  models.providers[provider] = {
    baseUrl, api: api || "openai-completions", apiKey: `$${envName}`, models: modelDefs,
  };
  writeFileSync(MODELS_PATH, JSON.stringify(models, null, 2) + "\n", "utf8");

  // 9) 写路由池（只加测试通过的模型）
  if (poolChoice !== "先不入池（只加目录）") {
    const cfg = loadConfig();
    const key = poolChoice.startsWith("免费池") ? "free" : "plan";
    const tier = key === "free" ? "免费" : "积分";
    for (const r of okList) {
      if (!cfg.pools[key].some(pm => pm.provider === provider && pm.id === r.id)) {
        cfg.pools[key].push({ provider, id: r.id, tier, enabled: true, weight: 80, rateLimitPerMin: 0 });
      }
    }
    writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  }

  ctx.ui.notify([
    `✅ 渠道 ${provider} 已添加（${okList.length}/${ids.length} 个模型可用）`,
    `   网址: ${baseUrl}`,
    `   密钥环境变量: ${envName}（key 未写进文件）`,
    persisted ? "   ✅ 用户级环境变量已写入，重启后仍有效" : "   ⚠️ 环境变量持久化失败，但本进程可用",
    failList.length ? `   ⚠️ 失败的模型未加入: ${failList.map(r => r.id).join(", ")}` : "",
    "",
    "⚠️ 新渠道需 /reload 后才会出现在 /model 列表",
    "",
    "---- 测试详情 ----",
    report,
  ].filter(Boolean).join("\n"), "info");
}

/** 删除渠道向导：从 models.json + 两个池里移除整个渠道（不动环境变量，方便日后重建） */
async function deleteProviderWizard(ctx: ExtensionContext): Promise<void> {
  let models: { providers?: Record<string, any> };
  try { models = JSON.parse(readFileSync(MODELS_PATH, "utf8")); }
  catch (e) { ctx.ui.notify(`❌ 读 models.json 失败: ${String(e)}`, "error"); return; }

  const names = Object.keys(models.providers ?? {});
  if (!names.length) { ctx.ui.notify("models.json 里没有渠道", "warning"); return; }
  const cfg = loadConfig();
  const labelOf = (name: string) => {
    const n = models.providers![name].models?.length ?? 0;
    const rows = [...cfg.pools.free, ...cfg.pools.plan].filter(pm => pm.provider === name).length;
    return `${name}  (${n}个模型 · 池内${rows}行)`;
  };
  const pick = await ctx.ui.select("选要删除的渠道（⚠️ 同时移除目录和池内所有模型）", [
    ...names.map(labelOf), "🏠 回主菜单", "← 取消",
  ]);
  if (pick === "🏠 回主菜单") throw new GoMainMenu();
  if (!pick || pick === "← 取消") { ctx.ui.notify("已取消", "info"); return; }
  const name = names.find(n => labelOf(n) === pick);
  if (!name) return;

  const confirm = await ctx.ui.select(`⚠️ 确认删除渠道 ${name}？此操作不可撤销`, [
    "确认删除", "🏠 回主菜单", "← 取消",
  ]);
  if (confirm === "🏠 回主菜单") throw new GoMainMenu();
  if (!confirm || confirm !== "确认删除") { ctx.ui.notify("已取消", "info"); return; }

  delete models.providers![name];
  writeFileSync(MODELS_PATH, JSON.stringify(models, null, 2) + "\n", "utf8");
  let removed = 0;
  for (const key of ["free", "plan"] as const) {
    const before = cfg.pools[key].length;
    cfg.pools[key] = cfg.pools[key].filter(pm => pm.provider !== name);
    removed += before - cfg.pools[key].length;
  }
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  ctx.ui.notify([
    `✅ 渠道 ${name} 已删除`, `   移除池内 ${removed} 行`, `   环境变量 ${envNameFor(name)} 未删（如需彻底清理请手动删除系统环境变量）`,
    "   ⚠️ 需 /reload 后生效",
  ].join("\n"), "info");
}

/** 从两个池 + 目录里删除单个模型 */
function deleteModel(provider: string, id: string, ctx: ExtensionContext): void {
  let models: { providers?: Record<string, any> };
  try { models = JSON.parse(readFileSync(MODELS_PATH, "utf8")); }
  catch (e) { ctx.ui.notify(`❌ 读 models.json 失败: ${String(e)}`, "error"); return; }
  const p = models.providers?.[provider];
  if (p?.models) p.models = p.models.filter((m: any) => m.id !== id);
  writeFileSync(MODELS_PATH, JSON.stringify(models, null, 2) + "\n", "utf8");

  const cfg = loadConfig();
  let n = 0;
  for (const key of ["free", "plan"] as const) {
    const before = cfg.pools[key].length;
    cfg.pools[key] = cfg.pools[key].filter(pm => !(pm.provider === provider && pm.id === id));
    n += before - cfg.pools[key].length;
  }
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  ctx.ui.notify(`✅ 已删除模型 ${provider}/${id}（池内 ${n} 行）\n⚠️ 需 /reload 后从 /model 消失`, "info");
}

/** 自检清理：删掉路由池里「models.json 目录已不存在」的幽灵模型（404 根源） */
function sweepGhostModels(ctx: ExtensionContext): void {
  let models: { providers?: Record<string, any> };
  try { models = JSON.parse(readFileSync(MODELS_PATH, "utf8")); }
  catch (e) { ctx.ui.notify(`❌ 读 models.json 失败: ${String(e)}`, "error"); return; }

  // 每个 provider 现存模型ID集合
  const catalog = new Map<string, Set<string>>();
  for (const [name, p] of Object.entries(models.providers ?? {})) {
    catalog.set(name, new Set((p?.models ?? []).map((m: any) => m.id)));
  }

  const cfg = loadConfig();
  const ghosts: Array<{ pool: string; provider: string; id: string }> = [];
  for (const key of ["free", "plan"] as const) {
    cfg.pools[key] = cfg.pools[key].filter(pm => {
      const ids = catalog.get(pm.provider);
      // provider 不在目录 或 模型ID不在该 provider 目录 → 幽灵
      if (!ids || !ids.has(pm.id)) {
        ghosts.push({ pool: key, provider: pm.provider, id: pm.id });
        return false;
      }
      return true;
    });
  }
  if (!ghosts.length) { ctx.ui.notify("✅ 自检通过：路由池里没有失效模型", "info"); return; }

  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  ctx.ui.notify([
    `✅ 已清理 ${ghosts.length} 个幽灵模型（目录已不存在，会报 404）`,
    ...ghosts.map(g => `   [${g.pool}] ${g.provider}/${g.id}`),
    "",
    "说明：路由池里的模型必须在 models.json 目录里存在，",
    "否则选中就报 404。删模型时请走「模型ID → 删除」或同步网关。",
  ].join("\n"), "info");
}

/** 整渠道换池：把 provider 在两个池里的所有行搬到目标池 */
function moveProviderPool(provider: string, target: "free" | "plan", ctx: ExtensionContext): void {
  const cfg = loadConfig();
  const tier = target === "free" ? "免费" : "积分";
  const from = target === "free" ? "plan" : "free";

  const rows = cfg.pools[from].filter(pm => pm.provider === provider);
  const already = cfg.pools[target].filter(pm => pm.provider === provider);
  if (!rows.length && !already.length) {
    ctx.ui.notify(`⚠️ ${provider} 目前不在任何池里（只有目录模型），无需换池`, "info");
    return;
  }

  // 搬运行：从原池移除，加到目标池（去重：目标池已有同 id 就跳过）
  let moved = 0, dup = 0;
  cfg.pools[from] = cfg.pools[from].filter(pm => pm.provider !== provider);
  for (const pm of rows) {
    if (cfg.pools[target].some(x => x.id === pm.id)) { dup++; continue; }
    pm.tier = tier;
    cfg.pools[target].push(pm);
    moved++;
  }
  for (const pm of already) pm.tier = tier; // 目标池已有的也统一 tier
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");

  ctx.ui.notify([
    `✅ ${provider} 已换到${tier}池`,
    `   搬运 ${moved} 行（${from} → ${target}）`,
    dup ? `   跳过 ${dup} 行重复（目标池已有）` : "",
    `   目标池现有该渠道 ${cfg.pools[target].filter(pm => pm.provider === provider).length} 行`,
  ].filter(Boolean).join("\n"), "info");
}

/** 单个模型换池：把 provider/id 从所在池搬到目标池 */
function moveModelPool(provider: string, id: string, target: "free" | "plan", ctx: ExtensionContext): void {
  const cfg = loadConfig();
  const tier = target === "free" ? "免费" : "积分";
  const from = target === "free" ? "plan" : "free";
  const idx = cfg.pools[from].findIndex(pm => pm.provider === provider && pm.id === id);
  if (idx < 0) {
    if (cfg.pools[target].some(pm => pm.provider === provider && pm.id === id)) {
      ctx.ui.notify(`${provider}/${id} 已经在${tier}池了`, "info");
    } else {
      ctx.ui.notify(`⚠️ ${provider}/${id} 不在任何池里`, "warning");
    }
    return;
  }
  const [pm] = cfg.pools[from].splice(idx, 1);
  pm.tier = tier;
  cfg.pools[target].push(pm);
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  ctx.ui.notify(`✅ ${provider}/${id} 已从${from === "free" ? "免费" : "积分"}池搬到${tier}池`, "info");
}

/** 修改模型ID：把 oldId 改名成 newId，同步更新 models.json 和两个路由池 */
function renameModel(provider: string, oldId: string, newId: string, ctx: ExtensionContext): void {
  let models: { providers?: Record<string, any> };
  try { models = JSON.parse(readFileSync(MODELS_PATH, "utf8")); }
  catch (e) { ctx.ui.notify(`❌ 读 models.json 失败: ${String(e)}`, "error"); return; }
  const p = models.providers?.[provider];
  const m = p?.models?.find((x: any) => x.id === oldId);
  if (!m) { ctx.ui.notify(`❌ ${provider}/${oldId} 不在目录`, "error"); return; }
  m.id = newId;
  if (!m.name || m.name === oldId) m.name = newId;
  writeFileSync(MODELS_PATH, JSON.stringify(models, null, 2) + "\n", "utf8");

  const cfg = loadConfig();
  let n = 0;
  for (const key of ["free", "plan"] as const) {
    for (const pm of cfg.pools[key]) {
      if (pm.provider === provider && pm.id === oldId) { pm.id = newId; n++; }
    }
  }
  if (n) writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  ctx.ui.notify(`✅ 已把 ${provider}/${oldId} 改名为 ${newId}（池内 ${n} 行同步更新）\n⚠️ 需 /reload 后从 /model 生效`, "info");
}

/** 取某 provider 当前生效的 key（环境变量优先，其次明文） */
function providerApiKey(provider: string): string {
  const envName = envNameFor(provider);
  if (process.env[envName]) return process.env[envName]!;
  try {
    const models = JSON.parse(readFileSync(MODELS_PATH, "utf8"));
    const raw = String(models.providers?.[provider]?.apiKey ?? "");
    return raw.startsWith("$") ? "" : raw;
  } catch { return ""; }
}

/** 渠道 → 模型ID 管理：查看 / 新增（带测试）/ 删除 */
async function manageModelIds(ctx: ExtensionContext, target: KeyTarget): Promise<void> {
  for (;;) {
    // 每次循环重新读 models.json，保证新增/删除/改名后看到最新状态
    let models: { providers?: Record<string, any> };
    try { models = JSON.parse(readFileSync(MODELS_PATH, "utf8")); }
    catch (e) { ctx.ui.notify(`❌ 读 models.json 失败: ${String(e)}`, "error"); return; }
    const p = models.providers?.[target.provider];
    if (!p) { ctx.ui.notify(`❌ 渠道 ${target.provider} 已不在 models.json`, "error"); return; }
    const ids: string[] = (p.models ?? []).map((m: any) => m.id);
    const act = await ctx.ui.select(
      `【${target.provider}】模型ID（当前 ${ids.length} 个）`,
      ["📋 查看模型ID", "➕ 新增模型ID", "✏️ 修改模型ID", "🔄 换池（单个）", "🗑 删除模型ID", "🏠 回主菜单", "← 返回"],
    );
    if (act === "🏠 回主菜单") throw new GoMainMenu();
    if (!act || act === "← 返回") return;

    if (act === "📋 查看模型ID") {
      // 同时显示目录与池子状态，一眼看出「在目录但未入池」的模型
      const rcfg = loadConfig();
      const inFree = (id: string) => rcfg.pools.free.some(pm => pm.provider === target.provider && pm.id === id);
      const inPlan = (id: string) => rcfg.pools.plan.some(pm => pm.provider === target.provider && pm.id === id);
      const rows = ids.map((id, i) => {
        const where = inFree(id) ? "免费池" : inPlan(id) ? "积分池" : "❌ 未入池";
        return `${i + 1}. ${id}  （${where}）`;
      });
      const missing = ids.filter(id => !inFree(id) && !inPlan(id));
      const tip = missing.length ? `\n\n⚠️ 有 ${missing.length} 个模型只进了目录没入池：${missing.join("、")}\n用「🔄 换池（单个）」或「🔄 换池（整渠道）」加入，或在管理面板点同步` : "";
      ctx.ui.notify((rows.length ? rows.join("\n") : "（暂无模型）") + tip, "info");
      continue;
    }

    if (act === "🔄 换池（单个）") {
      if (!ids.length) { ctx.ui.notify("没有可换池的模型", "info"); continue; }
      const pick = await ctx.ui.select("选要换池的模型ID", [...ids, "🏠 回主菜单", "← 返回"]);
      if (pick === "🏠 回主菜单") throw new GoMainMenu();
      if (!pick || pick === "← 返回") continue;
      const cfgNow = loadConfig();
      const inFree = cfgNow.pools.free.some(pm => pm.provider === target.provider && pm.id === pick);
      const inPlan = cfgNow.pools.plan.some(pm => pm.provider === target.provider && pm.id === pick);
      const dest = await ctx.ui.select(
        `${target.provider}/${pick} 换池（当前：${inFree ? "免费池" : inPlan ? "积分池" : "未入池"}）`, [
          "→ 移到免费池", "→ 移到积分池", "🏠 回主菜单", "← 取消",
        ],
      );
      if (dest === "🏠 回主菜单") throw new GoMainMenu();
      if (!dest || dest === "← 取消") continue;
      moveModelPool(target.provider, pick, dest.includes("免费") ? "free" : "plan", ctx);
      continue;
    }

    if (act === "✏️ 修改模型ID") {
      if (!ids.length) { ctx.ui.notify("没有可修改的模型", "info"); continue; }
      const pick = await ctx.ui.select("选要改名的模型ID", [...ids, "🏠 回主菜单", "← 返回"]);
      if (pick === "🏠 回主菜单") throw new GoMainMenu();
      if (!pick || pick === "← 返回") continue;
      const raw = await ctx.ui.input(`把 ${pick} 改成新模型ID`, pick);
      if (raw == null) { ctx.ui.notify("已取消", "info"); continue; }
      const newId = raw.trim();
      if (!newId) { ctx.ui.notify("新ID不能为空", "error"); continue; }
      if (newId === pick) { ctx.ui.notify("新旧ID相同，无需修改", "info"); continue; }
      if (ids.includes(newId)) { ctx.ui.notify(`❌ 新ID ${newId} 已存在`, "error"); continue; }
      // 有 baseUrl/key 就先测新ID，失败不改
      const rkey = providerApiKey(target.provider);
      const rbase = providerBaseUrl(target.provider);
      if (rbase && rkey) {
        ctx.ui.notify(`🔍 正在测试新ID ${newId}…`, "info");
        const r = await probeModel(rbase, rkey, newId);
        if (!r.ok) { ctx.ui.notify(`❌ 新ID 测试失败，未修改：\n${r.detail}`, "error"); continue; }
      }
      renameModel(target.provider, pick, newId, ctx);
      continue;
    }

    if (act === "🗑 删除模型ID") {
      if (!ids.length) { ctx.ui.notify("没有可删除的模型", "info"); continue; }
      const pick = await ctx.ui.select("选要删除的模型ID", [...ids, "🏠 回主菜单", "← 返回"]);
      if (pick === "🏠 回主菜单") throw new GoMainMenu();
      if (!pick || pick === "← 返回") continue;
      deleteModel(target.provider, pick, ctx);
      continue;
    }

    if (act === "➕ 新增模型ID") {
      const v = await ctx.ui.input("新增模型ID（多个用逗号分隔）", "如 Sage-A1.5, glm-5.3-flash");
      if (v == null) { ctx.ui.notify("已取消", "info"); continue; }
      const newIds = v.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean).filter(id => !ids.includes(id));
      if (!newIds.length) { ctx.ui.notify("没有新增（空或已存在）", "warning"); continue; }

      const key = providerApiKey(target.provider);
      const baseUrl = providerBaseUrl(target.provider);
      ctx.ui.notify(`🔍 正在测试 ${newIds.length} 个模型…`, "info");
      const okIds: string[] = [];
      const lines: string[] = [];
      for (const id of newIds) {
        let r: { ok: boolean; detail: string };
        if (!baseUrl || !key) r = { ok: false, detail: "缺 baseUrl 或 key，无法测试" };
        else r = await probeModel(baseUrl, key, id);
        lines.push(`${r.ok ? "✅" : "❌"} ${id} — ${r.detail}`);
        if (r.ok) okIds.push(id);
      }
      if (!okIds.length) {
        ctx.ui.notify(`❌ 测试全部失败，未写入：\n${lines.join("\n")}`, "error");
        continue;
      }

      // 写入 models.json 目录（只写测试通过的）
      p.models = p.models ?? [];
      for (const id of okIds) {
        const l = id.toLowerCase();
        const ctxWindow = l.includes("max") || l.includes("pro") ? 1000000 : 200000;
        const maxTokens = l.includes("flash") || l.includes("turbo") ? 200000 : 64000;
        p.models.push({ id, name: id, contextWindow: ctxWindow, maxTokens });
      }
      writeFileSync(MODELS_PATH, JSON.stringify(models, null, 2) + "\n", "utf8");

      // 询问是否入路由池（默认禁用，避免自动抢路由）
      const poolChoice = await ctx.ui.select("把新增模型加入哪个池？", [
        "免费池（free）", "积分池（plan）", "先不入池（只加目录）", "🏠 回主菜单", "← 跳过",
      ]);
      if (poolChoice === "🏠 回主菜单") throw new GoMainMenu();
      if (poolChoice && poolChoice !== "先不入池（只加目录）" && poolChoice !== "← 跳过") {
        const cfg = loadConfig();
        const pk = poolChoice.startsWith("免费池") ? "free" : "plan";
        const tier = pk === "free" ? "免费" : "积分";
        for (const id of okIds) {
          if (!cfg.pools[pk].some(pm => pm.provider === target.provider && pm.id === id)) {
            cfg.pools[pk].push({ provider: target.provider, id, tier, enabled: false, weight: 80, rateLimitPerMin: 0 });
          }
        }
        writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
      }
      ctx.ui.notify([
        `✅ 已新增 ${okIds.length}/${newIds.length} 个模型（测试通过）`,
        ...lines,
        okIds.length < newIds.length ? "⚠️ 失败的模型未写入" : "",
        "⚠️ 需 /reload 后从 /model 列表可见",
        poolChoice && poolChoice !== "先不入池（只加目录）" && poolChoice !== "← 跳过"
          ? "⚠️ 新模型入池后默认禁用：/route-config → 选池 → 切换启用/改权重"
          : "ℹ️ 未入池：以后可在「模型ID」面板里用「🔄 换池」加入，或点同步自动补入",
      ].filter(Boolean).join("\n"), "info");
      // 重新读，避免后续查看用的是旧对象
      try { models = JSON.parse(readFileSync(MODELS_PATH, "utf8")); }
      catch { return; }
    }
  }
}
// =====================================================================

// ===================== 403 临时禁用（原 /route-clear）=====================
/** 扫描最近 3 个会话的 403 错误，标记 disabledUntil（7h 自动恢复），不删除模型。 */
async function scanAndDisable403(ctx: ExtensionContext): Promise<void> {
  ctx.ui.notify("🔍 正在扫描最近会话中的 403 错误...", "info");
  try {
    const fs = await import("node:fs");
    const { join: pjoin } = await import("node:path");
    const agentDir = process.env.PI_CODING_AGENT_DIR || "";

    const sessionsDir = pjoin(agentDir, "sessions");
    let allFiles: string[] = [];
    try {
      for (const e of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        try {
          for (const f of fs.readdirSync(pjoin(sessionsDir, e.name))) {
            if (f.endsWith(".jsonl")) allFiles.push(pjoin(sessionsDir, e.name, f));
          }
        } catch {}
      }
    } catch (err) {
      ctx.ui.notify(`⚠️ 无法读取 sessions 目录: ${String(err)}`, "warning");
      return;
    }

    const stats = allFiles.map(f => ({ path: f, mtime: fs.statSync(f).mtimeMs }));
    stats.sort((a, b) => b.mtime - a.mtime);
    const recent = stats.slice(0, 3).map(s => s.path);
    if (!recent.length) { ctx.ui.notify("⚠️ 没有找到会话文件", "warning"); return; }

    const found: Array<{ provider: string; model: string }> = [];
    for (const file of recent) {
      for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          const msg = obj.message;
          if (msg?.stopReason === "error" && /403/.test(msg.errorMessage || "")) {
            const p = msg.provider, m = msg.model;
            if (p && m && p !== "router") found.push({ provider: p, model: m });
          }
        } catch {}
      }
    }
    if (!found.length) { ctx.ui.notify("✅ 最近会话中没有发现 403 错误", "info"); return; }

    const cfg = loadConfig();
    const disabledUntil = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString();
    const listed: string[] = [];
    for (const pool of [cfg.pools.free, cfg.pools.plan]) {
      for (const pm of pool) {
        if (found.some(f => f.provider === pm.provider && f.model === pm.id)) {
          pm.disabledUntil = disabledUntil;
          listed.push(`${pm.provider}/${pm.id}`);
        }
      }
    }
    writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");

    ctx.ui.notify(listed.length
      ? [`✅ 已标记 ${listed.length} 个模型临时禁用`,
         "（7 小时后自动恢复；选池 → 模型 → restore 可立即解除）",
         ...listed.map(m => "  ⏸️ " + m)].join("\n")
      : "⚠️ 发现的 403 模型不在当前路由配置中，未标记", listed.length ? "info" : "warning");
  } catch (e) {
    ctx.ui.notify(`❌ 操作失败: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

/** 完整路由视图（原 /route 的输出） */
function routeView(): string {
  const cfg = loadConfig();
  const broken = breakerSnapshot();
  const brokenLines = broken.length
    ? ["【熔断中】", ...broken.map(b => `  ⚡ ${b.key}（剩 ${Math.ceil(b.leftMs / 60000)} 分钟，近5分钟失败${b.fails}次）`)] : [];
  return [
    "【免费池】", ...formatPool(cfg.pools.free), "",
    "【积分池】", ...formatPool(cfg.pools.plan), "",
    ...brokenLines,
    "规则: weight=0/禁用/熔断/disabledUntil 不参与 · 加权选择 · 限流超限跳过 · retry 走下一个",
    "熔断: 5分钟内2次失败→禁10分钟，成功即清零 · 临时禁用: 403标记7h自动恢复",
  ].join("\n");
}

/** 清空熔断（原 /route-reset） */
function resetBreakers(ctx: ExtensionContext): void {
  const n = circuit.size;
  circuit.clear();
  ctx.ui.notify(n ? `已清空 ${n} 条熔断记录，全部模型立即恢复参与路由` : "当前没有熔断记录", "info");
}

/** 一键启用全部禁用模型：只动 enabled=false；disabledUntil 和熔断不碰（各自有自己的恢复节奏） */
async function enableAllDisabled(ctx: ExtensionContext): Promise<void> {
  const cfg = loadConfig();
  const off: PhysicalModel[] = [];
  const frozen: PhysicalModel[] = [];
  const zeroW: PhysicalModel[] = [];
  for (const pm of [...cfg.pools.free, ...cfg.pools.plan]) {
    if (!pm.enabled) off.push(pm);
    if (pm.disabledUntil && new Date(pm.disabledUntil).getTime() > Date.now()) frozen.push(pm);
    if (pm.weight <= 0) zeroW.push(pm);
  }
  if (!off.length) {
    const extra = [
      frozen.length ? `另有 ${frozen.length} 个临时禁用（disabledUntil，到期自动恢复，本功能不碰）` : "",
      zeroW.length ? `${zeroW.length} 个 weight=0 不参与路由（不算禁用，本功能不碰）` : "",
    ].filter(Boolean).join("；");
    ctx.ui.notify(extra ? `没有 enabled=false 的模型。${extra}。` : "✅ 当前没有禁用中的模型，所有模型都在参与路由", "info");
    return;
  }
  const lines = [
    `❌ 将启用（enabled=false）${off.length} 个：\n` + off.map(m => "    " + label(m)).join("\n"),
    frozen.length ? `⏸️ 临时禁用 ${frozen.length} 个不碰（到期自动恢复）：\n` + frozen.map(m => "    " + label(m)).join("\n") : "",
    circuit.size ? `⚡ 熔断 ${circuit.size} 条不碰（成功即清零 / 🔄 清空熔断手动清）` : "",
    zeroW.length ? `ℹ️ weight=0 的 ${zeroW.length} 个不动（不算禁用）：\n` + zeroW.map(m => "    ⚙️ " + label(m)).join("\n") : "",
  ].filter(Boolean).join("\n");
  const ok = await ctx.ui.select(`${lines}\n确认执行？`, ["✅ 全部启用", "← 取消"]);
  if (ok !== "✅ 全部启用") return;
  const n = enableAllCore(off, cfg);
  ctx.ui.notify(`✅ 已启用 ${n} 个模型（disabledUntil 和熔断未动）`, "info");
}

/** 真正写盘的部分（不弹窗），命令模式 /route-config enable-all 也走这里 */
function enableAllCore(off: PhysicalModel[], cfg: RouterConfig): number {
  // 写盘前备份
  try {
    const bdir = join(process.env.PI_CODING_AGENT_DIR || "", "backup");
    mkdirSync(bdir, { recursive: true });
    copyFileSync(CONFIG_PATH, join(bdir, `router-before-enableall-${new Date().toISOString().replace(/[:T]/g, "-").slice(0, 17)}.json`));
  } catch { /* 备份失败不阻断 */ }
  for (const pm of off) pm.enabled = true;
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return off.length;
}
// =====================================================================

function loadConfig(): RouterConfig {
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as RouterConfig;
    if (!cfg.pools?.free?.length || !cfg.pools?.plan?.length) throw new Error("缺少 pools");
    return cfg;
  } catch {
    return {
      pools: {
        free: [
          { provider: "wbfree", id: "hy4flash-free", tier: "免费", enabled: true, weight: 100, rateLimitPerMin: 0 },
          { provider: "a2afree", id: "deepseek-v4-flash-0731", tier: "免费", enabled: true, weight: 0, rateLimitPerMin: 20 },
          { provider: "a2afree", id: "glm-5.3-flash", tier: "免费", enabled: true, weight: 0, rateLimitPerMin: 20 },
          { provider: "newfree", id: "Sage-A1.5", tier: "免费", enabled: true, weight: 50, rateLimitPerMin: 0 },
          { provider: "wbpaid", id: "deepseek-v4-pro", tier: "积分", enabled: true, weight: 10, rateLimitPerMin: 0, fallback: true },
        ],
        plan: [
          { provider: "wbpaid", id: "deepseek-v4-pro", tier: "积分", enabled: true, weight: 100, rateLimitPerMin: 0 },
          { provider: "wbpaid", id: "glm-5.4", tier: "积分", enabled: true, weight: 80, rateLimitPerMin: 0 },
          { provider: "wbpaid", id: "kimi-k3-1", tier: "积分", enabled: true, weight: 60, rateLimitPerMin: 0 },
        ],
      },
    };
  }
}

const rateBuckets = new Map<string, number[]>();

// ===================== 瞬时跳板（instant fallback）=====================
// 本次 request 失败 → retry 时排除最近 60 秒内失败过的模型
const recentFailures = new Map<string, number>(); // key = provider/id, value = 失败时间戳
const FAIL_BLACKLIST_MS = 60_000; // 60 秒内失败过的排除

function recentFailed(provider: string, id: string): boolean {
  const ts = recentFailures.get(`${provider}/${id}`);
  return ts !== undefined && Date.now() - ts < FAIL_BLACKLIST_MS;
}

function markRecentFailure(provider: string, id: string): void {
  recentFailures.set(`${provider}/${id}`, Date.now());
}

function clearRecentFailure(provider: string, id: string): void {
  recentFailures.delete(`${provider}/${id}`);
}
// ===================================================================

// ===================== 权重轮询（weight jitter）=====================
// 最近 8 秒内用过的模型仅轻降权 25%，越界后权重满血恢复——让连续追问更容易吃到缓存，
// 同时避免瞬间连续请求全部打给同一个模型
const lastUsed = new Map<string, number>(); // key = provider/id, value = 最后使用时间戳
const RECENT_USE_MS = 8_000; // 8 秒内轻降权，超出窗口权重恢复
const RECENT_USE_PENALTY = 0.75; // 降权到 75%（只打 25% 折扣）

function recentlyUsed(provider: string, id: string): boolean {
  const ts = lastUsed.get(`${provider}/${id}`);
  return ts !== undefined && Date.now() - ts < RECENT_USE_MS;
}

function markLastUsed(provider: string, id: string): void {
  lastUsed.set(`${provider}/${id}`, Date.now());
}
// ===================================================================

// ===================== 自动重路由（任何错误都换模型）=====================
// 治根思路：Pi 内置重试用 isRetryableAssistantError(errorMessage) 正则判定，
// insufficient_quota / quota exceeded 等被明确列为「不可重试」→ 直接躺平。
// 但 message_end 允许替换最终消息 → 把 errorMessage 改写成「可重试」措辞，
// Pi 就会走它自己的重试机器（omit 失败消息 + 退避 + reason="retry"），
// 而路由的 retry 分支会排除刚失败的模型 → 自动换模型。
const lastRoutedMaxTokens = { value: 0 };

/** 非可重试关键词 → 中性替换（避免命中 NON_RETRYABLE 正则） */
const NON_RETRYABLE_SANITIZERS: Array<[RegExp, string]> = [
  [/insufficient_quota/g, "insufficient-quota"],
  [/quota exceeded/gi, "quota spent"],
  [/out of budget/gi, "past budget"],
  [/\bbilling\b/gi, "charge-disabled"],
  [/available balance/gi, "remaining balance"],
  [/GoUsageLimitError/g, "GoUsage-Limit-Error"],
  [/FreeUsageLimitError/g, "FreeUsage-Limit-Error"],
  [/Monthly usage limit reached/gi, "monthly usage limit hit"],
  [/subscription_sharing_usage_limit_exceeded/g, "subscription-sharing-usage-limit"],
  [/subscription_sharing_workplace_individual_usage_limit_exceeded/g, "subscription-sharing-workplace-limit"],
];

/** 把错误消息改写成可重试版本。仅虚拟路由模型选中时启用。 */
function rewriteErrorRetryable(err: string | undefined, tag = "router-reroute"): string {
  let text = err ?? "unknown error";
  for (const [re, rep] of NON_RETRYABLE_SANITIZERS) text = text.replace(re, rep);
  return `provider returned an error [${tag}] ${text}`;
}

// ============== 上游繁忙（busy/403）识别 ==============
// 背景：Pi 的 isRetryableAssistantError 只认英文关键词（overloaded / server_busy /
// rate limit…）和 429/5xx，不认中文。而国内中转常见的「403 + 系统繁忙」形如：
//   403: {"code":"810001","message":"AutoClaw 上游请求失败（HTTP 403）：当前使用人数较多，
//        系统繁忙，请稍后重试…","upstream_code":810001}
// 这种明明是瞬时过载，却因为不命中正则而被判定「不可重试」→ 直接报错躺平。
// 对策：识别到这类繁忙信号，就把错误改写成可重试措辞，交给 Pi 的重试机器：
//   · 走 router 虚拟模型时 → 重试会换一个模型（路由排除刚失败的）
//   · 直连物理模型时     → Pi 原地退避重试（比立刻报错体验好）
const BUSY_UPSTREAM_RE = new RegExp(
  [
    "AutoClaw\\s*上游请求失败",
    "上游请求失败",
    "系统繁忙",
    "使用人数较多",
    "请稍后重试",
    "请重试",
    "任务槽",
    "all_task_slots_busy",
    "could not process the request",
    "temporarily busy",
    "服务繁忙",
    "模型繁忙",
    String.raw`"upstream_code"\s*:\s*810001`,
  ].join("|"),
  "i",
);

// ===================== 渠道级快速熔断（pool guard）=====================
// 背景：网关侧账号池整体挂掉（如 wb2api 的账号被上游踢凭证）会返回
// 503 no_healthy_account / credential rejected。若只按「单模型 2 次熔断」处理，
// Pi 的自动重试会换到同渠道的另一个模型继续撞墙 → 9 分钟刷 120 条 503 的
// 重试风暴，还可能加重上游风控。
// 规则：命中渠道级错误特征 → 一次就把该 provider 全部模型（free+plan 两池）
// 标记 disabledUntil（5 分钟），流量立刻切其他渠道；到期由既有的
// TTL 自动清理（60 秒一扫）恢复，无需人工干预。
const CHANNEL_DOWN_RE = /no_healthy_account|no healthy account|credential rejected|accounts are (temporarily )?unavailable|account credential/i;
const CHANNEL_DOWN_MS = 5 * 60_000; // 渠道级熔断时长：5 分钟

function channelDown(provider: string, ctx: ExtensionContext): void {
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as RouterConfig;
    const until = new Date(Date.now() + CHANNEL_DOWN_MS).toISOString();
    let touched = 0;
    for (const pool of ["free", "plan"] as const) {
      for (const pm of cfg.pools[pool]) {
        if (pm.provider !== provider) continue;
        // 已在未来的禁用期内 → 不续期（避免重复通知轰炸）
        if (pm.disabledUntil && new Date(pm.disabledUntil).getTime() > Date.now()) continue;
        pm.disabledUntil = until;
        touched++;
      }
    }
    if (touched > 0) {
      writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf-8");
      ctx.ui.notify(`🛑 渠道 ${provider} 整池不可用（无健康账号/凭证被拒），` +
        `全部模型暂停 ${CHANNEL_DOWN_MS / 60000} 分钟并自动切换到其他渠道；到期自动恢复`, "warning");
    }
  } catch {}
}

// ===================== 单模型 503 冷却 =====================
// 背景：除 no_healthy_account（渠道级）外的 503，如 qwenwork_rate_limited、上游瞬时
// 过载等，服务端已明确不可用，重试大概率还是 503。与其让重试流量在同渠道其他模型
// 间原地撞墙，不如直接冷却该模型 5 分钟，重试时自动换到别的模型。
const HTTP_503_RE = /\b503\b/;
const COOLDOWN_503_MS = 5 * 60_000; // 503 冷却时长：5 分钟

function modelCoolDown503(provider: string, model: string, ctx: ExtensionContext): void {
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as RouterConfig;
    const until = new Date(Date.now() + COOLDOWN_503_MS).toISOString();
    for (const pool of ["free", "plan"] as const) {
      for (const pm of cfg.pools[pool]) {
        if (pm.provider !== provider || pm.id !== model) continue;
        // 已在未来的禁用期内 → 不续期
        if (pm.disabledUntil && new Date(pm.disabledUntil).getTime() > Date.now()) return;
        pm.disabledUntil = until;
        writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf-8");
        ctx.ui.notify(`⏸️ ${provider}/${model} 返回 503，冷却 ${COOLDOWN_503_MS / 60000} 分钟；到期自动恢复`, "warning");
        return;
      }
    }
  } catch {}
}
// =======================================================================
// =======================================================================

// ===================== 熔断器（circuit breaker）=====================
// 规则：5 分钟内失败 2 次 → 禁用 10 分钟；期间路由自动绕开；成功即清零。
const FAIL_WINDOW_MS = 5 * 60_000;   // 失败计数窗口
const FAIL_THRESHOLD = 2;             // 窗口内失败阈值
const BREAK_MS = 10 * 60_000;         // 熔断时长

interface CircuitEntry { fails: number[]; brokenAt: number }
const circuit = new Map<string, CircuitEntry>();

const circuitKey = (provider: string, id: string) => `${provider}/${id}`;

/** 熔断剩余毫秒；0 = 未熔断。到期自动清理。 */
const TTL_DISABLED_MS = 7 * 60 * 60 * 1000; // 临时禁用默认 7 小时
const TTL_AUTO_CLEAN_MS = 60 * 1000; // 定时清理过期 disabledUntil（每分钟扫一次）
let ttlCleanTimer: ReturnType<typeof setInterval> | null = null;

/** 清除过期的 disabledUntil，写回配置文件。 */
function cleanupDisabledUntil() {
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as RouterConfig;
    let changed = false;
    for (const pool of ["free", "plan"] as const) {
      for (const pm of cfg.pools[pool]) {
        if (pm.disabledUntil && new Date(pm.disabledUntil).getTime() < Date.now()) {
          delete pm.disabledUntil;
          changed = true;
        }
      }
    }
    if (changed) writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf-8");
  } catch {}
}

/** 每 60 秒扫一次已过期的 disabledUntil。 */
if (typeof globalThis !== "undefined") {
  ttlCleanTimer = setInterval(cleanupDisabledUntil, TTL_AUTO_CLEAN_MS);
  if (ttlCleanTimer.unref) ttlCleanTimer.unref(); // 不阻止进程退出
} else {
  setInterval(cleanupDisabledUntil, TTL_AUTO_CLEAN_MS);
}
function breakerRemainingMs(provider: string, id: string): number {
  const e = circuit.get(circuitKey(provider, id));
  if (!e?.brokenAt) return 0;
  const left = BREAK_MS - (Date.now() - e.brokenAt);
  if (left <= 0) { circuit.delete(circuitKey(provider, id)); return 0; }
  return left;
}

/** 记一次失败；返回 true 表示这次失败触发了新熔断。 */
function recordFailure(provider: string, id: string): boolean {
  const key = circuitKey(provider, id);
  const now = Date.now();
  const e = circuit.get(key) ?? { fails: [], brokenAt: 0 };
  e.fails = e.fails.filter(t => now - t < FAIL_WINDOW_MS);
  e.fails.push(now);
  const shouldBreak = e.fails.length >= FAIL_THRESHOLD && (e.brokenAt === 0 || now - e.brokenAt >= BREAK_MS);
  if (shouldBreak) e.brokenAt = now;
  circuit.set(key, e);
  return shouldBreak;
}

/** 成功一次即清零（整个模型完全重来）。 */
function recordSuccess(provider: string, id: string): void {
  circuit.delete(circuitKey(provider, id));
}

/** 当前熔断快照，用于 /route 展示 */
function breakerSnapshot(): Array<{ key: string; leftMs: number; fails: number }> {
  const out: Array<{ key: string; leftMs: number; fails: number }> = [];
  for (const [key, e] of circuit) {
    const left = e.brokenAt ? BREAK_MS - (Date.now() - e.brokenAt) : 0;
    if (e.brokenAt && left > 0) out.push({ key, leftMs: left, fails: e.fails.length });
  }
  return out;
}
// ====================================================================
/** 纯检查：是否已达每分钟限流（不记账！避免筛选候选时把没选中的模型也扣额度） */
function isRateLimited(pm: PhysicalModel): boolean {
  if (!pm.rateLimitPerMin || pm.rateLimitPerMin <= 0) return false;
  const key = `${pm.provider}/${pm.id}`;
  const now = Date.now();
  const recent = (rateBuckets.get(key) ?? []).filter(t => t > now - 60_000);
  rateBuckets.set(key, recent);
  return recent.length >= pm.rateLimitPerMin;
}

/** 只在模型真正被选中时记一次调用，供 isRateLimited 判定 */
function recordRateUse(pm: PhysicalModel): void {
  if (!pm.rateLimitPerMin || pm.rateLimitPerMin <= 0) return;
  const key = `${pm.provider}/${pm.id}`;
  const recent = rateBuckets.get(key) ?? [];
  recent.push(Date.now());
  rateBuckets.set(key, recent);
}

/** 检查 disabledUntil：到期自动恢复，未到期则不可选。 */
function isDisabledUntilExpired(pm: PhysicalModel): boolean {
  if (!pm.disabledUntil) return true; // 无禁用时间 = 可用
  const until = new Date(pm.disabledUntil).getTime();
  if (until < Date.now()) {
    delete pm.disabledUntil; // 已过期，清除
    return true;
  }
  return false;
}

const label = (pm: PhysicalModel) => `${pm.provider}/${pm.id}`;
/** 是否可参与路由：目录模型 + enabled + weight>0 + 熔断到期 + disabledUntil 到期 */
function isSelectable(pm: PhysicalModel, ctx: ExtensionContext): boolean {
  return pm.enabled && pm.weight > 0 && !!ctx.modelRegistry.find(pm.provider, pm.id)
    && breakerRemainingMs(pm.provider, pm.id) === 0
    && isDisabledUntilExpired(pm);
}

/** 加权随机（禁用/权重0/临时禁用/disabledUntil 排除；最近用过的降权；全熔断时兜底不排除，避免整池不可用） */
function weightedPick(pool: PhysicalModel[], ctx: ExtensionContext): PhysicalModel | null {
  const inCatalog = pool.filter(pm =>
    pm.enabled && pm.weight > 0 && isDisabledUntilExpired(pm)
    && !!ctx.modelRegistry.find(pm.provider, pm.id));
  if (!inCatalog.length) return null;
  const notBroken = inCatalog.filter(pm => breakerRemainingMs(pm.provider, pm.id) === 0);
  const base = notBroken.length ? notBroken : inCatalog; // 全熔断时仍给一次机会
  const usable = base.filter(pm => !isRateLimited(pm));
  const list = usable.length ? usable : base;
  
  // 权重轮询：最近 8 秒内用过的模型仅轻降权 25%，越界后权重恢复
  const weighted = list.map(pm => ({
    pm,
    weight: recentlyUsed(pm.provider, pm.id) ? pm.weight * RECENT_USE_PENALTY : pm.weight,
  }));
  const total = weighted.reduce((s, x) => s + x.weight, 0);
  let r = Math.random() * total;
  for (const x of weighted) {
    r -= x.weight;
    if (r <= 0) return x.pm;
  }
  return weighted.at(-1)?.pm ?? null;
}

function routeTo(req: RouterRequest, ctx: ExtensionContext, pm: PhysicalModel, index: number): ModelRoute<RouterState> {
  const model = ctx.modelRegistry.find(pm.provider, pm.id);
  if (!model) throw new Error(`模型 ${label(pm)} 不在目录`);
  // 记录真实输出上限：供 before_provider_request 修正 max_tokens，避免 400
  lastRoutedMaxTokens.value = model.maxTokens ?? 0;
  ctx.ui.setStatus("router", `🔀 ${pm.tier}`);
  return { model, thinkingLevel: req.thinkingLevel, state: { index } };
}

function nextAvailable(pool: PhysicalModel[], from: number, ctx: ExtensionContext): PhysicalModel | null {
  for (let i = from + 1; i < pool.length; i++) {
    const pm = pool[i];
    if (isSelectable(pm, ctx) && !isRateLimited(pm)) return pm;
  }
  return null;
}

function makeRoute(poolName: "free" | "plan") {
  return (req: RouterRequest, ctx: ExtensionContext): ModelRoute<RouterState> => {
    const pool = loadConfig().pools[poolName];
    if (req.reason === "retry") {
      // 瞬时跳板：retry 时排除最近 60 秒内失败过的模型
      const candidates = pool.filter(pm => !recentFailed(pm.provider, pm.id));
      const next = nextAvailable(candidates, req.state?.index ?? -1, ctx);
      if (next) {
        markLastUsed(next.provider, next.id);
        recordRateUse(next);
        return routeTo(req, ctx, next, pool.indexOf(next));
      }
      const again = weightedPick(candidates, ctx);
      if (!again) throw new Error(`${poolName} 池无可用模型`);
      markLastUsed(again.provider, again.id);
      recordRateUse(again);
      return routeTo(req, ctx, again, pool.indexOf(again));
    }
    if (req.reason === "continuation") {
      // 自动重路由走的是 continuation：上次模型刚失败/熔断就换一个，别原地撞墙
      const idx = req.state?.index ?? 0;
      const cur = pool[idx];
      if (cur && isSelectable(cur, ctx) && !recentFailed(cur.provider, cur.id)) {
        recordRateUse(cur);
        return routeTo(req, ctx, cur, idx);
      }
      const cands = pool.filter(pm => !recentFailed(pm.provider, pm.id));
      const alt = weightedPick(cands.length ? cands : pool, ctx);
      if (alt) {
        markLastUsed(alt.provider, alt.id);
        recordRateUse(alt);
        return routeTo(req, ctx, alt, pool.indexOf(alt));
      }
      if (cur && isSelectable(cur, ctx)) {
        recordRateUse(cur);
        return routeTo(req, ctx, cur, idx);
      }
    }
    const pm = weightedPick(pool, ctx);
    if (!pm) throw new Error(`${poolName} 池无可用模型——检查 enabled/weight`);
    markLastUsed(pm.provider, pm.id);
    recordRateUse(pm);
    return routeTo(req, ctx, pm, pool.indexOf(pm));
  };
}

function formatPool(pool: PhysicalModel[]): string[] {
  return pool.map((pm, i) => {
    const left = breakerRemainingMs(pm.provider, pm.id);
    let flag = "";
    if (left > 0) flag = `熔断${Math.ceil(left / 60000)}分`;
    else if (pm.disabledUntil) {
      const until = new Date(pm.disabledUntil).getTime();
      const remaining = Math.ceil((until - Date.now()) / 60000);
      flag = `${remaining > 0 ? `禁用${remaining}分` : "已过期"}`;
    } else if (!pm.enabled) flag = "禁用";
    else if (pm.weight <= 0) flag = "权重0";
    else if (pm.fallback) flag = "兜底";
    else flag = "启用";
    const rl = pm.rateLimitPerMin > 0 ? ` 限${pm.rateLimitPerMin}/min` : "";
    return `${i + 1}. [${flag}] ${label(pm)} (${pm.tier}) w=${pm.weight}${rl}`;
  });
}

export default function (pi: ExtensionAPI) {
  pi.registerVirtualModel<RouterState>({
    provider: "router", id: "free", name: "Free (免费执行池)",
    thinkingLevels: ["high", "max"], contextWindow: 1000000, maxTokens: 64000, route: makeRoute("free"),
  });
  pi.registerVirtualModel<RouterState>({
    provider: "router", id: "plan", name: "Plan (积分规划池)",
    thinkingLevels: ["high", "max"], contextWindow: 1000000, maxTokens: 64000, route: makeRoute("plan"),
  });

  const syncTier = (provider: string, id: string, ctx: ExtensionContext) => {
    if (provider === "router") ctx.ui.setStatus("router", id === "plan" ? "🔀 积分" : "🔀 免费");
  };
  pi.on("model_select", async (event, ctx) => syncTier(event.model.provider, event.model.id, ctx));
  pi.on("session_start", async (_e, ctx) => { if (ctx.model) syncTier(ctx.model.provider, ctx.model.id, ctx); });

  // ---- 熔断器 + 瞬时跳板：监听每次回复结束，失败计数 / 成功清零 ----
  pi.on("message_end", async (event, ctx) => {
    const msg = event.message;
    if (msg?.role !== "assistant") return;
    if (msg.provider === "router") return; // 虚拟模型本身不算，看的是物理 provider/model
    
    const key = `${msg.provider}/${msg.model}`;
    if (msg.stopReason === "error") {
      // 瞬时跳板：标记最近失败（60 秒内 retry 时排除）
      markRecentFailure(msg.provider, msg.model);
      // 渠道级快速熔断：网关整池挂掉（no_healthy_account / 凭证被拒）→
      // 一次就把该渠道全部模型禁 5 分钟，重试流量立刻切别的渠道，
      // 不再原地撞死池子（也避免骚扰上游加重风控）。
      if (msg.errorMessage && CHANNEL_DOWN_RE.test(msg.errorMessage)) {
        channelDown(msg.provider, ctx);
      } else if (msg.errorMessage && HTTP_503_RE.test(msg.errorMessage)) {
        // 503 冷却：单模型 disabledUntil 5 分钟（no_healthy_account 已在上层走渠道级）
        modelCoolDown503(msg.provider, msg.model, ctx);
      } else {
        // 熔断：5 分钟 3 次 → 禁 10 分钟
        const broke = recordFailure(msg.provider, msg.model);
        if (broke) {
          ctx.ui.notify(`⚡ 熔断 ${key}：5分钟内失败${FAIL_THRESHOLD}次，暂停${BREAK_MS / 60000}分钟`, "warning");
        }
      }
      // 治根：把错误改写成可重试措辞，让 Pi 走内置重试（omit + 退避）。
      //   · router 虚拟模型选中 → 下轮 reason="retry" 由路由换模型
      //   · 直连物理模型但命中「上游繁忙」→ 也改写，让 Pi 原地退避重试
      //     （否则 403+中文繁忙文案不命中 Pi 的可重试正则，会直接报错躺平）
      const isRouter = ctx.model?.provider === "router";
      const isBusy = !!msg.errorMessage && BUSY_UPSTREAM_RE.test(msg.errorMessage);
      if ((isRouter || isBusy) && msg.errorMessage) {
        const rewritten = rewriteErrorRetryable(msg.errorMessage, isRouter ? "router-reroute" : "upstream-busy");
        if (rewritten !== msg.errorMessage) {
          ctx.ui.notify(
            isRouter
              ? `🔀 ${key} 失败，交给 Pi 自动重试换模型`
              : `⏳ ${key} 上游繁忙，将自动重试（${isBusy ? "已识别为瞬时过载" : "重试"}）`,
            "warning",
          );
          return { message: { ...msg, errorMessage: rewritten } };
        }
      }
    } else if (msg.stopReason === "stop" || msg.stopReason === "toolUse" || msg.stopReason === "length") {
      // 成功：清除瞬时失败记录 + 熔断清零
      clearRecentFailure(msg.provider, msg.model);
      recordSuccess(msg.provider, msg.model);
    }
  });

  // ---- 治 400：把请求体里的 max_tokens 收窄到当前物理模型的上限 ----
  pi.on("before_provider_request", async (event, _ctx) => {
    const payload = event.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== "object") return;
    const limit = lastRoutedMaxTokens.value;
    if (!limit || limit <= 0) return;
    let changed = false;
    for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
      const v = payload[key];
      if (typeof v === "number" && v > limit) { payload[key] = limit; changed = true; }
    }
    return changed ? payload : undefined;
  });



  pi.registerCommand("route-config", {
    description: "路由总控面板：查看路线/改权重/换密钥/自检清理/清403/清熔断（空参数开面板）",
    handler: async (args, ctx) => {
      // cfg 是「当前面板快照」：会改模型的功能（同步/清理/删除/换池/改名）各自写盘后，
      // 就地 cfg = loadConfig() 刷新快照，后续菜单立刻读到最新数据。
      let cfg = loadConfig();
      const save = () => writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
      const parts = args.trim().split(/\s+/).filter(Boolean);

      // ---- 命令直改模式（web 弹窗不灵时用）----
      if (parts.length > 0) {
        if (parts[0] === "show") {
          ctx.ui.notify(routeView(), "info");
          return;
        }
        if (parts[0] === "reset") { resetBreakers(ctx); return; }
        if (parts[0] === "enable-all") {
          // 命令模式不弹窗：直接启用全部 enabled=false（disabledUntil / 熔断不碰）
          const cfg2 = loadConfig();
          const off2: PhysicalModel[] = [];
          for (const pm of [...cfg2.pools.free, ...cfg2.pools.plan]) {
            if (!pm.enabled) off2.push(pm);
          }
          if (!off2.length) { ctx.ui.notify("没有 enabled=false 的模型（临时禁用和熔断不属于本命令范围）", "info"); return; }
          const n = enableAllCore(off2, cfg2);
          ctx.ui.notify(`✅ enable-all: 已启用 ${n} 个模型（disabledUntil 和熔断未动）`, "info");
          return;
        }
        if (parts[0] === "clear403") { await scanAndDisable403(ctx); return; }
        if (parts[0] === "sweep" || parts[0] === "clean") { sweepGhostModels(ctx); return; }
        // 命令直改模式下「🏠 回主菜单」没有主菜单可回，提示一下即可
        const guard = async (fn: () => Promise<void>) => {
          try { await fn(); } catch (e) { if (e instanceof GoMainMenu) ctx.ui.notify("🏠 当前是命令直改模式，已直接结束；敲 /route-config 打开主菜单", "info"); else throw e; }
        };
        if (parts[0] === "add") { await guard(() => addProviderWizard(ctx)); return; }
        if (parts[0] === "del-provider") { await guard(() => deleteProviderWizard(ctx)); return; }
        if (parts[0] === "del-model" && parts[1] && parts[2]) { deleteModel(parts[1], parts[2], ctx); return; }
        const key = parts[0] as "free" | "plan";
        if (key !== "free" && key !== "plan") { ctx.ui.notify("用法: /route-config show|reset|clear403 | free|plan N action [value]", "error"); return; }
        const n = parseInt(parts[1], 10);
        const pool = cfg.pools[key];
        if (isNaN(n) || n < 1 || n > pool.length) { ctx.ui.notify(`序号 1-${pool.length}`, "error"); return; }
        const pm = pool[n - 1];
        const action = parts[2];
        if (action === "enable") { pm.enabled = !pm.enabled; save(); ctx.ui.notify(`${label(pm)} → ${pm.enabled ? "启用" : "禁用"}`, "info"); }
        else if (action === "weight") { const v = parseInt(parts[3], 10); if (isNaN(v) || v < 0) { ctx.ui.notify("权重必须 ≥0", "error"); return; } pm.weight = v; save(); ctx.ui.notify(`${label(pm)} 权重=${v}`, "info"); }
        else if (action === "limit") { const v = parseInt(parts[3], 10); if (isNaN(v) || v < 0) { ctx.ui.notify("限流必须 ≥0", "error"); return; } pm.rateLimitPerMin = v; save(); ctx.ui.notify(`${label(pm)} 限流=${v}`, "info"); }
        else if (action === "up") { if (n === 1) { ctx.ui.notify("已是第一个", "info"); return; } [pool[n - 2], pool[n - 1]] = [pool[n - 1], pool[n - 2]]; save(); ctx.ui.notify(`${label(pm)} 上移`, "info"); }
        else if (action === "restore") {
          delete pm.disabledUntil;
          save();
          ctx.ui.notify(`✅ ${label(pm)} 已从临时禁用恢复`, "info");
        }
        else ctx.ui.notify("动作: enable | weight N | limit N | up | restore", "error");
        return;
      }

      // ---- 交互向导：循环菜单，改完回菜单，可返回上级；🏠 回主菜单靠 GoMainMenu 一路弹回 ----
      for (;;) {
        const chosen = await ctx.ui.select("路由总控面板（Esc 退出）", [
          "📋 查看路线", "free (免费池)", "plan (积分池)", "🔑 密钥与模型ID",
          "➕ 新增渠道", "🧹 禁用最近403模型", "🧽 自检清理幽灵模型", "🔄 清空熔断", "⚡ 一键启用禁用模型", "📦 工具箱", "✅ 完成退出",
        ]);
        if (!chosen || chosen === "✅ 完成退出") return;
        try {
        if (chosen === "📋 查看路线") {
          ctx.ui.notify(routeView(), "info");
          continue;
        }
        if (chosen === "🔄 清空熔断") {
          resetBreakers(ctx);
          continue;
        }
        if (chosen === "⚡ 一键启用禁用模型") {
          await enableAllDisabled(ctx);
          cfg = loadConfig(); // 批量启用后刷新面板快照
          continue;
        }
        if (chosen === "🧹 禁用最近403模型") {
          await scanAndDisable403(ctx);
          cfg = loadConfig(); // 写入 disabledUntil 后刷新
          continue;
        }
        if (chosen === "🧽 自检清理幽灵模型") {
          sweepGhostModels(ctx);
          cfg = loadConfig(); // 可能删了池内行，刷新
          continue;
        }

        // ---- 工具箱：收拢原 /sync-models /sync-backup /tokens ----
        if (chosen === "📦 工具箱") {
          const toolAction = await ctx.ui.select("工具箱（← 返回上级）", [
            "🔄 同步网关模型", "🧽 自检清理幽灵模型", "🗑 删除渠道", "💾 备份池配置", "📊 Token 统计", "🏠 回主菜单", "← 返回",
          ]);
          if (!toolAction || toolAction === "← 返回") continue;
          if (toolAction === "🏠 回主菜单") throw new GoMainMenu();
          if (toolAction.startsWith("🔄")) {
            const sub = await ctx.ui.select("同步范围", ["全部网关", "仅 a2afree", "仅 newfree", "仅 wbfree", "仅 wbpaid", "dry 预览", "🏠 回主菜单", "← 返回"]);
            if (sub === "🏠 回主菜单") throw new GoMainMenu();
            if (sub === "← 返回") continue;
            let a = "";
            if (sub === "dry 预览") a = "dry";
            else if (sub?.startsWith("仅")) a = sub.slice(2).trim();
            await syncModels(a, ctx);
            cfg = loadConfig(); // 同步写盘（增删模型/补池）后立刻刷新面板快照
          } else if (toolAction.startsWith("🧽")) {
            sweepGhostModels(ctx);
            cfg = loadConfig();
          } else if (toolAction.startsWith("🗑")) {
            await deleteProviderWizard(ctx);
            cfg = loadConfig(); // 渠道增删后刷新
          } else if (toolAction.startsWith("💾")) {
            await syncBackup("", ctx);
          } else if (toolAction.startsWith("📊")) {
            const sub = await ctx.ui.select("Token 统计维度", [
              "总览(按会话)", "按模型", "按提供方", "按日期", "全部表格", "只看今天", "去重统计", "🏠 回主菜单", "← 返回",
            ]);
            if (sub === "🏠 回主菜单") throw new GoMainMenu();
            if (!sub || sub === "← 返回") continue;
            const argMap: Record<string, string> = {
              "总览(按会话)": "sessions", "按模型": "models", "按提供方": "providers",
              "按日期": "days", "全部表格": "all", "只看今天": "today", "去重统计": "dedup",
            };
            await tokensCommand(sub ? (argMap[sub] ?? "") : "", ctx);
          }
          continue;
        }

        // ---- 换密钥：按 provider 去重（key 是渠道级，不是模型级）----
        // 两层循环：渠道选择层 / 渠道操作层，返回只退一级
        if (chosen.startsWith("🔑")) {
          for (;;) { // 渠道选择层
            const targets = listKeyTargets();
            if (!targets.length) { ctx.ui.notify("⚠️ 读不到 models.json 的 providers", "error"); break; }

            const labelOf = (t: KeyTarget) => {
              const poolTag = t.poolRows ? `池内${t.poolRows}行` : "未入池";
              const stateTag = t.literal ? "❗硬编码" : t.configured ? "✓已配置" : "⚠未加载";
              return `${t.provider}  (${t.modelCount}个模型 · ${poolTag} · ${stateTag})`;
            };
            const pick = await ctx.ui.select("选渠道（换密钥 / 模型ID）", [
              ...targets.map(labelOf), "🏠 回主菜单", "← 返回",
            ]);
            if (pick === "🏠 回主菜单") throw new GoMainMenu();
            if (!pick || pick === "← 返回") break; // 返回主菜单

            const idx = targets.findIndex(t => labelOf(t) === pick);
            if (idx < 0) continue;
            const target = targets[idx];

            for (;;) { // 渠道操作层
              const action = await ctx.ui.select(`【${target.provider}】选操作`, [
                "🔑 换密钥（测试通过才替换）", "🧩 模型ID（查看/新增/改名/删除）", "🔄 换池（整渠道）", "🏠 回主菜单", "← 返回",
              ]);
              if (action === "🏠 回主菜单") throw new GoMainMenu();
              if (!action || action === "← 返回") break; // 返回渠道选择层

              if (action.startsWith("🧩")) {
                await manageModelIds(ctx, target);
                cfg = loadConfig(); // 模型新增/改名/删除/换池可能改了池内行，刷新
                continue; // 模型ID 返回后回到操作层
              }

              if (action.startsWith("🔄")) {
                const cfgNow = loadConfig();
                const inFree = cfgNow.pools.free.filter(pm => pm.provider === target.provider).length;
                const inPlan = cfgNow.pools.plan.filter(pm => pm.provider === target.provider).length;
                const dest = await ctx.ui.select(
                  `【${target.provider}】换池（当前：免费${inFree}行 / 积分${inPlan}行）`, [
                    "→ 移到免费池", "→ 移到积分池", "🏠 回主菜单", "← 取消",
                  ],
                );
                if (dest === "🏠 回主菜单") throw new GoMainMenu();
                if (!dest || dest === "← 取消") continue;
                moveProviderPool(target.provider, dest.includes("免费") ? "free" : "plan", ctx);
                cfg = loadConfig(); // 整渠道换池后刷新
                continue;
              }

              ctx.ui.notify("⚠️ 面板输入框是明文，密钥会显示在屏幕上", "warning");
              const entered = await ctx.ui.input(
                `输入 ${target.provider} 的新密钥（明文显示，影响 ${target.modelCount} 个模型）`,
                "粘贴完整 key",
              );
              if (entered == null) { ctx.ui.notify("已取消", "info"); continue; }
              await rotateKey(target, entered, ctx);
              // 换完继续在操作层，可继续操作同一渠道
            }
          }
          continue; // 整个换密钥流程结束，回主菜单
        }

        // ---- 新增渠道：填网址/key/模型，测试通过才写入 ----
        if (chosen.startsWith("➕")) {
          await addProviderWizard(ctx);
          cfg = loadConfig(); // 新渠道写盘后刷新
          continue;
        }

        const key = chosen.startsWith("free") ? "free" : "plan";
        const pool = cfg.pools[key];

        for (;;) {
          const act = await ctx.ui.select(`【${key}】选操作（← 返回上级）`, [
            ...formatPool(pool), "— 查看路线 —", "🏠 回主菜单", "← 返回上级",
          ]);
          if (act === "🏠 回主菜单") throw new GoMainMenu();
          if (!act) return;
          if (act === "← 返回上级") break; // 回池选择
          if (act === "— 查看路线 —") { ctx.ui.notify(formatPool(pool).join("\n"), "info"); continue; }

          const idx = parseInt(act, 10) - 1;
          if (isNaN(idx) || idx < 0 || idx >= pool.length) continue;
          const pm = pool[idx];
          const op = await ctx.ui.select(`${label(pm)} - 操作（← 返回）`, [
            "切换启用/禁用", "改权重", "改限流", "上移一位", "🗑 删除该模型", "🏠 回主菜单", "← 返回",
          ]);
          if (op === "🏠 回主菜单") throw new GoMainMenu();
          if (!op || op === "← 返回") continue;

          if (op === "切换启用/禁用") { pm.enabled = !pm.enabled; save(); ctx.ui.notify(`${label(pm)} → ${pm.enabled ? "启用" : "禁用"}`, "info"); }
          else if (op === "改权重") {
            const v = await ctx.ui.input(`权重 (当前 ${pm.weight}，0=不参与)`, String(pm.weight));
            if (v == null) continue;
            const n = parseInt(v, 10);
            if (isNaN(n) || n < 0) { ctx.ui.notify("必须 ≥0", "error"); continue; }
            pm.weight = n; save(); ctx.ui.notify(`${label(pm)} 权重=${n}`, "info");
          } else if (op === "改限流") {
            const v = await ctx.ui.input(`每分钟上限 (当前 ${pm.rateLimitPerMin}，0=不限)`, String(pm.rateLimitPerMin));
            if (v == null) continue;
            const n = parseInt(v, 10);
            if (isNaN(n) || n < 0) { ctx.ui.notify("必须 ≥0", "error"); continue; }
            pm.rateLimitPerMin = n; save(); ctx.ui.notify(`${label(pm)} 限流=${n}`, "info");
          } else if (op === "上移一位") {
            if (idx === 0) { ctx.ui.notify("已是第一个", "info"); continue; }
            [pool[idx - 1], pool[idx]] = [pool[idx], pool[idx - 1]]; save(); ctx.ui.notify(`${label(pm)} 上移`, "info");
          } else if (op === "🗑 删除该模型") {
            deleteModel(pm.provider, pm.id, ctx);
            cfg = loadConfig(); // 模型已删，立刻刷新快照
            break; // 回池选择重新载入
          }
          // 改完继续内层循环（回操作菜单），不退出
        }
        } catch (e) {
          if (e instanceof GoMainMenu) { ctx.ui.notify("🏠 已回主菜单", "info"); continue; }
          throw e;
        }
      }
    },
  });
}
