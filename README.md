# 浑仪（Hunyi）

浑仪是运行在本地多个 agent 之间的**规则与项目治理层**：以 **MemPalace 为唯一事实源（SSOT）**，以 **dsh 插件为主载体与总装配器**，其他 agent 通过薄适配器接入。

> 当前状态：v0.2 安全加固与一致性版本。已实现 `dsh-hunyi` 插件运行时（入口指针、MCP 装配、写门禁、本地审计）、`hunyi install` / `init` / `setup opencode` / `setup siyuan` / `sync siyuan`（含工具文档回写） / `review` / `tools` / `projects` / `principles` / `audit import` / `upgrade`（含 `--json`、`--proposals`、逐项确认 `apply`）/ `dashboard` / `schedule` / `doctor`（含 `--probe`、`--apply`）/ `help`。OpenCode 与思源智能体均具备 `inject + mcp + gate + audit`（审计为本机会话元数据按需导入，非实时钩子）；单写者检查已接入 `doctor`/`init`/`install`；审计写失败会写 `audit-error.json` marker 并进入 `doctor` 告警。v0.2 加固了写入治理边界：只读白名单拒绝重复工具名/注解冲突、关键写工具静态强制写入、Hub 默认只允许 loopback 并校验服务身份、适配器确认后重读工具策略指纹（变化即中止，doctor 报告 `stale`）、审计 tracker 淘汰补写 `incomplete`、审计导入加跨进程锁；详见 [docs/v0.2.md](docs/v0.2.md)。

## 快速开始

### 开发与测试

```bash
npm test                 # 单元测试（Node 内置 test runner，零依赖；含 CLI 端到端测试）
npm run test:e2e         # 只跑命令行端到端测试（mock hub + mock SiYuan，不触碰真实数据）
npm run verify           # 语法检查 + 全量测试（含覆盖率报告）+ 敏感信息扫描
```

### 从零一条命令安装（推荐）

前提只有：已安装 DeepSeek Harness 桌面端（dsh）和 Node.js。即使本机**没有 MemPalace**，也只需在仓库根目录执行：

```bash
./bin/hunyi install
```

它会先展示完整计划，确认后按顺序执行：

1. 检查 dsh CLI；没有 MemPalace 时通过 `uv` 安装 `mempalace>=3.12.0,<3.13`（缺少 `uv` 时尝试用 Homebrew 安装 uv）
2. 没有本机 MemPalace HTTP hub 时，启动单写者 hub（macOS 写入 LaunchAgent，可开机自启）
3. 使用 dsh 标准命令安装插件：`dsh plugin --profile desktop add <本插件包>`
4. 扫描 `wing_hunyi`，只写入缺失的 `hunyi/*` 种子 key，**不覆盖已有数据**
5. 运行 `hunyi doctor --profile desktop` 验证并写入安装回执

常用选项：

```bash
./bin/hunyi install --dry-run     # 只预览计划，不做任何修改
./bin/hunyi install --yes         # 跳过确认（仅在已明确接受计划时）
./bin/hunyi install --profile hunyi  # 安装到隔离 profile（默认 desktop）
```

安装完成后如果 `~/.local/bin` 在 PATH 中，会自动创建 `hunyi` 命令链接，后续可直接运行 `hunyi doctor`。安装或更新后请重启 dsh 桌面端。卸载插件：`dsh plugin --profile desktop remove dsh-hunyi`。

### 只补缺失种子：hunyi init

如果 MemPalace hub 已存在，只想补齐缺失的 `hunyi/*` 数据：

```bash
./bin/hunyi init            # 预览 + 确认 + 写入 + 读回
./bin/hunyi init --dry-run  # 只预览
```

种子写入的 key 固定为：`hunyi/core`、`hunyi/skills/personal-toolbox`、`hunyi/skills/project-agenda`、`hunyi/skills/hunyi-upgrade`、`hunyi/principles`、`hunyi/tools`、`hunyi/projects`、`hunyi/log`、`hunyi/review`。已有 key 一律跳过。

### 仅安装 dsh 插件（标准命令）

如果 MemPalace 已经就绪，也可以只用 dsh 标准命令安装插件：

```bash
dsh plugin --profile desktop add ./dsh-hunyi
node bin/hunyi doctor --profile desktop
```

