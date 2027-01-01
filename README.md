# pi-route — 模型权重路由系列

> **本仓库有两个分支，对应两套独立实现**：
>
> | 分支 | 名称 | 面向 | 说明 |
> |---|---|---|---|
> | `main`（当前） | **pi-route-pool** v1.4.3 | Pi coding agent 扩展 | 双池（免费/积分）加权路由，`/route-config` 单一入口管理 |
> | [`dsh-go-router`](https://github.com/wwzwy/pi-route/tree/dsh-go-router) | **派路由** v2 | dsh-go 独立网关 | 单池 `router/auto` 加权轮换网关（127.0.0.1:40124），含渠道闸门适配、工具消息清洗、思考强度适配、双守看门狗，沿用 pi-route 行为语义但零代码依赖 |
>
> 想看 dsh-go 那套（独立 Node 网关），请切到 `dsh-go-router` 分支；下面内容是 `main` 分支的 Pi 扩展。

# pi-route-pool — Pi 额度池路由系统

**先用大白话说清它是什么**：它不是「自动判断该花免费还是花积分」的调度器，
而是**两个独立的池子，你自己选**。你在 `/model` 里选 `router/free`（免费池）
还是 `router/plan`（积分池）；选了哪个，就只在那个池子里按权重挑模型、失败时
在**同一个池子内**换下一个，不会自己跳到另一个池去。模型只负责「池内选谁」，
「用免费还是用积分」这个决定始终在你手上。

## 功能（唯一入口：`/route-config`）

所有路由管理都收拢到一个面板，敲 `/route-config`（空参数）打开：

```
路由总控面板（Esc 退出）
  📋 查看路线          ← 原 /route
  free (免费池)        ← 改权重/限流/启用/上移/删除该模型/restore
  plan (积分池)
  🔑 密钥与模型ID      ← 选渠道 → 换密钥(测试通过才替换) / 模型ID(查看/新增/改名/删除)
  ➕ 新增渠道          ← 一个大文本框填全部字段 → 统一测试 → 通过才写入
  🧹 禁用最近403模型    ← 原 /route-clear，扫描会话标记 7h 禁用
  🧽 自检清理幽灵模型   ← 清掉池里「目录已不存在」的模型（治 404 model_not_found）
  🔄 清空熔断          ← 原 /route-reset
  ⚡ 一键启用禁用模型   ← 只把 enabled=false 的改回启用；disabledUntil/熔断不碰
  📦 工具箱            ← 同步模型 / 自检清理 / 🗑删除渠道 / 备份 / Token统计
  ✅ 完成退出
```

| 命令 | 作用 |
|---|---|
| `/route-config` | **唯一命令入口**：路由总控面板（上面所有功能） |

### 工具箱子菜单

`/route-config` → **📦 工具箱**：

```
工具箱（← 返回上级）
  🔄 同步网关模型   → 选范围（全部/a2afree/wbfree/wbpaid/dry预览）
  🧽 自检清理幽灵模型 → 清目录里已不存在的池内模型
  🗑 删除渠道       → 选渠道 → 二次确认 → 从 models.json + 两个池移除
  💾 备份池配置     → 备份 agent2api + Pi 配置
  📊 Token 统计     → 选维度（总览/按模型/按提供方/按日期/全部/今天/去重）
  ← 返回
```

### 新增渠道（➕ 新增渠道）

不想手改 JSON 时，用这个口子从零加一个全新渠道。**所有字段在一个多行输入框里填**，每行 `字段=值`：

```
名字=internai_direct
网址=https://example.com/v1
接口=openai-completions
密钥=粘贴完整 key
模型=Sage-A1.5, glm-5.3-flash
```

填完跳出一个选择：**🧪 测试 / ✅ 完成并写入 / ↻ 重新编辑 / ← 取消**。

- **测试**：统一检查所有字段 + 用 key 打 `/models`、每个模型打最小请求（`max_tokens:1`）。
  哪个不对就弹窗说是哪一行、并**清空那一格**让你重填（数据一律不写入）。
- **完成并写入**：会强制先测一遍；只有测试通过才写。通的写进 `models.json` + 路由池，
  失败的跳过并列出原因；key 存进系统环境变量 `PI_KEY_<渠道名>`，**不写进文件**。
- 选加入哪个池（免费/积分/只入目录）。

> 这是 Pi 弹窗能做到的最接近「一个面板」的形式：终端和网页版都支持（用的都是标准弹窗）。
> 新渠道需 `/reload` 后才会出现在 `/model`。
> 删除渠道只删目录和池内条目，环境变量保留，方便日后用同名重建。

> LLM 侧仍可调用 `token_stats` 工具（不占命令入口）。

命令直改模式（web 弹窗不灵时用）：

```
/route-config show        查看路线
/route-config reset       清空熔断
/route-config enable-all  一键启用全部 enabled=false 的模型（不碰 disabledUntil/熔断）
/route-config clear403    扫描 403 并临时禁用
/route-config sweep       自检清理幽灵模型（别名 clean）
/route-config add         新增渠道向导（填网址/key/模型，测试通过才写入）
/route-config del-provider   删除整个渠道向导
/route-config del-model <provider> <id>   删除单个模型
/route-config free 3 weight 50   直改权重
/route-config free 3 enable|up|restore|limit N
```

> 旧的 `/route`、`/route-reset`、`/route-clear`、`/sync-models`、`/sync-backup`、`/tokens`
> 已全部移除，功能收进 `/route-config`。

选模型（**这一步由你决定用哪个池**）：`/model` 里选 **router/free**（免费池）或 **router/plan**（积分池）。
选完之后，路由只在该池内部挑具体模型；失败重试也只在该池内部换模型，
**不会自动把免费池任务切到积分池、也不会把积分池任务降级到免费池**。

### 密钥与模型ID（已并入 /route-config）

`/route-config` → 主菜单选 **🔑 密钥与模型ID** → 按 provider 去重列出渠道 → 选中后是二级菜单：

```
🔑 换密钥
  a2afree  (8个模型 · 池内8行 · ✓已配置)
  ...
  （每层都有「🏠 回主菜单」和「← 返回上级」，返回只退一级）
  → 选中后：
     🔑 换密钥（测试通过才替换）
     🧩 模型ID（查看/新增/改名/换池/删除）
     🔄 换池（整渠道 → 免费/积分池）
     ← 返回
```

- **🔑 换密钥**：输入新 key → 先拿它打一遍该渠道 `/models` 测试 → **通过才替换**，失败会弹窗报错且**旧 key 保持不变**。
- **🧩 模型ID**：查看该渠道全部模型ID；新增（新ID先做最小请求测试，通的才写入，可选入池）；**✏️ 修改**（改名，新ID先测试，通了才改，同时同步路由池引用）；**🔄 换池（单个）**（把一个模型在免费/积分池间搬动）；删除（从目录和两个池移除）。
- **🔄 换池（整渠道）**：一键把该渠道在路由池里的**所有行**搬到免费池或积分池（先显示当前免费/积分各几行）。同一渠道模型性质相同时用这个最省事；要分开池就用模型ID里的单个换池。

**为什么按 provider 去重而不是按模型行**：key 是渠道账号级的，一个 provider 下面挂多个 model id
（如 `a2afree` 8 个模型共用一个 `PI_KEY_A2AFREE`）。在模型行上换 key 会出现同一个 key 重复 8 个入口。

**换完立即生效**：Pi 每次 `getAuth` 都实时读 `process.env`（`pi-ai/dist/auth/context.js` 的
`env(name)` 走 `globalThis.process.env`），不是启动时报存。所以 `process.env[ev]=value` 当场生效，
不需要重启；同时后台异步写用户级环境变量（通过子进程环境变量传值，不进 argv），重启后仍在。

⚠️ 面板输入框是**明文**（Pi 的 `ctx.ui.input()` 无密码模式），key 会显示在屏幕上。

## 核心机制

- **加权随机路由**：只在当前选中的池子里按 `weight` 挑（`weight` 越大越常被选）；
  `enabled=false` / `weight=0` 不参与。**不跨池**
- **池内失败切换**：当前池里某个模型报错 → Pi 退避重试，路由在同一个池里排除刚失败的模型、换下一个；
  整个池都不可用时直接报错，**不会自动去另一个池**
- **熔断**：5 分钟内失败 2 次 → 禁用 10 分钟；成功即清零
- **瞬时跳板**：失败过的模型 60 秒内不再被 retry 选中
- **权重轮询**：8 秒内用过的模型降权 25%，避免热点
- **max_tokens 自动收窄**：请求前把 `max_tokens` 降到当前物理模型上限（治 400）
- **错误可重试化**：403 quota / 400 参数错误改写为可重试措辞，Pi 在同池内自动换模型重跑
  （重试次数由 Pi 的 `settings.retry.maxRetries` 控制，默认 3，本机已设 6）
- **上游繁忙识别（busy/403）**：中文繁忙文案（「系统繁忙」「使用人数较多」「请稍后重试」）、
  `AutoClaw 上游请求失败`、`all_task_slots_busy`、`upstream_code: 810001` 等，
  本身不命中 Pi 的可重试正则（只认英文关键词与 429/5xx），会被判「不可重试」而直接报错。
  插件在 `message_end` 把它改写成 `provider returned an error [upstream-busy] …` →
  Pi 自动退避重试；走 router 时**在同池内**换模型，直连物理模型时原地重试
- **临时禁用（disabledUntil）**：403 的模型只禁用不删除，写入 `router-config.json` 的
  `disabledUntil` 字段（ISO 时间），**7 小时后自动恢复**；到期后 60 秒内定时器自动清理
- **渠道级快速熔断（pool guard）**：网关账号池整体挂掉（如 wb2api 返回
  `no_healthy_account` / `credential rejected` / `all accounts are temporarily unavailable`）→
  一次就把该渠道全部模型（free+plan 两池）标记 `disabledUntil`，**5 分钟**后自动恢复；
  重试流量立刻切到**同池内**其他渠道（不会跨池），避免对死池反复撞墙（重试风暴），
  也避免骚扰上游加重风控
- **单模型 503 冷却**：除渠道级特征以外的 503（如 `qwenwork_rate_limited`、上游瞬时过载）→
  只冷却报错的那个模型 `disabledUntil` **5 分钟**；判断顺序在渠道级之后，
  `no_healthy_account` 不会重复进这条；到期同享 60 秒定时器自动恢复

### 临时禁用 vs 熔断

| | 熔断 | 临时禁用 | 渠道级快速熔断 | 单模型 503 冷却 |
|---|---|---|---|---|
| 触发 | 5 分钟内失败 2 次 | 会话日志里出现 403（面板「🧹 禁用最近403模型」标记） | 渠道整池不可用（no_healthy_account / 凭证被拒） | 普通 503（qwenwork_rate_limited / 上游瞬时过载等） |
| 时长 | 10 分钟 | 7 小时 | 5 分钟 | 5 分钟 |
| 范围 | 单个模型 | 单个模型 | 该渠道全部模型（两池） | 报错的那个模型 |
| 存储 | 内存（重启丢失） | `router-config.json`（持久化） | `router-config.json`（持久化） | `router-config.json`（持久化） |
| 恢复 | 到期自动 / 成功清零 / 面板「🔄 清空熔断」 | 到期自动 / `free N restore` | 到期自动（60 秒定时器清理） | 到期自动（60 秒定时器清理） |
| 误伤风险 | 低 | 中（403 可能是暂时额度耗尽，下月自动重置） | 低（只匹配整池挂掉的报错，普通单次失败走熔断） | 低（单模型冷却，不拉整渠道） |

**判断顺序**：渠道级（CHANNEL_DOWN_RE）→ 单模型 503 冷却 → 普通熔断计数。

**设计理由**：403 「Free quota exhausted」多数是当天/当月额度用完，过段时间会恢复，
直接删除模型太粗暴；临时禁用 7 小时后自动回来，既不误伤也不影响当前使用。

## 面板开发约束（新改动的指导）

这些规则来自实际踩坑，新增/修改面板功能时**必须遵守**：

### 1. 改盘功能必须就地刷新快照

主菜单的 `cfg` 是进面板时的内存快照。任何会写盘的功能（同步/清理/删除/换池/改名/新增渠道）
执行完后，**必须在原地加 `cfg = loadConfig()`**，否则用户回到池子菜单看到的还是旧数据，
要退出重开面板才刷新。

已有刷新点（新增同类功能时照做）：

```ts
await syncModels(a, ctx);          cfg = loadConfig(); // 同步
sweepGhostModels(ctx);              cfg = loadConfig(); // 清理幽灵
deleteProviderWizard(ctx);          cfg = loadConfig(); // 删渠道
addProviderWizard(ctx);             cfg = loadConfig(); // 新渠道
manageModelIds(ctx, target) 返回后; cfg = loadConfig(); // 模型增删改/换池
moveProviderPool(...) 之后;         cfg = loadConfig(); // 整渠道换池
deleteModel(...) 之后;              cfg = loadConfig(); // 删单个模型
scanAndDisable403(ctx) 之后;        cfg = loadConfig(); // 403 标记
```

**反例（不要做）**：主菜单每轮无条件重载。看起来也能解决问题，但掩盖了「哪个功能改了盘」
这个事实，还带来每次循环多余的 IO；改盘功能自己负责刷新，职责才清楚。

### 2. 同步必须覆盖「目录有、池子无」的补池场景

模型数据存在三处：网关 `/models`（真源）、`models.json`（目录）、`router-config.json`（池子）。
同步不能只对比「网关 ↔ 目录」：用户可能手动把模型加进目录（或另一入口同步过目录），
此时池子里仍然没有。同步逻辑必须三处都检查：

- 网关有 + 目录无 → 加目录 + 入池
- 网关有 + 目录有 + 池无 → **只补池**（这正是「同步了没效果」的踩坑场景）
- 网关无 + 目录有 → 删目录 + 清两个池（治幽灵 404）

补入池的新行统一 `enabled: false, weight: 80`（不自动抢路由，用户自己启用/调权）。

### 3. models.json 的 apiKey 是环境变量引用，发请求前必须解析

`models.json` 里密钥存的是 `$PI_KEY_XXX` 引用（不是明文）。任何直接拿 `prov.apiKey`
发请求的代码都会把字符串 `$PI_KEY_XXX` 当密钥发出去 → 网关 401 → 静默失败。
发请求前必须解析：

```ts
let key = prov.apiKey || "";
const m = key.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/);
if (m) key = process.env[m[1]] ?? "";
```

或复用 smart-router 已有的 `providerApiKey(provider)`（环境变量优先，明文兑底）。
新增任何拉网关数据的函数，检查这一点。

### 4. 密钥/模型改动前先探测，失败不写盘

换密钥、新增模型ID、改名模型ID，都必须**先拿新值打一次真实请求**（`/models` 或
`max_tokens:1` 的最小 chat），测试通过才写盘；失败弹窗报原因，旧值保持不变。
禁止“先写入再祈祷”的写法。

### 5. 模型探测、面板弹窗用 Pi 标准件

- 探测：复用 `probeModel` / `probeKey`（smart-router.ts），不要新写探测函数。
- 面板交互只用 `ctx.ui.select / input / notify`（web RPC 模式不支持 `ctx.ui.custom()`），
  深层菜单都带「← 返回」和「🏠 回主菜单」（后者靠 `GoMainMenu` 异常一路弹回）。

### 6. 踩过的坑速查

| 现象 | 根因 | 对策（已内建） |
|---|---|---|
| 同步「无变动」但新模型没入池 | 同步只对比网关↔目录，漏了池子 | 补池逻辑（见约束 2） |
| 同步报 HTTP 401 | apiKey 是 `$PI_KEY_*` 引用未解析 | 解析后再发（见约束 3） |
| 同步后池子菜单看不到新模型 | 改盘后没刷新 `cfg` 快照 | 就地刷新（见约束 1） |
| 直连物理模型 403 中文繁忙不重试 | Pi 只认英文关键词/429+5xx | BUSY_UPSTREAM_RE 改写为可重试 |
| 网关整池挂 → 重试风暴刷屏 503 | 单模型熔断挡不住同渠道其他模型 | 渠道级快速熔断（pool guard） |
| 池里幽灵模型报 404 | 网关下线了但目录/池残留 | 同步清理 + sweep 命令 |

## 安装（新电脑）

### 前置约定

- Pi agent 目录：`D:\software\pi\agent`（环境变量 `PI_CODING_AGENT_DIR` 指向它）
- 数据目录：`D:\manyAppdata`
- Node ≥ 20（Pi 自带要求）、Python 3.10+（备份/统计脚本用）

### 步骤

1. **装好 Pi**（`@earendil-works/pi-coding-agent`），确认 `pi` 命令可用。

2. **放扩展包**：把整个 `pi-route-pool` 目录拷到：

   ```
   D:\software\pi\agent\extensions\pi-route-pool\
   ```

   Pi 会自动发现子目录里的 `package.json` → 按 `pi.extensions` 声明加载。

3. **恢复路由配置**（无 key，可放心拷）：

   ```powershell
   copy config-templates\router-config.json D:\software\pi\agent\router-config.json
   ```

4. **填 key（不落明文）**：`config-templates\models-providers.json` 里的 apiKey 全是
   `$PI_KEY_*` 引用，把这些 provider 段合并进 `D:\software\pi\agent\models.json`。
   然后 `/reload` → `/route-config` → **🔑 密钥与模型ID** → 逐个 provider 录入真实 key。
   录完**立即生效**（当前进程热更新），同时已写入 Windows 用户级环境变量，重启后仍在。
   **key 不写进任何文件**。里面的模型列表是参考，可用面板「📦 工具箱 → 🔄 同步网关模型」拉最新。

   > 模型探测命令（探测哪些还有额度）：
   > ```powershell
   > python -c "import urllib.request,json; req=urllib.request.Request('https://<endpoint>/chat/completions', data=json.dumps({'model':'<id>','messages':[{'role':'user','content':'hi'}],'max_tokens':1}).encode(), headers={'Authorization':'Bearer <KEY>','Content-Type':'application/json'}); print(urllib.request.urlopen(req, timeout=25).status)"
   > ```

5. **reload**：在 Pi 里敲 `/reload`，然后 `/route-config` →「📋 查看路线」确认双池列表。

### 可选外部服务

| 服务 | 端口 | 用途 | 数据目录 |
|---|---|---|---|
| Agent2API | 127.0.0.1:3065 | officeace/qoder 等免费池 | `D:\manyAppdata\agent2api\data` |
| WorkBuddyManager | wb2api 17863 / Pi 17864 | WB 免费/积分 key | — |

> 书生（`internai`）已直连官方 `discovery-api.intern-ai.org.cn`，不再走 New API 中转。

没装这些服务时，把 `models.json` 里对应 provider 删掉、`router-config.json` 里对应条目删掉即可，其余池子照常用。

### 环境变量（路径可覆盖）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PI_CODING_AGENT_DIR` | `D:\software\pi\agent` | Pi agent 目录（models.json / router-config.json / token-stats 输出） |
| `PI_AGENT2API_DIR` | `D:\manyAppdata\agent2api\data` | agent2api 数据目录 |

## 403 处置流程

```
模型 403 → message_end 捕到错误 → Pi 在**同一个池内**自动换模型重跑（不中断工作）
        → 面板选「🧹 禁用最近403模型」→ 扫描最近 3 个会话日志
        → 匹配到 router-config 的条目打上 disabledUntil（+7h）
        → 路由跳过这些模型，7 小时后自动恢复
        → 急着用？free N restore 立即解除（或等自动恢复）
```

只有「确定永久死亡」的模型才手动删（改 models.json + router-config.json）。
403 ≠ 死亡，先禁用观察。

## 换机速查（5 步）

```
1. 拷 pi-route-pool/ → D:\software\pi\agent\extensions\
2. 拷 router-config.json → D:\software\pi\agent\
3. models.json 拷过来（只有 $PI_KEY_* 引用）
4. /reload → /route-config → 🔑 密钥与模型ID → 逐个录入 key（立即生效）
5. /reload → /route-config 面板验证
```

key 在 Windows 用户环境变量（`PI_KEY_*`）里，`models.json` 只有引用；
容器 db 里若有 key 另算。**换机后在新机用 `/route-config` 的「🔑 密钥与模型ID」重新录入**，不要从旧机拷明文。

## 文件结构

```
pi-route-pool/
├── package.json            ← Pi 扩展清单（pi.extensions 声明 4 个入口）
├── smart-router.ts         ← 核心：双池路由 + 熔断 + 跳板 + 错误可重试化 + disabledUntil + 换密钥
├── sync-models.ts          ← 同步/备份逻辑（导出函数，由 smart-router 工具箱调用）
├── token-stats.ts          ← token 逻辑（导出函数 + token_stats 工具）
├── tools/
│   ├── backup-pool.py      ← 备份脚本（tar.gz，保留 2 份）
│   └── token-stats.py      ← 统计脚本
└── config-templates/
    ├── router-config.json  ← 路由池模板（无 key）
    └── models-providers.json ← provider 骨架（$PI_KEY_* 引用，无明文 key）
```
