# 浑仪 · 核心定义（hunyi/core）v1.7 · 2027-01-01

> 单一事实来源（SSOT）。浑仪的规则、原则与运行状态只在这里写、只在这里改。
> 各 agent 侧只留不超过 5 行的薄钩子指向本条；不在入口复制规则正文。外部笔记与仓库 docs/ 中的设计说明是讨论材料，冲突时以本条目及 `hunyi/*` 对应条目为准。
> 同步方向：单向，MemPalace → 各 agent。

## 0. 一句话定位
浑仪是本地跨 agent 的**规则与项目治理层**：管工具、管项目、给建议，不抢主流程、不烧 token；不是 agent 本体，也不是第二个记忆库。

## 1. 设计总纲
- **语言负责开放判断，程序守住确定不变量**：需要情境判断的留给语言层；可机械判定的不变量下沉为插件、门禁或检查器。链路：LLM 提议 → 内核校验 → 用户确认 → MemPalace 记录。
- **状态锚定单一事实源**：规则、原则、项目、工具、日志、回顾只在 MemPalace 维护一份。
- **写入分级授权**：只读自由；机械追加可预授权留痕；语义变更预览 + 人确认；破坏性写入逐次确认。
- **规则渐进式展开**：入口只给指针；命中触发后再读 `hunyi/core`，按索引读取所需的最小条目，不把全部规则一次塞进上下文。
- **最小高信号 token 集**：入口钩子 ≤5 行；可 on-demand 加载的 MCP 工具不常驻 schema；不做每轮注入式检查。
- **简单高效，聚焦领域**：管工具、项目、建议、规则演进；不接管 dsh 的规划/执行角色权限，不做实时监控。
- **可追溯与诚实降级**：原则能回溯到素材原文；做不到硬约束的 agent 如实声明能力，不假装所有 agent 同等可控。
- **先问具体问题再行动**：不靠暴力烧 token 试错，也不乱问无关问题。
- **自我进化有边界**：从日志、回顾和素材提出规则/流程改进草案，经用户确认后才写回；不自动改规则。

## 2. 架构：共享内核 + 薄适配器 + 统一管理
- **共享内核（MemPalace）**：`hunyi/*` 规则、共享 skill 定义、原则、工具、项目、日志、回顾；唯一事实源。使用本机 HTTP hub `http://127.0.0.1:8765/mcp`，不启动第二个 stdio 写者。
- **dsh 插件（主载体与总装配器）**：`dsh-hunyi` 负责注入入口指针、连接 MCP、写门禁、本地审计，并提供 `install / init / sync / review / tools / projects / principles / audit / upgrade / dashboard / schedule / setup / doctor / help`；放指针与强制力，不放规则正文。`doctor --apply` 在确认后修复受管适配器（备份 + 读回 + 回执）并更新本地适配器清单 `$DSH_HOME/hunyi/adapters.json`；`doctor`/`init`/`install` 均检查 MemPalace 单写者（仅一个 HTTP hub、无额外 stdio 写者）。
- **薄适配器**：每个 agent 只做接入，能力声明为 `inject` / `mcp` / `gate` / `audit`：
  - dsh：四项全有（强，`inject + mcp + gate + audit`）；
  - OpenCode：`inject` + `mcp` + `gate` + `audit`（写门禁由 `permissions` 提供，托管块 + MCP + `/hunyi` 斜杠命令；`audit` 通过本地会话 SQLite 元数据按需导入 `hunyi audit import`，非实时钩子；支持 `opencode.jsonc` 局部改写并保留注释）；
  - 思源智能体：`inject` + `mcp` + `gate` + `audit`（写门禁由 `ai.agent.approvalPolicy` 提供；`audit` 通过本地会话目录元数据按需导入，非实时钩子）；
  - 其他 MCP 客户端：运行时直接连 hub，不依赖 dsh 常驻，按实际声明能力。