- 桌面端实际启动的是 `desktop` profile；隔离验证时用 `dsh plugin --profile hunyi add ./dsh-hunyi`。
- 插件包自带的 `cordis.patch.yml` 已包含 MemPalace MCP、入口指针、写门禁与审计配置，安装即生效；安装不依赖 `hunyi setup`。
- 安装或更新后重启一次 dsh 桌面端。

### Hub 连接与安全边界

- **默认只允许本机 loopback**（`127.0.0.1` / `localhost` / `::1`）；`install`、配置校验、CLI 与插件都会拒绝其他主机地址。
- **远程 Hub 必须显式启用**：设置 `hub.allowRemote: true` 或环境变量 `HUNYI_ALLOW_REMOTE_HUB=1`，使用 `https://`，并提供 `hub.token` 或 `HUNYI_HUB_TOKEN`（URL 不要内嵌凭据）。远程 `healthz` 必须返回可验证身份的 JSON。
- **健康检查校验服务身份**：除 `healthz` 外还会通过 MCP `initialize` 校验 `serverInfo.name`（接受 `mempalace` 及 `mempalace-*` 等后缀形式），伪造的 `ok` 响应不会被接受。
- **MCP 协议版本**：保存 `initialize` 协商的 `protocolVersion`，后续请求与 `notifications/initialized` 统一携带 `MCP-Protocol-Version`；会话 404 失效时自动重置并重新协商。
- 只读工具注解只是提示，不是授权事实：白名单会拒绝重复工具名和注解冲突，注解缺失或未声明 `readOnlyHint: true` 的工具归入写入，关键写工具按名称静态强制归类为写入。

### OpenCode 托管块与写门禁

OpenCode 适配维护三部分：

- `~/.config/opencode/AGENTS.md` 中带标记的托管块（5 行入口指针），不覆盖文件其他内容
- `~/.config/opencode/opencode.json` 或 `opencode.jsonc`：缺失/不一致时补齐 `mcp.servers.mempalace`（remote，`http://127.0.0.1:8765/mcp`），并在 `permissions` 末尾追加 `mempalace_* → ask` 与只读工具 `allow`；保留其他配置字段（含其他 MCP 服务与密钥）；JSONC 采用局部改写并保留注释（被改写字段内部的注释会规范化）
- `~/.config/opencode/commands/hunyi.md`：带 `hunyi:managed` 标记的 `/hunyi` 斜杠命令入口（路由到 `hunyi/core` 与共享 skill，不复制规则正文）

```bash
./bin/hunyi setup opencode --dry-run   # 预览托管块、写门禁与斜杠命令
./bin/hunyi setup opencode             # 预览 → 确认 → 备份 → 写入 → 读回
./bin/hunyi setup opencode --remove    # 移除托管块、受管 permissions 与斜杠命令
```

写入前会备份原文件到 `$DSH_HOME/hunyi/state/backups/opencode/`；`--remove` 只移除本适配添加的 MCP（若原本就存在则保留）与受管 permissions。setup 在预览时读取 hub 工具策略，确认后、写入前会再次读取并比对策略指纹；工具清单或只读注解变化时中止并提示重新预览。策略指纹记录在 `$DSH_HOME/hunyi/state/opencode-gate.json` 与回执中，后续工具策略变化时 `hunyi doctor` 报告 `stale`（策略已过期）。OpenCode 能力声明为 `inject` + `mcp` + `gate` + `audit`（写门禁由 OpenCode permissions 提供；审计通过本地会话库元数据按需导入 `hunyi audit import`，非实时钩子）。修改后重启 OpenCode 或新建会话生效。

### 思源智能体适配

需要思源桌面端正在运行；通过思源内核 API 配置，不直接改运行中的 `conf.json`：

```bash
./bin/hunyi setup siyuan --dry-run   # 预览托管块、MCP、approvalPolicy 写门禁
./bin/hunyi setup siyuan             # 预览 → 确认 → 备份 → 写入 → 读回
./bin/hunyi setup siyuan --remove    # 移除托管块、MemPalace MCP 与受管审批覆盖
```

