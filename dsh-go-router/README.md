# 派路由（dsh-go 适配版）— 独立模型轮换网关（v2）

> 仓库：[wwzwy/pi-route](https://github.com/wwzwy/pi-route) · 另一分支 [`main`](https://github.com/wwzwy/pi-route/tree/main) 是 Pi 扩展版 **pi-route-pool**（双池 `/route-config`）。
>
> 本分支按 `wwzwy/pi-route`（pi-route-pool v1.4.3）的行为语义，适配到 **dsh-go** 环境。
> 只借鉴语义，不搬原仓库代码；整套进程独立运行，与 dsh-go / WorkBuddy 桥零代码依赖。
> 对应工作区记录：`progress/room-341cy-独立模型路由网关交接文档-20261227.md`。

## 大白话说明

这些模型供应商（WorkBuddy 桥等）偶尔会限流、报 429/503 或中途卡住，手工换模型很烦；而且 dsh-go 某些 agent 的原生面板里只能看到自带模型，看不到自己配的模型。

「派路由」就是夹在中间的一个**独立小网关**：
- 对外只露一个假模型 `router/auto`（另外把启用的具体模型也列出来，方便你手动直选）；
- 请求打 `router/auto` → 按**权重随机**挑一个真模型转发；出错自动换下一个，坏模型先冷却、多次失败熔断；
- 请求打具体模型名 → 直连锁定那个模型，不参与轮换；
- 响应里的 `model` 字段统一改回 `router/auto`，所以对话界面不暴露背后真实模型（真实模型见 JSONL 日志）。

**权重是用来分摊额度、避免封号的，由你自己调**；不是用来追求缓存命中的。

## 核心机制（沿用 pi-route 语义）

| 机制 | 参数（默认） |
|---|---|
| 加权随机挑选 | `weight` 越大越常被选；`enabled=false` / `weight=0` 不参与 |
| 近期降权 | 8 秒内用过的模型权重 × 0.75 |
| 失败跳过 | 60 秒内不再选 |
| 熔断 | 5 分钟内失败 2 次 → 熔断 10 分钟；成功清零 |
| 直连锁定 | 请求指定具体模型名 → 锁定该模型，不走轮换 |
| 流式转发 | SSE 逐块透传不缓冲；只改 `chat.completion.chunk` 顶层 `model` |
| 能力类 400 | 含 `reasoning effort` / `UNSUPPORTED_REASONING` / `does not support` → 自动换下一个 |
| 流已开始后的失败 | 不再重试，干净收尾并记 `stream_broken` |
| 思考强度适配 | 按 `modelEfforts` 声明的 `supportedEfforts` 自动回落最近档；`/v1/models` 暴露各模型真实档位 |
| 工具消息清洗 | `sanitize-tools.mjs` 修 tool_calls / tool 结果断序，治上游 11148 |
| 渠道闸门适配 | `channel-wrap.mjs` 发前改写指纹 + 身份头，被 11128 拦时按救援阶梯重试 |
| 配置安全 | `tmp+rename` 原子写 + 串行写队列；sync 合并式写回；state 定期清理；上游 fetch 120s 超时 |

## 链路

```
agent（如反重力 agy）→ dsh-go 网关（只是「路」，不挑模型）
                     → 通道 router-local → http://127.0.0.1:40124/v1
                     → 派路由（挑模型 / 轮换 / 重试 / 熔断）
                     → WB 桥 127.0.0.1:8792/v1（自读 /root/.workbuddy-bridge-token）
                     → 真实上游模型
```

## 文件

| 文件 | 说明 |
|---|---|
| `router.mjs` | Node 服务（零第三方依赖，node 18+）。端点：`GET /v1/models`、`POST /v1/chat/completions`、`GET /status`、`POST /sync-models`、`GET/POST /admin`（按钮管理面板）、`GET /admin/dshgo`（读 dsh-go 已配通道清单） |
| `channel-wrap.mjs` | 11128 渠道闸门：发前改写指纹句式 + 中性头 + 身份头，被拦时三级救援重试 |
| `sanitize-tools.mjs` | 清洗 OpenAI 消息中 tool_calls / tool 配对断序（治 11148），合法消息零副作用 |
| `ensure-router.mjs` | 双守看门狗：30s 探活路由 40124 + WB 桥 8792，死了 detached 拉起，45s 冷却防重复 spawn |
| `config-templates/router-config.json` | 配置模板（不含密钥，只含 tokenFile 路径） |

运行时另生成 `router-state.json`（失败计数/熔断/最近使用）与 `router.log.jsonl`（挑选/切换/冷却日志）。

## 安装

1. 把本目录放到 `/root/router-gw/`：
   ```sh
   mkdir -p /root/router-gw && cp dsh-go-router/*.mjs /root/router-gw/
   cp dsh-go-router/config-templates/router-config.json /root/router-gw/router-config.json
   ```
2. 启动 + 保活：
   ```sh
   cd /root/router-gw && setsid nohup node ensure-router.mjs loop > /tmp/router-watchdog.log 2>&1 < /dev/null &
   ```
3. 在 dsh-go 的 `model-channels.json`（`/root/.dsh/dsh-go/agents/`，用户数据目录，升级不覆盖）加通道并绑定 agent：
   ```json
   { "id": "router-local", "name": "本地路由",
     "endpoints": { "openai": "http://127.0.0.1:40124/v1" },
     "models": ["router/auto", "hy4.1-flash", "global:deepseek-v4.1-flash", "global:hy4.1-flash", "global:hy3"],
     "transport": "gateway" }
   ```
   绑定 `"acp:agy": "router-local"`（gateway 传输通道填假密钥即可通过 missing-key 门槛）。
4. 重启对应 agent 使新绑定生效。

## 管理

- **权重/开关/同步/加模型**：`http://127.0.0.1:40124/admin`（一键按钮面板，页面顶部状态条反馈，不用弹窗；启用的模型在列表前排显示，禁用后自动回原位；仅显示排序，不影响轮换）。
- **热加载**：改 `router-config.json` 立即生效，不用重启。
- **同步上游清单**：`POST /sync-models` 拉 WB 桥国内 + 国际区，新条目默认 `enabled=false, weight=80`。
- **读 dsh-go 已配通道**：`GET /admin/dshgo`，只读用户数据文件 `model-channels.json`，不 import dsh-go 代码。
  - 远程通道（书生、天翼173 等）导入进池后路由直连上游，需要面板导入时填一次密钥；WB 桥模型免密钥（自读 tokenFile）。
  - Anthropic 协议通道（智谱 GLM 等）本版不支持，需 v2 转译。
- **看状态**：`GET /status`；逐笔挑选见 `router.log.jsonl`。

## 已知限制

- 仅支持 OpenAI 兼容上游；Anthropic 协议需转译（v2）。
- 密钥（远程通道导入时）以明文存 `router-config.json`（本机 600 权限），不要提交含真实密钥的配置文件。
- 响应 `model` 字段改写为 `router/auto` 是设计如此，界面不会显示真实模型名。

## 版本历史

| 版本 | 日期 | 说明 |
|---|---|---|
| [v2.1.0](https://github.com/wwzwy/pi-route/releases/tag/v2.1.0) | 2027-01-01 | 修复 `body.model` 未改写导致上游 502 与选择绕过（路由权重/熔断/冷却真正生效）；`switch` 日志记录上游错误响应体摘要 |
| [v2.0.0](https://github.com/wwzwy/pi-route/releases/tag/v2.0.0) | 2027-01-01 | 部署版同步：配置原子写/串行写队列、sync 合并式写回、fetch 120s 超时、state 定期清理；新增 `channel-wrap.mjs`（11128 渠道闸门）与 `sanitize-tools.mjs`（11148 工具消息清洗）；双守看门狗（路由 + WB 桥）；思考强度适配 |
| [v1.0.0](https://github.com/wwzwy/pi-route/releases/tag/v1.0.0) | 2026-12-27 | 首个版本：单池 `router/auto` 加权轮换、熔断、60s 跳板、SSE 透传、`/admin` 面板、`/admin/dshgo` 导入、看门狗 |

旧版本可以在 GitHub 的 Tags / Releases 页面找到（切换 branch 或 checkout 对应 tag 即可查看当时代码）：
`git checkout v2.0.0` 或网页打开 `https://github.com/wwzwy/pi-route/tree/v2.0.0/dsh-go-router`。

当前部署版本：**v2.1.0**（`/root/router-gw/` 与 `dsh-go-router` 分支最新提交一致）。
