# dsh-hunyi

浑仪的 dsh 插件（主载体与总装配器）：注入薄入口指针、装配 MemPalace MCP 客户端、提供写门禁与本地审计。

> v0.2（安全加固与一致性版本）。已实现插件运行时、`hunyi install`（从零一条命令安装，含缺失 MemPalace 时自动安装与启动 hub）、`hunyi init`（只补缺失种子）、`hunyi setup opencode` / `hunyi setup siyuan`（托管块 + 原生权限写门禁适配）、`hunyi sync siyuan`（含工具文档回写）、`hunyi audit import`、`hunyi review`、`hunyi tools` / `projects` / `principles` 只读体检、`hunyi upgrade`（含 `--json` / `--proposals` / `apply`）、`hunyi dashboard`、`hunyi schedule`、`hunyi doctor`（含 `--probe` / `--apply`）/ `help`。规则正文不存放在本包，运行时以 MemPalace `hunyi/*` 为唯一事实源。

## 安装

### 从零一条命令安装（推荐）

在 `hunyi-source` 仓库根目录执行：

```bash
./bin/hunyi install
```

安装器会先预览并确认，然后自动处理缺失的 MemPalace（`uv tool install mempalace>=3.12.0,<3.13`，必要时通过 Homebrew 安装 uv）、启动本机单写者 HTTP hub（macOS 使用 LaunchAgent）、用 dsh 标准命令安装本插件、只写入缺失的 `hunyi/*` 种子 key，最后运行 doctor 验证。

```bash
./bin/hunyi install --dry-run   # 只预览，不修改
./bin/hunyi install --yes       # 跳过确认
```

### 仅安装插件（标准命令）

MemPalace 已就绪时，只需 dsh 标准命令：

```bash
# 桌面端实际使用的 profile
dsh plugin --profile desktop add ./dsh-hunyi

# 仅隔离验证时使用独立 profile
dsh plugin --profile hunyi add ./dsh-hunyi
```

安装或更新后重启 dsh 桌面端。卸载/回滚：

```bash
dsh plugin --profile desktop remove dsh-hunyi
```

### 只补缺失种子

```bash
./bin/hunyi init            # 预览 → 确认 → 写入 → 读回
./bin/hunyi init --dry-run  # 只预览
```

### OpenCode 托管块与写门禁适配

- 在 OpenCode `AGENTS.md` 中维护 `<!-- hunyi:begin -->` / `<!-- hunyi:end -->` 之间的 ≤5 行入口指针。
- 在 `opencode.json` / `opencode.jsonc` 中补齐/更新 `mcp.servers.mempalace`（remote），并在 `permissions` 末尾追加受管写门禁规则：`mempalace_* → ask`，按经安全分类的 hub 只读工具名单追加 `allow`（保留用户已有规则与其他配置字段）。JSONC 采用局部改写，保留其余注释；被改写字段内部注释会规范化。确认后、写入前会重读 hub 工具策略，策略指纹变化则中止；`$DSH_HOME/hunyi/state/opencode-gate.json` 记录 `policyFingerprint`。
- 在 `~/.config/opencode/commands/hunyi.md` 维护带 `hunyi:managed` 标记的 `/hunyi` 斜杠命令（入口路由，不复制规则正文）。
- 策略指纹变化（工具清单或只读注解更新）后，`hunyi doctor` 将写门禁标记为 `stale`，提示重新运行 `hunyi setup opencode`。
- 能力：`inject + mcp + gate + audit`；审计通过 `hunyi audit import` 从本地 OpenCode SQLite 会话库按需导入元数据（非实时钩子）。

```bash
./bin/hunyi setup opencode --dry-run   # 预览
./bin/hunyi setup opencode             # 确认后写入（自动备份）
./bin/hunyi setup opencode --remove    # 移除托管块、受管 permissions 与 /hunyi 命令
```

`hunyi doctor` 会检查 OpenCode 托管块是否缺失/漂移、`opencode.json(c)` 是否已配置本机 MemPalace remote MCP、`permissions` 写门禁是否与当前 hub 工具清单一致，以及 `/hunyi` 斜杠命令是否已安装；不自动改写 OpenCode 的 MCP 等配置。

### 思源智能体适配