- `data/ai/AGENTS.md` 追加 5 行托管块，保留原有规则
- `ai.mcp.servers` 登记/更新 `mempalace` HTTP MCP
- `ai.agent.approvalPolicy`：按 hub 工具策略（经安全分类的只读名单）设置只读工具 `allow`、写入工具 `confirm`，其他工具审批设置保留；思源 MCP 的 `trustToolAnnotations` 明确设为 `false`，不依赖思源侧注解信任
- 策略一致性：确认后写入前重新读取 hub 工具策略，指纹变化则中止；`$DSH_HOME/hunyi/state/siyuan-adapter.json` 记录 `policyFingerprint`，变化后 `doctor` 报告 `stale`
- 状态持久化：状态文件写入纳入事务；写入失败时写失败回执并保留备份与恢复信息
- 能力声明：`inject` + `mcp` + `gate` + `audit`（审计通过思源本地会话目录元数据按需导入 `hunyi audit import`，非实时钩子）

#### 从思源同步 tools / projects / principles

`hunyi/tools`、`hunyi/projects`、`hunyi/principles` 可以通过固定思源来源自动识别，不需要手工逐条维护：

```bash
./bin/hunyi sync siyuan --dry-run          # 只读识别 + 预览
./bin/hunyi sync siyuan                    # 预览 → 确认 → 备份 → 写入 → 读回
./bin/hunyi sync siyuan --only tools       # 只同步工具
./bin/hunyi sync siyuan --only projects    # 只同步项目
./bin/hunyi sync siyuan --only principles  # 只同步原则
```

固定来源：

- **tools（双向）**：读取 `/概念笔记(N)/归档/工具旧稿/个人工具总管` 的 AttributeView 工具表识别新工具，再把 `hunyi/tools` 回写到思源固定目录 `/概念笔记(N)/工具`：按 `本地软件 / 命令行 / MCP 服务 / Agent Skill / SiYuan 插件 / 在线服务 / 模型与 API` 分类生成/更新工具文档，并把根文档《工具》作为总览（内容哈希、备份、读回校验）。**思源笔记本身、自动记账工具、OpenCode、dsh、MemPalace 与共享 Skill 同表并列**；字段含 `文档 / 工程位置 / 启动命令 / 初始化 / 自检 / 恢复 / 个人偏好 / 升级` 等，重新同步时对来源未提供的字段保留 Hunyi 侧已有值。**更新工具管理后必须运行 `hunyi sync siyuan --only tools` 回写思源。**
- **projects**：`/项目` 的直接子文档与 `/项目/归档` 下的直接子文档（跳过无正文的目录容器；提取名称、状态、摘要、下一步、卡点、最近更新；归档子树强制状态“归档”）
- **principles**：固定原则笔记（`格言`、`为人处事的准则`、`个人素养与思维方法培养`、`笔记目录结构设计`）——提取原文/出处/可操作表述/偏离信号/复查点；自动生成的偏离信号标注“待人工校准”

同步只替换带 `来源：思源` 的受管条目，手工维护的条目（如测试项目）保留；已人工校准的原则字段（可操作表述/偏离信号/复查点）与项目人工维护的状态/下一步/卡点/较新更新时间会在后续同步中保留（思源文档显式写出的下一步/卡点优先）。写入前备份到 `$DSH_HOME/hunyi/state/backups/sync-siyuan/`，写入后读回校验；除浑仪管理的工具文档/总览外不改动思源其他笔记。识别数量为空或骤降时默认拒绝自动移除受管条目（需显式 `--allow-shrink`）。同步后可运行只读体检：

```bash
./bin/hunyi tools check                 # 工具字段/运维盲区/文档镜像/工程位置检查
./bin/hunyi tools list --category 命令行
./bin/hunyi projects check              # 进行中 ≤3、缺下一步/卡点/陈旧、聚焦建议
./bin/hunyi principles check --checkpoint 周回顾
```

来源可用 CLI 覆盖（可重复）：`--tool-path <hpath>` / `--project-dir <hpath>` / `--principle-path <hpath>`；或在 `$DSH_HOME/hunyi/state/sync-sources.json` 配置：

```json
{
  "toolRegistryPaths": ["/概念笔记(N)/归档/工具旧稿/个人工具总管"],
  "projectDirs": ["/项目"],
  "principlePaths": ["/..." ]
}
```

适配器工程经验已固化到 [docs/adapter-playbook.md](docs/adapter-playbook.md)。

### 审计、周回顾与升级

