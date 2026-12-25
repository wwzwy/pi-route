/**
 * Token Stats Extension
 *
 * 把 tools/token-stats.py 的统计能力接进 Pi：
 *
 *   /tokens                    总览 + 按会话
 *   /tokens models             按模型
 *   /tokens providers          按提供方
 *   /tokens days               按日期
 *   /tokens all                全部表格
 *   /tokens today              只看今天（UTC）
 *   /tokens dedup              按消息 id 去重（消除 fork 重复）
 *   /tokens since 2026-12-02   从某天起
 *   /tokens session 01a2398a   只看某个会话
 *   /tokens --dir D:/x/sessions  换目录
 *
 * 参数原样透传给脚本，脚本自己解析，避免在 TS 里重复维护一套 flag 表。
 *
 * 输出走 ctx.ui.notify（不触发模型回合，不消耗 token）。
 * 同时也把最新报告落到 D:/software/pi/agent/token-stats-latest.txt，方便复制。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || "D:/software/pi/agent";
const SCRIPT = fileURLToPath(new URL("./tools/token-stats.py", import.meta.url));
const LATEST = `${AGENT_DIR}/token-stats-latest.txt`;

/** 找一个能用的 python 解释器 */
function pythonCandidates(): string[] {
  const out = ["python", "python3", "py"];
  if (process.platform === "win32") out.unshift("python");
  return out;
}

async function runStats(args: string[]): Promise<string> {
  if (!existsSync(SCRIPT)) {
    throw new Error(`统计脚本不存在: ${SCRIPT}`);
  }
  let lastErr: unknown;
  for (const py of pythonCandidates()) {
    try {
      const { stdout } = await execFileAsync(py, [SCRIPT, ...args], {
        encoding: "utf-8",
        timeout: 120_000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      });
      const text = stdout.trim();
      try {
        writeFileSync(LATEST, text + "\n", "utf-8");
      } catch {
        // 写快照失败不影响主流程
      }
      return text;
    } catch (e) {
      lastErr = e;
      // 命令找不到才换下一个解释器；脚本自身报错（非零退出）就直接抛
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") break;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** 把用户输入拆成脚本参数 */
function buildArgs(raw: string): string[] {
  const argv: string[] = [];
  for (const tok of raw.split(/\s+/).filter(Boolean)) {
    const lower = tok.toLowerCase();
    if (lower === "models" || lower === "model") argv.push("--models");
    else if (lower === "providers" || lower === "provider") argv.push("--providers");
    else if (lower === "days" || lower === "day") argv.push("--days");
    else if (lower === "sessions") argv.push("--sessions");
    else if (lower === "all") argv.push("--all");
    else if (lower === "dedup") argv.push("--dedup");
    else if (lower === "today") argv.push("--today");
    else argv.push(tok);
  }
  return argv;
}

/** 工具箱入口：token 统计。由 smart-router 的 /route-config 面板调用。 */
export async function tokensCommand(args: string, ctx: ExtensionContext): Promise<void> {
    const raw = (args || "").trim();
    const argv = buildArgs(raw);
    if (argv.length === 0) argv.push("--sessions");

    let out: string;
    try {
      out = await runStats(argv);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      ctx.ui.notify(`查询失败: ${msg}`, "error");
      return;
    }
    // 用 notify 而非 sendUserMessage：不触发模型回合、不烧 token
    ctx.ui.notify(out, "info");
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "token_stats",
    label: "Token Stats",
    description:
      "查询 Pi 会话的 token 用量统计。可传 'models'、'providers'、'days'、'all'、'today'、'since 2026-12-02'、'session <id>' 等参数。",
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({ description: "参数，例如 'all' 或 'models dedup' 或 'since 2026-12-02'" }),
      ),
    }),
    async execute(args) {
      const argv = buildArgs((args?.query || "").trim());
      if (argv.length === 0) argv.push("--all", "--dedup");
      let out: string;
      try {
        out = await runStats(argv);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { content: [{ type: "text" as const, text: `查询失败: ${msg}` }], details: {} };
      }
      return { content: [{ type: "text" as const, text: out }], details: {} };
    },
  });
}