需要思源桌面端正在运行；通过内核 API 配置：

```bash
./bin/hunyi setup siyuan --dry-run   # 预览
./bin/hunyi setup siyuan             # 确认后写入（自动备份）
./bin/hunyi setup siyuan --remove    # 移除托管块、MCP 与受管审批覆盖
```

- `data/ai/AGENTS.md`：5 行入口指针托管块
- `ai.mcp.servers`：登记/更新 `mempalace` HTTP MCP（`trustToolAnnotations: false`，不依赖思源侧注解信任）
- `ai.agent.approvalPolicy`：只读工具 `allow`、写入工具 `confirm`（按安全分类后的 hub 只读名单），保留其他工具审批设置
- 策略一致性：确认后、写入前重读 hub 工具策略，指纹变化则中止；状态文件记录 `policyFingerprint`，变化后 `doctor` 报告 `stale`；状态文件写入纳入事务，失败写失败回执并保留备份/恢复信息
- 能力：`inject + mcp + gate + audit`；审计通过 `hunyi audit import` 从思源本地会话目录按需导入元数据（非实时钩子）
- `hunyi doctor` 检查托管块、MCP、approvalPolicy 是否缺失或漂移；不直接改写运行中的 `conf.json`

### 从思源同步 tools / projects / principles

```bash
./bin/hunyi sync siyuan --dry-run          # 只读识别 + 预览
./bin/hunyi sync siyuan                    # 确认后同步到 MemPalace
./bin/hunyi sync siyuan --only tools       # 或 projects / principles
```

- 固定来源：
  - tools：`/概念笔记(N)/归档/工具旧稿/个人工具总管`（AttributeView 工具表；识别后把 `hunyi/tools` 回写到思源固定目录 `/概念笔记(N)/工具` 的分类工具文档与根文档《工具》总览；思源笔记本身、自动记账工具、AI 工具、MCP 与共享 Skill 作为工具同表并列）
  - projects：`/项目` 与 `/项目/归档` 的直接子文档（跳过无正文目录容器；归档状态强制“归档”）
  - principles：`格言`、`为人处事的准则`、`个人素养与思维方法培养`、`笔记目录结构设计`
- 原则提取原文/出处/可操作表述/偏离信号/复查点；自动偏离信号标“待人工校准”，复查点只映射三个固定提醒点
- 只替换带 `来源：思源` 的受管条目，保留手工条目；缺失的固定原则来源会跳过并在预览中列出；识别为空或骤降（≤ 原有受管数一半）默认中止，`--dry-run` 只警告，实际执行需 `--allow-shrink`
- 人工校准的原则字段与项目状态/下一步/卡点/较新更新时间在后续同步中保留；工具字段来源提供则更新、来源缺失则保留 Hunyi 侧已有值（`文档`/`工程位置`/`启动命令`/`初始化`/`自检`/`恢复`/`个人偏好`/`升级` 等）
- 只读体检：`hunyi tools check|list`、`hunyi projects check|list`、`hunyi principles check|list --checkpoint <新建项目|项目更新|周回顾>`
- 工具文档回写：`/概念笔记(N)/工具/<分类>/<工具名>`，根文档 `/概念笔记(N)/工具` 本身即总览，带内容哈希、备份、读回；除这些受管文档外不改动思源其他笔记
- 来源支持 `--tool-path` / `--project-dir` / `--principle-path` 覆盖，或 `$DSH_HOME/hunyi/state/sync-sources.json`
- 预览 → 确认 → 备份 → 写入 → 读回；更新工具管理后必须运行 `hunyi sync siyuan --only tools`

### 审计、周回顾与升级

```bash
./bin/hunyi audit import --days 30             # 导入 OpenCode/思源本地会话元数据
./bin/hunyi review --dry-run --days 7         # 本地审计摘要预览
./bin/hunyi review --days 7                   # 写入 hunyi/log 摘要
./bin/hunyi review --days 7 --conclusion "..." # 同时写入 hunyi/review 结论
./bin/hunyi upgrade --json --days 30          # 证据与提案 JSON（只读）
./bin/hunyi upgrade --dry-run --days 30       # 升级提案预览
./bin/hunyi upgrade --days 30                 # 仅把提案写入 hunyi/review
./bin/hunyi upgrade --proposals p.json        # 合并外部/LLM 结构化提案
./bin/hunyi upgrade apply p.json --dry-run    # 逐项应用预览
./bin/hunyi upgrade apply p.json --id <id>    # 逐项确认应用（白名单 key、备份、读回）
```

