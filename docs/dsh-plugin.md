# dsh 插件设计（主载体与总装配器）

> 入口：[docs/README.md](README.md) · 通用权限见 [write-policy.md](write-policy.md)

## 角色与边界

- 主载体与总装配器：注入入口指针、连接 MCP、写门禁、本地审计、提供 `setup / init / doctor / help`。
- 不复制 `hunyi/*` 规则正文进插件；规则与状态从 MemPalace 按需读取。
- 不管 dsh 的规划/执行角色权限（交给 profile / preset / 权限层）。
- 不启动第二个 MemPalace stdio 写者，只连接本机已有 HTTP hub。

## 形态与依赖

- host-only bundle，无需构建工具：`package.json` 的 `dsh.bundle.patch` + ESM `index.js` 即可；`apply(ctx, config)` 入口，`inject` 声明依赖，配置用 `@deepseek-ai/schemastery` 校验。
- 目标 dsh 版本先按 `0.4.0-rc.2` 验证；这是预发布版本，插件 API 可能变化，`doctor` 要记录宿主版本并检测漂移。

## 入口指针

`ctx.systemPrompt.section()` 注入不超过 5 行的指针，草稿如下：

~~~markdown
## 浑仪
规则与状态以 MemPalace `hunyi/*` 为唯一事实源；需要时先读 `hunyi/core`，按索引渐进展开。
触发口令：新建项目、更新项目、周回顾、给建议、浑仪帮助。
写入 MemPalace 前先预览并得到用户确认；不要复制规则正文，不要修改思源或配置文件。
~~~

指针常驻但不包含规则正文；`hunyi/core` 等规则内容按触发读取。

## MCP 连接

- 使用 `@deepseek-ai/dsh-mcp-client`，`transport: streamable-http`，`url: http://127.0.0.1:8765/mcp`，`reconnect.enabled: true`。
- v0.1 默认 `toolLoading: on-demand`：避免 47 个 MemPalace 工具的完整 schema 常驻上下文；代价是模型需要显式调用 `mcp__mempalace__load_tools`。`doctor` 实测读取成功率与 token 成本；若稳定性不足可切换 `eager`，作为可配置回退。
- `failOnStartupError` 建议为 false：hub 不在时不拖垮宿主启动；由 `doctor` 报告并可稍后重连。
- hub 离线、MCP 断开时插件不崩溃、不阻塞主流程，并给出可读错误与 `doctor` 建议。

## 写门禁与审计

- 写门禁监听 `tools/pre-execute` waterfall，动态白名单与 fail-closed 规则见 [write-policy.md](write-policy.md#dsh-写门禁要点)。
- 本地审计使用 `tools/result` 做最终观察，写入 `$DSH_HOME/hunyi/logs/YYYY-MM.jsonl`，只记元数据，不记正文。
- 审计日志写失败要显式报错并进入 `doctor` 告警，不静默吞掉。

## 管理命令

- **从零一条命令安装**：`./bin/hunyi install`。先预览并确认；没有 MemPalace 时通过 `uv` 安装（缺 uv 时尝试 Homebrew），没有 hub 时启动本机单写者（macOS 写 LaunchAgent），再用标准命令 `dsh plugin --profile desktop add ./dsh-hunyi` 安装插件，最后只补缺失的 `hunyi/*` 种子并运行 doctor。支持 `--dry-run` 预览与 `--yes` 跳过确认。
- **仅安装插件（标准命令）**：`dsh plugin --profile desktop add ./dsh-hunyi`（桌面端实际启动的 profile）；隔离验证用 `dsh plugin --profile hunyi add ./dsh-hunyi`。插件包自带的 `cordis.patch.yml` 已装配 MCP、提示指针、门禁与审计，**安装不需要额外配置脚本或 `hunyi setup`**。
- `hunyi init`：要求 MemPalace hub 已就绪；读取 `wing_hunyi` 已有逻辑 key，只对缺失的 `hunyi/core`、`hunyi/skills/*`、`hunyi/principles`、`hunyi/tools`、`hunyi/projects`、`hunyi/log`、`hunyi/review` 提出种子草案，预览 → 确认 → 写入 → 读回校验，不覆盖已有数据。
- `hunyi doctor`：默认只读检查 hub、MCP 连接、prompt 指针、门禁白名单版本、适配器清单、日志可写性；输出“正常/异常/盲区”与精确修复建议。`apply` 需确认并保留回滚记录；`probe` 提供可粘贴到新会话的测试用例（读 `hunyi/core`、验证写拦截），不自动开新会话烧 token。
- `hunyi help`：类似 man/help，给出完整使用示例（新建项目、更新项目、周回顾、给建议、工具维护、doctor）。
- 管理工具 `bin/hunyi` 并入插件仓库，作为统一入口；后期再考虑 `/hunyi` 斜杠命令。

## 配置示意

以下为设计示意，字段以实际 dsh 版本为准：

~~~yaml
mcp:
  server: mempalace
  package: "@deepseek-ai/dsh-mcp-client"
  transport: streamable-http
  url: http://127.0.0.1:8765/mcp
  reconnect:
    enabled: true
  toolLoading: on-demand
  failOnStartupError: false

audit:
  path: "$DSH_HOME/hunyi/logs/YYYY-MM.jsonl"

gate:
  targetPrefix: "mcp__mempalace__"
  readOnlyAllowlist: generated-from-hub
~~~

## 待实测项

- dsh `0.4.0-rc.2` 的插件加载、`tools/pre-execute` 审批语义、`tools/result` 观察能力。
- on-demand 模式下模型显式调用 `load_tools` 的稳定性与 token 成本。
- `systemPrompt.section()` 的实际注入位置与 token 开销。
