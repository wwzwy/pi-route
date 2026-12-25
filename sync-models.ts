/**
 * Sync Models Extension
 *
 * /sync-models —— 一键同步网关最新模型到 Pi：
 *   1. 从 models.json 里找出网关型 provider（a2afree / newfree / wbfree / wbpaid）
 *   2. GET {baseUrl}/models 拉最新模型列表
 *   3. 更新 models.json 的 models（保留 baseUrl/apiKey，只增删模型/补上下文）
 *   4. 同步 router-config.json：新模型默认 enabled=false, weight=80, limit=0
 *      （不自动抢路由；用 /route-config 手动启用）
 *
 * 参数：
 *   /sync-models            同步所有网关
 *   /sync-models a2afree    只同步某个 provider
 *   /sync-models dry        只看差异不写入
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || "";
const MODELS_PATH = join(AGENT_DIR, "models.json");
const ROUTER_PATH = join(AGENT_DIR, "router-config.json");
const GATEWAYS = ["a2afree", "newfree", "wbfree", "wbpaid"];

interface ModelDef {
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow: number;
  maxTokens: number;
  [k: string]: unknown;
}
interface ProviderDef {
  baseUrl: string;
  api: string;
  apiKey: string;
  models: ModelDef[];
  [k: string]: unknown;
}
interface ModelsFile { providers: Record<string, ProviderDef>; [k: string]: unknown }
interface RouterFile { pools: { free: Array<Record<string, unknown>>; plan: Array<Record<string, unknown>> }; [k: string]: unknown }

function readJson<T>(p: string): T { return JSON.parse(readFileSync(p, "utf8")) as T; }
function writeJson(p: string, d: unknown) { writeFileSync(p, JSON.stringify(d, null, 2) + "\n", "utf8"); }

/** 把模型 id 猜测成合理的上下文/输出窗口（同步新模型时用） */
function guessLimits(id: string): { contextWindow: number; maxTokens: number } {
  const l = id.toLowerCase();
  if (l.includes("max") || l.includes("pro")) return { contextWindow: 1000000, maxTokens: 128000 };
  if (l.includes("flash") || l.includes("turbo") || l.includes("mini")) return { contextWindow: 1000000, maxTokens: 200000 };
  return { contextWindow: 200000, maxTokens: 64000 };
}

async function fetchModels(prov: ProviderDef): Promise<string[]> {
  const url = prov.baseUrl.replace(/\/$/, "") + "/models";
  // apiKey 可能是 $PI_KEY_XXX 的环境变量引用——必须解析成真实 key 再发，
  // 否则网关收到 "$PI_KEY_WBPAID" 字符串当作密钥直接 401，同步静默失败。
  let key = prov.apiKey || "";
  const m = key.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
  if (m) key = process.env[m[1]] ?? "";
  const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json() as { data?: Array<{ id: string }> };
  return (data.data ?? []).map(m => m.id).filter(Boolean);
}