- `audit import` 只导入工具调用元数据，不导入参数、命令、结果文本或对话正文；跨进程文件锁内重读去重并幂等追加；`review` / `upgrade` 会自动尽力导入。
- `review` 只读本地审计 JSONL 元数据与 `hunyi/projects` 状态，不读取对话正文。
- `upgrade` 默认只提案，不自动修改 `core`/`skills`/`principles` 或任何配置；应用需逐项确认。

### 看板、定时任务与帮助

```bash
./bin/hunyi dashboard --snapshot state.json    # 静态 HTML 看板 + 结构化状态快照
./bin/hunyi dashboard --summary summary.json   # 带大模型总结（显示总结耗时 + 程序执行耗时）
./bin/hunyi schedule install --job review --dry-run
./bin/hunyi schedule install --job review      # macOS LaunchAgent 每周自动 review
./bin/hunyi schedule status|remove [--job review|dashboard]
./bin/hunyi help examples                      # 完整使用示例
./bin/hunyi doctor --probe                     # 新会话验证用例
```

- 看板输出默认 `$DSH_HOME/hunyi/state/dashboard.html`，不修改 MemPalace；`--summary` 支持 `summaryDurationMs` / `summary` / `highlights` / `focus` / `risks` / `model` / `generatedAt`；未指定时自动读取 `$DSH_HOME/hunyi/state/dashboard-summary.json`，`--no-summary` 可忽略。
- `schedule` 目前仅支持 macOS LaunchAgent。

插件包自带的 `cordis.patch.yml` 会装配两行，因此标准安装命令本身就是完整安装过程：

- `hunyi-mempalace`：`@deepseek-ai/dsh-mcp-client`，`streamable-http` 连接 `http://127.0.0.1:8765/mcp`，`on-demand` 工具加载、自动重连、启动失败不阻塞。
- `hunyi`：本插件，默认启用入口指针、写门禁与本地审计。

只连接本机已有 MemPalace HTTP hub，不启动第二个 stdio 写者。hub 离线不会阻止 dsh 启动。

## 运行时行为

### 入口指针与内嵌帮助

`systemPrompt.section()` 注入 5 行指针（名称 `hunyi:pointer`，顺序 3050），不复制规则正文；含“浑仪入口”动作说明：加载内嵌 `hunyi` skill 获取帮助、触发口令与完整 CLI 子命令，规则细读 `hunyi/core`。

同时在宿主支持时注册两个内嵌入口（无需额外配置）：

- 运行时 skill `hunyi`：出现在会话 skill 目录中，包含帮助、触发口令、共享 skill 与全部 CLI 子命令用法（install / init / setup / sync / review / upgrade / dashboard / audit import / tools / projects / principles / schedule / doctor）；运行 CLI 时直接在 bash 执行 `hunyi <子命令>`，找不到命令时退回 `node "$DSH_HUNYI_CLI" <子命令>`，不需要搜索路径或源码。
- 斜杠命令 `/hunyi [帮助|examples|<子命令> ...]`：帮助/示例由 UI 直接展示；其它参数直接执行插件内置的 `dsh-hunyi/bin/hunyi.mjs` 并返回输出，不创建模型消息、不消耗 token；未带 `--yes` 的写入类命令按取消处理。
- shell 环境变量 `DSH_HUNYI_CLI`（`ctx.shellEnv.register`）：指向插件内置 CLI 入口，供 bash 工具在 `hunyi` 不在 PATH 时用 `node "$DSH_HUNYI_CLI" <子命令>` 快速拉起任意子命令。

### 写门禁