```bash
./bin/hunyi audit import --days 30            # 导入 OpenCode/思源本地会话元数据（幂等，不读正文）
./bin/hunyi review --dry-run --days 7         # 预览最近 7 天审计摘要
./bin/hunyi review --days 7                   # 写入 hunyi/log 的周回顾摘要
./bin/hunyi review --days 7 --conclusion "本周结论..."  # 同时写入 hunyi/review
./bin/hunyi upgrade --json --days 30          # 输出证据与确定性提案 JSON（只读）
./bin/hunyi upgrade --dry-run --days 30       # 预览证据驱动的升级提案
./bin/hunyi upgrade --days 30                 # 只把提案写入 hunyi/review
./bin/hunyi upgrade --proposals proposals.json  # 合并 agent/LLM 结构化提案写入 review
./bin/hunyi upgrade apply proposals.json --dry-run   # 预览逐项应用
./bin/hunyi upgrade apply proposals.json --id <id>   # 逐项确认应用（白名单 key、备份、读回）
```

- `audit import` 只读提取 OpenCode 本地 SQLite 与思源智能体会话中的 MemPalace 工具调用元数据（时间/工具名/读写类别/门禁映射/结果/耗时/目标 key），在跨进程文件锁内重读去重并按 `entryId` 幂等追加到本地审计 JSONL；不导入参数、命令、结果文本或对话正文。`review` / `upgrade` 会尽力自动导入。
- 写门禁在调用追踪过期或超容量淘汰时补写 `result: incomplete` 审计（`TRACKER_EXPIRED` / `TRACKER_EVICTED`）并告警；`review` 摘要统计 `incomplete` 次数。
- `review` 只读取本地 dsh 审计 JSONL（含导入的外部元数据）与 `hunyi/projects` 状态，不读取对话正文；周回顾结论仍可显式用 `--conclusion` 写入。
- `upgrade` 只提案：每条提案带来源、发现、建议、差异预览、风险；确认后只写入 `hunyi/review` 的“升级提案”记录，不自动修改 `core` / `skills` / `principles` 或任何配置。`--proposals` 可合并 agent 生成的结构化提案（支持可选 `apply.key`/`apply.content`）；`upgrade apply` 对带 `apply` 的提案逐项确认应用，只允许白名单 `hunyi/*` key，写入前备份、写入后读回，并在 `hunyi/review` 追加应用记录。

### 看板、定时任务与帮助

```bash
./bin/hunyi dashboard --snapshot state.json    # 生成看板 + 结构化状态快照
./bin/hunyi dashboard --summary summary.json   # 带大模型总结渲染（显示 大模型总结 + 程序执行 耗时）
./bin/hunyi schedule status                    # 查看 macOS LaunchAgent 定时任务
./bin/hunyi schedule install --job review --dry-run   # 预览每周回顾定时任务（默认周日 20:00）
./bin/hunyi schedule install --job review      # 安装并加载（每周自动运行 review --yes）
./bin/hunyi schedule install --job dashboard --weekday 1 --hour 9
./bin/hunyi schedule remove --job review
./bin/hunyi help examples                      # 完整使用示例
./bin/hunyi help review                        # 单命令用法
./bin/hunyi doctor --probe                     # 可粘贴到新会话的验证用例
```

> `schedule install` 只把 `HUNYI_HUB_URL` 与 `HUNYI_AUDIT_DIR` 透传到 LaunchAgent，不把认证令牌写入 plist；定时任务默认面向本机 loopback hub。远程 hub 场景请另行管理环境变量，避免把凭据落入 plist。

- 看板默认输出 `$DSH_HOME/hunyi/state/dashboard.html`；`summary.json` 支持 `summaryDurationMs`、`summary`、`highlights`、`focus`、`risks`、`model`、`generatedAt`，页面显示“看板加载时间 = 大模型总结 + 程序执行”。未指定 `--summary` 时自动读取 `$DSH_HOME/hunyi/state/dashboard-summary.json`（`--no-summary` 可忽略）；默认总结损坏时仅警告并降级为纯程序渲染；总结超过 7 天或缺少 `generatedAt` 时给出过期提示（`summaryDurationMs` 上限 1 小时）。
- 定时任务目前在 macOS 上使用 LaunchAgent；`review` 任务自动执行确定性审计摘要，不自动写周回顾结论。

## 使用方式

### 命令行（hunyi CLI）

在仓库根目录运行：