/** 工具箱入口：同步模型。由 smart-router 的 /route-config 面板调用。 */
export async function syncModels(args: string, ctx: ExtensionContext): Promise<void> {
  const arg = args.trim().toLowerCase();
    const dry = arg === "dry" || args.trim().split(/\s+/).includes("dry");
    const only = GATEWAYS.find(g => args.trim().toLowerCase().includes(g));
    const targets = only ? [only] : GATEWAYS;

    const modelsFile = readJson<ModelsFile>(MODELS_PATH);
    let routerFile: RouterFile | null = null;
    try { routerFile = readJson<RouterFile>(ROUTER_PATH); } catch { routerFile = null; }

    const lines: string[] = [];
    let changed = false;

    for (const provName of targets) {
      const prov = modelsFile.providers[provName];
      if (!prov) { lines.push(`⏭ ${provName}: 不在 models.json，跳过`); continue; }
      try {
        const remote = await fetchModels(prov);
        const local = prov.models.map(m => m.id);
        const added = remote.filter(id => !local.includes(id));
        const removed = local.filter(id => !remote.includes(id));

        // 目录差异（added/removed）之外，还要看「目录有、池子没有」的缺失项：
        // 网关先开放新模型、用户手动加进目录（或另一入口同步过目录）后，
        // 池子里仍然没有这个模型——同步必须把它补进池，否则面板看不到、调不了权重。
        const poolKey = provName === "wbpaid" ? "plan" : "free";
        const poolMissing: string[] = [];
        if (routerFile) {
          const pool = routerFile.pools[poolKey];
          for (const id of remote) {
            const inAnyPool = (routerFile.pools.free.some((p: any) => p.provider === provName && p.id === id)
              || routerFile.pools.plan.some((p: any) => p.provider === provName && p.id === id));
            if (!inAnyPool && local.includes(id)) poolMissing.push(id);
          }
        }

        if (!added.length && !removed.length && !poolMissing.length) {
          lines.push(`✅ ${provName}: 已是最新 (${remote.length} 个，目录与池子均无缺失)`);
          continue;
        }
        if (added.length || removed.length) lines.push(`🔄 ${provName}: +${added.length} 新增 / -${removed.length} 移除`);
        if (poolMissing.length) lines.push(`📥 ${provName}: 补入池 ${poolMissing.length} 个（目录已有但池子缺失）`);
        for (const id of added) lines.push(`   + ${id}`);
        for (const id of removed) lines.push(`   - ${id}`);
        for (const id of poolMissing) lines.push(`   ⤴ ${id} → ${poolKey === "free" ? "免费池" : "积分池"}`);

        if (!dry) {
          // 更新 models.json：移除下线模型，追加新模型（保留已有定义）
          prov.models = prov.models.filter(m => remote.includes(m.id));
          for (const id of added) {
            const lim = guessLimits(id);
            prov.models.push({ id, name: id, ...lim });
          }
          // 同步路由：所有网关的变动都同步到对应池，删除下线模型（治幽灵模型 404）
          if (routerFile) {
            const pk = poolKey;
            const pool = routerFile.pools[pk];
            for (const id of removed) {
              // 两个池都清，防止模型跨池残留
              for (const key of ["free", "plan"] as const) {
                const arr = routerFile.pools[key];
                const i = arr.findIndex((p: any) => p.provider === provName && p.id === id);
                if (i >= 0) arr.splice(i, 1);
              }
            }
            // 新增（网关有+目录无）与补池（目录有+池无）都入池，统一 enabled=false 默认禁用
            for (const id of [...added, ...poolMissing]) {
              if (!pool.some((p: any) => p.provider === provName && p.id === id)) {
                const tier = pk === "free" ? "免费" : "积分";
                pool.push({ provider: provName, id, tier, enabled: false, weight: 80, rateLimitPerMin: 0 });
              }
            }
          }
          changed = true;
        }
      } catch (e) {
        lines.push(`❌ ${provName}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    if (!dry && changed) {
      writeJson(MODELS_PATH, modelsFile);
      if (routerFile) writeJson(ROUTER_PATH, routerFile);
      lines.push("", "💾 已写入 models.json 和 router-config.json（新模型默认禁用，用 /route-config 启用）");
    } else if (dry) {
      lines.push("", "🔍 dry 模式：仅预览，未写入");
    } else {
      lines.push("", "✨ 无变动");
    }
    ctx.ui.notify(lines.join("\n"), "info");
}

/** 工具箱入口：备份池配置。由 smart-router 的 /route-config 面板调用。 */
export async function syncBackup(_args: string, ctx: ExtensionContext): Promise<void> {
    ctx.ui.notify("📦 开始备份...", "info");
    try {
      const { exec } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const { fileURLToPath } = await import("node:url");
      const execAsync = promisify(exec);
      // 脚本在本扩展包内 tools/ 目录（跨机器可移植）
      const script = fileURLToPath(new URL("./tools/backup-pool.py", import.meta.url));
      const result = await execAsync(`python "${script}"`, {
        timeout: 60000,
      });
      ctx.ui.notify(`✅ 备份完成\n${result.stdout}`, "info");
    } catch (e) {
      ctx.ui.notify(`❌ 备份失败: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
}
/** 独立加载时的空入口：实际逻辑由 smart-router 的工具箱调用。 */
export default function (_pi: ExtensionAPI): void {}