- 监听 `tools/pre-execute`，仅处理 `mcp__mempalace__*`。
- 只读白名单从 hub 的 `tools/list` 动态生成，只信任 `annotations.readOnlyHint === true`；`mcp__mempalace__load_tools` 视为只读。
- 安全分类：同名工具注解冲突时拒绝更新白名单（`WHITELIST_CONFLICT`）；注解缺失或非 `true` 归入写入；关键写工具按名称动词静态强制归 write 且与只读集合不重叠；分类时写入集合优先。刷新失败保留 last-known-good，超过最大 stale 时间后 fail-closed。
- 白名单之外的调用返回 `{ kind: 'ask', reason, displayReason }`；未知工具默认 ask。
- 保留下游已有的 `deny` / `cancel` / `ask`，不覆盖宿主其他策略。
- 刷新失败时保留 last-known-good 缓存；从未加载成功时 fail-closed（ask），由 dsh 审批通道决定是否放行；没有审批服务时由宿主拒绝。
- 白名单缓存：`$DSH_HOME/hunyi/state/whitelist.json`。
- Hub 连接：默认只允许 loopback，远程需 `hub.allowRemote` / `HUNYI_ALLOW_REMOTE_HUB=1` + HTTPS + `hub.token` / `HUNYI_HUB_TOKEN`；`healthz` 校验内容并通过 MCP `initialize` 验证 `serverInfo.name`；后续请求携带协商后的 `MCP-Protocol-Version`。
- 调用追踪过期或超容量淘汰时补写 `result: incomplete` 审计（`TRACKER_EXPIRED` / `TRACKER_EVICTED`）并输出告警。

### 本地审计

- 默认路径：`$DSH_HOME/hunyi/logs/YYYY-MM.jsonl`，按月追加，不自动删除。审计目录解析优先级：显式 `--audit-dir` > 环境变量 `HUNYI_AUDIT_DIR` > 插件配置 `audit.dir` > 默认目录。
- 只记录元数据：`ts`、`agent`、`session`、`tool`、`kind`（read/write/unknown）、`gate`、`policy`、`result`、`errorCode`、`durationMs`、`target`、`whitelistVersion`、`incomplete`（外部导入含 `entryId`/`imported`）。
- 不记录工具参数正文、对话内容、查询词或 KG 实体内容；`target` 只取安全的 wing/room/source_file/drawer_id 等标识。
- 写入失败会输出 `[hunyi] 审计日志写入失败...`，不静默吞掉，也不中断工具调用；同时写 `$DSH_HOME/hunyi/state/audit-error.json` marker（下一次成功写入清除），`hunyi doctor` 对此告警。`hunyi audit import` 写入失败同样写 marker 并报错。
- `review` / `upgrade` / `audit import` 与插件使用同一审计目录解析逻辑（含 profile 中插件 `audit.dir`）；`schedule install` 会把 `HUNYI_HUB_URL` / `HUNYI_AUDIT_DIR` 透传到 LaunchAgent。

## 配置

默认值见 `src/config.js` 与 `index.js` 的 Schemastery schema。可在 profile 的 `cordis.patch.yml` 按 `id: hunyi` 覆盖（注意 dsh 的 patch 会替换整行 `config`，不是深合并）：

- `pointer.enabled` / `pointer.order`
- `hub.mcpUrl` / `hub.healthUrl` / `hub.timeoutMs` / `hub.whitelistTtlMs` / `hub.whitelistRetryMs` / `hub.allowRemote` / `hub.token`（远程连接策略；默认仅 loopback）
- `gate.enabled` / `gate.targetPrefix`
- `audit.enabled` / `audit.dir`

## 开发与测试

在仓库根目录：

```bash
npm test
node bin/hunyi help
node bin/hunyi install --dry-run
node bin/hunyi init --dry-run
node bin/hunyi setup opencode --dry-run
node bin/hunyi setup siyuan --dry-run
node bin/hunyi doctor
node bin/hunyi doctor --json
```

`doctor` 默认只读自检：检查 dsh 版本、profile 插件安装、`--dump-config` 组合配置、hub 健康与单写者、`wing_hunyi` 逻辑 key、白名单版本、审计目录与写入告警、OpenCode/思源适配与门禁、适配器清单与能力声明，并输出“正常 / 异常 / 盲区”；能力声明按实时检测状态生成（未就绪适配器不虚报能力）。`doctor --apply` 需预览并确认后修复受管适配器、更新 `$DSH_HOME/hunyi/adapters.json` 清单并保留备份/回执/失败回执。存在异常时退出码为 1，仅盲区时为 0，参数错误为 2。