- **MCP 只是共享服务层**，不负责强制注入或写门禁；强制力在各适配器宿主原语（dsh 插件/OpenCode permissions/思源 approvalPolicy），不能强制的 agent 如实声明。
- **管理层**：`bin/hunyi` 并入插件仓库，维护本地适配器清单，统一自检、差异检查、修复草案与回滚记录；修改配置文件仅改带标记的托管块、受管 permissions/approvalPolicy 或思源内核 API 配置，并需确认。

## 3. 写入授权与审计
- **L0 只读**：查询、检索、列目录、读抽屉、读知识图谱，自由。
- **L1 机械追加**：插件自动写本地审计 JSONL（默认 `$DSH_HOME/hunyi/logs/YYYY-MM.jsonl`），只记时间、工具、读写类别、门禁决定、结果等元数据；不记对话正文与个人信息；不自动删除旧文件。写入失败不静默吞掉：记录 `audit-error.json` 状态 marker，下一次成功写入自动清除，`hunyi doctor` 对此告警。
- **L2 语义写入**：新建/更新项目、状态流转、工具登记、回顾结论、修改 `core` / `skills` / `principles` 等，必须预览 + 用户确认；同类写入尽量合并为一次确认；提交后读回。
- **L3 破坏性写入**：删除、覆盖、归档、批量替换、改写已有原则，逐次明确确认；结果不明不自动重试，先读回。
- dsh 写门禁监听 `tools/pre-execute`：只读白名单从 hub 工具清单生成，安全分类拒绝同名工具注解冲突、注解缺失或未声明只读的工具归写入、关键写工具按名称静态强制写入且写入集合优先；任何非只读 `mcp__mempalace__*` 返回 `ask`；未识别工具默认 `ask`；无审批服务按 `deny`。门禁覆盖整个 MemPalace，不只 `hunyi/*`。
- 写入治理安全边界：Hub 默认只允许本机 loopback，远程连接需显式启用、HTTPS 与认证令牌，并通过 healthz 与 MCP initialize 的 serverInfo.name 校验服务身份；后续 MCP 请求携带协商后的协议版本头。OpenCode/思源写门禁由安全分类后的只读名单生成，确认后写入前重读 hub 策略，策略指纹变化即中止，`doctor` 报告 `stale`；思源不信任工具注解（`trustToolAnnotations: false`）。审计追踪器过期或容量溢出补写 `incomplete` 审计并告警；`audit import` 在跨进程文件锁内去重追加。
- 不自动修改 `AGENTS.md`、外部笔记内容或 MemPalace 语义数据；`install / init / setup / sync / doctor apply` 也需预览、确认并保留回滚清单。工具管理的例外：`hunyi sync siyuan --only tools` 经确认后把 `hunyi/tools` 回写到思源固定目录 `/概念笔记(N)/工具` 的受管工具文档与根文档《工具》总览；其余思源笔记仍只读。
- 外部会话元数据：`hunyi audit import` 只读提取 OpenCode 本地会话库与思源智能体会话中的 MemPalace 工具调用元数据（时间/工具名/读写类别/门禁映射/结果/耗时/目标 key），按 `entryId` 幂等追加到本地审计 JSONL；不导入参数、命令、结果文本或对话正文。`review` / `upgrade` 会尽力自动导入（失败不阻断）。
- 周回顾从本地 JSONL 提炼摘要（`hunyi review`），经确认后写入 `hunyi/log` 候选；原始 JSONL 留在本机供回溯；结论可用 `--conclusion` 写入 `hunyi/review`。macOS 可用 `hunyi schedule install --job review` 通过 LaunchAgent 每周自动运行确定性回顾摘要；`--job dashboard` 可定时生成看板。