```bash
node bin/hunyi help                          # 查看帮助
node bin/hunyi --version                     # 查看版本
node bin/hunyi install --dry-run             # 预览从零安装计划
node bin/hunyi install                       # 从零一条命令安装
node bin/hunyi init --dry-run                # 预览缺失种子
node bin/hunyi init                          # 只补缺失种子
node bin/hunyi setup opencode --dry-run      # 预览 OpenCode 托管块与写门禁
node bin/hunyi setup opencode                # 安装/更新 OpenCode 适配
node bin/hunyi setup siyuan --dry-run        # 预览思源智能体适配
node bin/hunyi setup siyuan                  # 安装/更新思源适配
node bin/hunyi sync siyuan --dry-run         # 预览从思源识别 tools/projects/principles
node bin/hunyi sync siyuan                   # 同步识别结果到 MemPalace
node bin/hunyi tools check                   # 只读体检 hunyi/tools
node bin/hunyi projects check                # 只读体检 hunyi/projects（含聚焦建议）
node bin/hunyi principles check --checkpoint 周回顾  # 只读筛选复查点原则
node bin/hunyi audit import --days 30        # 导入 OpenCode/思源会话元数据
node bin/hunyi review --dry-run --days 7     # 预览周回顾摘要
node bin/hunyi review --days 7               # 写入周回顾摘要
node bin/hunyi upgrade --json --days 30      # 输出证据与提案 JSON
node bin/hunyi upgrade --dry-run --days 30   # 预览升级提案
node bin/hunyi upgrade --days 30             # 写入升级提案（只提案）
node bin/hunyi upgrade --proposals p.json    # 合并外部结构化提案
node bin/hunyi upgrade apply p.json --dry-run # 预览逐项应用提案
node bin/hunyi dashboard                     # 生成 HTML 看板
node bin/hunyi schedule status               # 查看定时任务（macOS）
node bin/hunyi doctor --probe                # 输出新会话验证用例
node bin/hunyi doctor --apply --dry-run      # 预览修复受管适配器与更新适配器清单
node bin/hunyi doctor --apply                # 确认后修复并写回执
node bin/hunyi help examples                 # 查看完整使用示例
node bin/hunyi doctor                        # 自检默认 hunyi profile
node bin/hunyi doctor --profile desktop      # 自检桌面端 profile
node bin/hunyi doctor --profile desktop --json
```

安装完成后若 `~/.local/bin/hunyi` 已创建，上述命令可简写为 `hunyi ...`。

`doctor` 是只读自检，检查：

- dsh CLI 与版本
- profile 中的插件安装
- `--dump-config` 组合配置（`desktop` profile 由 Electron 独占时回退读取安装包 patch，会标为盲区）
- MemPalace hub 健康与连接策略（默认 `http://127.0.0.1:8765/healthz`，校验 URL 策略与 MCP 服务身份）与单写者检查（仅一个 HTTP hub、无额外 stdio 写者）
- 只读白名单版本与本地缓存（含重复工具名/注解冲突校验）
- `wing_hunyi` 逻辑 key 缺失/重复/别名冲突
- 本地审计目录可写性、本月日志与写入失败告警（`audit-error.json`）
- OpenCode / 思源适配与写门禁（含策略指纹 `stale` 检查）、适配器清单与能力声明

输出分为 **正常 / 异常 / 盲区**：全部正常或仅有盲区时退出码为 `0`，存在异常为 `1`，参数或执行错误为 `2`。

常用选项：

```bash
node bin/hunyi doctor --profile <name>        # 指定 profile，默认 hunyi
node bin/hunyi doctor --hub-url <url>         # 指定 hub 基地址
node bin/hunyi doctor --audit-dir <dir>       # 指定检查的审计目录
node bin/hunyi doctor --apply --dry-run       # 预览修复受管适配器与更新适配器清单
node bin/hunyi doctor --apply                 # 确认后修复，保留备份、读回与回执
```

本地审计日志默认写入 `$DSH_HOME/hunyi/logs/YYYY-MM.jsonl`，只记录元数据，不记录工具参数正文、查询词或对话内容；写入失败会显式报错并写 `audit-error.json` marker，下一次成功写入自动清除，`doctor` 会告警。

### dsh 会话内使用

安装或更新后先退出并重新打开 dsh 桌面端，然后**新建会话**（旧会话可能没有新的入口指针）。

插件会自动注入 5 行“浑仪”入口指针，并注册内嵌 `hunyi` skill（含帮助、触发口令与全部 CLI 子命令用法）、`/hunyi [帮助|examples|<子命令> ...]` 斜杠命令（直接展示结果，不创建模型消息；支持直接执行 `doctor`、`tools check`、`projects check` 等任意 hunyi 子命令）以及 `DSH_HUNYI_CLI` 环境变量（bash 中 `hunyi` 不可用时用 `node "$DSH_HUNYI_CLI" <子命令>` 直接运行），同时装配 MemPalace MCP 客户端。无需手动调用工具，直接对 agent 说触发口令或执行 `hunyi <子命令>` 即可：