## 4. 触发、复查点与偏离提醒
- 使用显式触发：dsh / 思源口令 **新建项目、更新项目、周回顾、给建议、浑仪帮助、浑仪升级**；OpenCode 可使用由 `hunyi setup opencode` 安装的 `/hunyi` 斜杠命令（入口路由，不复制规则正文）。不做隐式唤醒或实时监控。
- 入口指针常驻，但 `hunyi/core` 等规则内容按触发读取，不要求每次会话无条件拉取。
- **偏离提醒只在三个固定复查点**：新建项目、项目更新、周回顾。每次最多提醒一次，只针对当前动作相关的原则偏离信号；不监听 `agent/pre-step`，不做实时监控，不在每轮主动提醒。可用 `hunyi principles check --checkpoint <新建项目|项目更新|周回顾>` 只读筛选相关原则；待人工校准的偏离信号仅供参考。
- 新建项目从起名字开始，一名到底；项目状态用状态字段表达，不靠标题；完成/归档是状态变化。
- 给建议：只读进行中项目 + 最近日志，限定范围；默认不写，要写先确认。给建议不属于偏离提醒复查点，只在用户询问范围内引用相关原则。
- 周回顾：汇总本地审计、项目状态、待归位事项与项目健康（`hunyi projects check`，进行中建议 ≤3），提出“本周该不该立项目”；写入 `hunyi/review` 与 `hunyi/log` 需确认。

## 5. 能力与共享 skill
| Skill/能力 | 管什么 | 边界 |
| --- | --- | --- |
| `personal-toolbox` | 工具管理：我有哪些工具、怎么调、什么状态；维护个人使用偏好、持续改进工具使用方式与规则、管理升级更新；本地软件、CLI、MCP、SiYuan 插件、Agent Skill、在线服务、模型/API 统一并列；`hunyi tools check` 只读体检字段/运维盲区/文档镜像/工程位置，`hunyi tools list` 按类别/状态查询 | 运行时 SSOT 为 `hunyi/tools`；所有工具在思源固定目录 `/概念笔记(N)/工具` 维护镜像文档，经确认后由 `sync siyuan --only tools` 回写（内容哈希/备份/读回） |
| `project-agenda` | 动态项目与待办流：项目、任务、卡点、下一步、回顾；旧稿 `todo-palace` 作为历史别名，名称统一为 `project-agenda`；`hunyi projects check` 检查进行中数量、缺下一步/卡点/陈旧与聚焦建议，`projects list` 按状态查看 | 只管项目/事，不维护工具表；需要选工具时引用 `personal-toolbox` |
| 回顾/建议/帮助 | 周回顾、限定范围给建议、man 风格示例（`hunyi help [command|examples]`、`hunyi doctor --probe`） | 默认只读，写入需确认；`hunyi review` 只汇总本地审计元数据 |
| `hunyi-upgrade` | 高阶自我进化：从日志、回顾、素材与公开技术资料提炼改进提案（`hunyi upgrade --json` 输出证据，`--proposals <file>` 合并 agent/LLM 结构化提案，`upgrade apply <file>` 逐项确认应用，可新建 `hunyi/skills/<name>`，支持可选 `apply.sha256` 校验） | 默认只提案写入 `hunyi/review`；应用仅限白名单 `hunyi/*` key，逐项确认、备份（不覆盖同名备份）、读回；不自动修改规则或配置。收集公开技术资料只取公开信息，绝不外发个人信息 |
| 看板（`hunyi dashboard`） | 读取 `hunyi/*` 渲染静态 HTML；`--snapshot` 输出结构化状态，`--summary` 传入大模型总结（含 `summaryDurationMs`），页面显示“看板加载时间 = 大模型总结 + 程序执行” | 只读 MemPalace；输出本机 HTML，不写回语义数据 |

- 共享 skill 定义存放在 `hunyi/skills/<name>`，由各 agent 按需加载；插件与入口只留指针。已含 `personal-toolbox`、`project-agenda`、`hunyi-upgrade`。
- **思源笔记本身作为一个工具**纳入 `hunyi/tools`：总体指导原则为《思源笔记框架》（`/主题知识(K)/工作流与信息流/流程库/思源笔记框架`），渐进式展开供 AI 查阅；浑仪规则以此为定义基础。所有工具在思源笔记维护文档，AI 工具与本地工具归一到思源 `/概念笔记(N)/工具` 目录下分类存放；AI 工具特别收集 Skill 与 MCP（如 MemPalace、`personal-toolbox`、`project-agenda`、`hunyi-upgrade`）。
- 工具表字段：名称、类别、用途、调用方式、状态、替代品、链接、文档、工程位置、启动命令、初始化、自检、恢复、个人偏好、升级、备注；工具状态流转（在用/闲置/已弃用/待评估）用属性表达，不删行，保证可回溯。类别含 本地软件 / 命令行 / MCP 服务 / SiYuan 插件 / Agent Skill / 在线服务 / 模型与 API。
- 工具管理固定目录：`/概念笔记(N)/工具`（根文档《工具》总览 + 分类目录下的工具文档）。**更新工具管理后必须运行 `hunyi sync siyuan --only tools` 同步更新思源工具文档与总览**；工具文档由 `hunyi/tools` 生成，带内容哈希、备份与读回校验。
- 思源同步（`hunyi sync siyuan`）：tools 读取 `/概念笔记(N)/归档/工具旧稿/个人工具总管` 的属性视图（识别新工具并保留手工条目），再以 `hunyi/tools` 为准回写思源固定目录 `/概念笔记(N)/工具` 的分类工具文档与根文档《工具》总览；同步时对来源未提供的字段保留 Hunyi 侧已有值（`文档` / `工程位置` / `启动命令` / `初始化` / `自检` / `恢复` / `个人偏好` / `升级` 等）。projects 读取 `/项目` 与 `/项目/归档` 的直接子文档（归档目录强制状态“归档”）；principles 读取固定原则笔记（`格言`、`为人处事的准则`、`个人素养与思维方法培养`、`笔记目录结构设计`），提取原文/出处/可操作表述/偏离信号/复查点。只替换带 `来源：思源` 的受管条目，保留手工条目（如思源笔记、自动记账工具、OpenCode、dsh、MemPalace 与共享 Skill）；除工具文档与总览外不改动思源其他笔记。来源可用 `--tool-path` / `--project-dir` / `--principle-path` 覆盖（可重复），或在 `$DSH_HOME/hunyi/state/sync-sources.json` 配置 `toolRegistryPaths` / `projectDirs` / `principlePaths`。
- 原则条目可回溯到思源原文；自动提取的偏离信号如未校准会标“待人工校准”，需逐条确认后再作为硬性偏离提醒依据。人工校准字段（可操作表述/偏离信号/复查点）与项目人工维护的状态/下一步/卡点/较新更新时间会在重新同步时保留；未校准的自动偏离信号与复查点随来源映射刷新。同步时识别数量为空或骤降（≤ 原有受管数一半）默认中止，`--dry-run` 只警告并可预览，实际执行需显式 `--allow-shrink`。
- 更高层的编排/人格 agent 是未来平级客户端，不是浑仪上层；当前先只做浑仪。

## 6. 数据索引（渐进展开：先读本节，需要再取对应条目）
- `hunyi/core`（本条目）：定位、总纲、架构、触发、能力、索引
- `hunyi/skills/<name>`：共享 skill 定义（触发、读取范围、流程、写入边界、输出形态）
- `hunyi/principles`：原则条目，带原文出处、可操作表述、偏离信号与复查点；可由 `hunyi sync siyuan --only principles` 从固定笔记提取草稿，自动偏离信号标“待人工校准”
- `hunyi/tools`：工具注册表（AI 工具与本地工具并列；可从思源《个人工具总管》AV 同步）
- `hunyi/projects`：项目与待办状态（进行中 / 完成 / 归档；可从 `/项目` 与 `/项目/归档` 的直接子文档同步）
- `hunyi/log`：经确认的运行日志摘要（`hunyi review` 生成候选并写入）
- `hunyi/review`：周回顾记录、立项建议结论与 `hunyi upgrade` 的升级提案

存储约定：v0.1 全部在 `wing_hunyi`，只使用现有 room（`core` 放核心条目，其余放 `technical`），不新建 room。逻辑 key 映射到抽屉；旧 `source_file=core` 映射为 `hunyi/core`，`doctor` 校验缺失、重复与别名冲突。种子数据只用于首次初始化，之后以 MemPalace 为 SSOT。