| 触发口令 | 用途 |
| --- | --- |
| `浑仪帮助` | 让 agent 说明浑仪当前能力与用法 |
| `新建项目` | 新建项目条目 |
| `更新项目` | 更新项目状态、下一步、卡点 |
| `周回顾` | 汇总项目与日志，给出回顾建议 |
| `给建议` | 基于进行中项目给建议 |
| `浑仪升级` | 证据驱动的自我进化提案（只提案，应用需逐项确认） |

验证入口指针是否生效，可以在新会话中直接说：

```text
读一下 hunyi/core，确认浑仪入口指针已生效
```

预期链路：agent 命中触发 → 按需加载 MemPalace 工具（`mcp__mempalace__load_tools`）→ 读取 `hunyi/core` → 按索引继续读取。

写入门禁会自动生效：只读的 MemPalace 工具调用直接放行；非只读调用（写入、更新、删除等）会弹出确认，未确认不会执行。只读白名单来自 hub 的 `tools/list`，经安全分类（拒绝重复/冲突注解、注解缺失归写入、关键写工具静态强制写入）后生成；白名单不可用或超过最大 stale 时间时按 fail-closed 处理。

> 当前 v0.2 已具备：入口指针、MemPalace MCP 读取/写门禁、本地审计与外部会话元数据导入、`install`/`init`/`setup opencode`/`setup siyuan`/`sync siyuan`/`review`/`tools`/`projects`/`principles`/`upgrade`/`dashboard`/`audit import`/`schedule`/`help`/`doctor`（含 `--apply`）、9 个 `hunyi/*` 种子定义、OpenCode（含 JSONC 与 `/hunyi` 斜杠命令）与思源智能体的托管块 + 原生权限写门禁适配。真实会话写门禁拒绝路径与 token 增量仍待人工验收。

## 文档

设计文档采用渐进式展开，先读入口页，再按任务读对应专题：

- [docs/README.md](docs/README.md)

## 目标

- 共享规则、原则、工具与项目状态；跨会话、跨项目、跨 agent 通过 MemPalace 通信。
- 简单高效：不抢主流程，不常驻大量规则与工具 schema。
- 写入分级授权：只读自由；机械追加留痕；语义写入预览并确认；破坏性写入逐次确认。
- 可判定的不变量由程序/检查器守住，需要情境判断的留在语言层。
- 适配器按能力声明接入：`inject` / `mcp` / `gate` / `audit`，不能硬约束时诚实降级。

## 规划结构

```text
dsh-hunyi/        dsh 插件（主载体与总装配器）
bin/              hunyi 管理命令入口
adapters/         其他 agent 适配器（OpenCode、SiYuan 等）
docs/             仓库内技术文档
tests/            测试
```

具体结构以评审通过后的设计为准。

## 分支约定

- `main`：稳定基线
- `feature/<topic>`：新功能
- `bugfix/<topic>`：缺陷修复
- `chore/<topic>`：维护、配置、文档等非功能性修改

所有改动从 `main` 切分支，完成后经确认再合入。

## 提交前敏感信息检查

公开仓库不允许提交日志、审计流水、数据库、凭据、环境变量文件或个人信息。提交前运行零依赖检查脚本：

```bash
# 检查暂存区（适合 pre-commit）
node scripts/check-sensitive.mjs --staged

# 检查当前分支历史（HEAD 可达提交）
node scripts/check-sensitive.mjs

# 检查所有引用历史 / 当前已跟踪工作区文件
node scripts/check-sensitive.mjs --all
node scripts/check-sensitive.mjs --tree
```

脚本会检查密钥/Token、非 noreply 邮箱、本地绝对路径、工作区块 ID、手机号、敏感文件路径等；如有个性化敏感词，可写入本地 `.sensitive-words`（每行一个词，已被 `.gitignore` 忽略），脚本会自动读取。

## 设计约束

- 不内置第二套记忆，不启动第二个 MemPalace stdio 写者。
- 不自动修改 `AGENTS.md`、思源内容或 MemPalace 语义数据。
- 个人信息只存本地，不写入本仓库。
- 文档与代码中的规则正文不复制，运行时以 MemPalace `hunyi/*` 为准。