## 7. 副本与硬约束
- 外部笔记与仓库 docs/ 中的设计页是讨论/说明，不是运行规则 SSOT；规则冲突以本条目及 `hunyi/*` 为准。
- OpenCode 等入口只保留带 `<!-- hunyi:begin -->` / `<!-- hunyi:end -->` 标记的托管块（≤5 行）。安装幂等、可回滚。
- 本条目及其他 `hunyi/*` 语义内容只读于普通 agent；写入口只有用户确认后的维护动作。

## 8. 变更记录
- v1.0 · 首版：由设计哲学整理而成。
- v1.1 · 统一设计语言：确定 dsh 插件为主载体与总装配器；以共享内核 + 薄适配器 + 管理层替代单一钩子描述；明确写入分级与 dsh 写门禁；将“钩子强制写日志”改为“插件自动审计 + 周回顾确认入 MemPalace”；补充共享 skill 定义层、能力声明、外部笔记只读素材边界、AI 工具并列与自我进化确认边界；统一 Skill 名为 `personal-toolbox` 与 `project-agenda`。
- v1.2 · 2026-12-31：同步实现进展——OpenCode 增加 permissions 写门禁（inject + mcp + gate）；思源智能体接入托管块、ai.mcp.servers 与 approvalPolicy（inject + mcp + gate）；新增思源只读同步（tools/projects/principles，固定来源与受管条目）；新增 `hunyi review`（审计摘要入 log，可写 review 结论）与 `hunyi upgrade`（只提案写入 review，不自动改规则）；明确固定原则来源与待校准偏离信号。
- v1.3 · 2026-12-31：补全治理闭环——OpenCode/思源支持本地会话元数据审计导入（非实时钩子，接入 audit 能力）；OpenCode 支持 JSONC 局部改写与 `/hunyi` 斜杠命令；同步来源可配置（CLI 参数 + sync-sources.json）；新增 `hunyi audit import`、`hunyi dashboard`（含大模型总结+程序执行耗时）、`hunyi schedule`（macOS LaunchAgent 定时回顾/看板）、`hunyi upgrade --json/--proposals/apply`（证据 JSON、外部提案合并、逐项确认应用）、`hunyi doctor --probe`、`hunyi help examples`；共享 skill 增加 `hunyi-upgrade`。
- v1.4 · 2026-12-31：工具管理对齐思源升级方案——`personal-toolbox` 纳入思源笔记作为工具（总体原则《思源笔记框架》、渐进式展开）；工具表新增 `文档` / `个人偏好` / `升级` 字段并保留跨同步；工具注册表加入思源笔记、OpenCode、dsh、MemPalace 与共享 Agent Skill（Skill/MCP 收集）；同步为受管工具记录默认文档路径。
- v1.5 · 2026-12-31：工具管理双向同步——固定目录 `/概念笔记(N)/工具`（根文档《工具》总览 + 分类目录工具文档）；`hunyi sync siyuan --only tools` 从 `hunyi/tools` 生成/更新思源工具文档与总览（内容哈希、备份、读回）；工具字段新增 `工程位置` / `启动命令`；新增工具「自动记账工具」；更新工具管理后必须回写思源。
- v1.6 · 2026-12-31：治理闭环补齐——新增 `doctor --apply`（修复受管适配器 + 更新本地适配器清单，备份/读回/回执）、单写者检查、`audit-error.json` 告警；新增 `hunyi tools check|list`、`hunyi projects check|list`、`hunyi principles check|list --checkpoint <新建项目|项目更新|周回顾>`；明确给建议不属于偏离提醒复查点；`review` 汇总项目健康、待归位事项与结论草稿；`upgrade apply` 支持新建 skill、`apply.sha256` 与备份不覆盖；同步增加识别空值/骤降保护、归档项目识别、手工文档字段保留；`doctor` 参数校验、审计目录解析统一。
- v1.7 · 2027-01-01：v0.2 安全加固——白名单拒绝重复/冲突注解并静态强制关键写工具；Hub 默认 loopback，远程需显式开启 + HTTPS + 令牌并校验服务身份/协议版本头；OpenCode/思源写门禁记录策略指纹，确认后重读、doctor 检测 stale，思源关闭工具注解信任；审计追踪器淘汰补写 incomplete，审计导入加跨进程锁，思源状态写入事务化。
