# 其他 agent 适配与统一管理

> 入口：[docs/README.md](README.md)

## 能力分级

不能承诺所有 agent 同等强制力。每个适配器必须声明支持哪些能力：

| 能力 | 含义 |
| --- | --- |
| `inject` | 入口能稳定注入薄指针 |
| `mcp` | 能连接 MemPalace MCP |
| `gate` | 能在执行前拦截写入并要求确认 |
| `audit` | 能记录调用元数据（dsh 为实时插件审计；OpenCode/思源为本地会话元数据按需导入，非实时钩子） |

## 适配器矩阵

| agent | 接入方式 | 能力声明 | 说明 |
| --- | --- | --- | --- |
| **dsh** | 插件：`systemPrompt.section()` + mcp-client + `tools/pre-execute` + 审计 | `inject` / `mcp` / `gate` / `audit` 全有 | 主载体与总装配器 |
| **OpenCode** | `AGENTS.md` 托管块 + MCP 配置 + `permissions` 写门禁 + `/hunyi` 斜杠命令 | `inject` + `mcp` + `gate` + `audit`（本地会话库按需导入） | 规则更新无需改入口文件；托管块只放不超过 5 行的指针；写门禁由 OpenCode permissions 提供；支持 `opencode.jsonc` 局部改写并保留注释 |
| **思源智能体** | `data/ai/AGENTS.md` 托管块 + 内核 API 配置 `ai.mcp.servers` + `ai.agent.approvalPolicy` | `inject` + `mcp` + `gate` + `audit`（本地会话目录按需导入） | 写入工具 `confirm`、只读工具 `allow`（不信任工具注解）；通过思源内核 API 修改，避免覆盖运行中的配置 |
| 其他 MCP 客户端 | 自行配置连接 `http://127.0.0.1:8765/mcp` | 按实际声明 | 不依赖 dsh 常驻；运行时直接连 hub |

## 托管块规范

OpenCode 等入口只改带标记的托管块，不覆盖用户已有内容；安装幂等、可回滚：

~~~markdown
<!-- hunyi:begin -->
（不超过 5 行的指针）
<!-- hunyi:end -->
~~~

- 指针只指向 `hunyi/core`，不复制规则正文。
- 每次应用前预览精确差异，确认后执行；回滚清单记录改动位置。
- 规则更新只改 MemPalace 一次；适配器不需要为了规则内容变化而重写。

### 已实现的 OpenCode 薄适配

- 命令：`hunyi setup opencode`（预览 → 确认 → 备份 → 写入 → 读回）；`--dry-run` 只预览，`--remove` 移除托管块、受管 permissions 与托管 `/hunyi` 命令。
- 托管块：`~/.config/opencode/AGENTS.md`，只改标记区间；指针与 dsh 入口指针一致（5 行，≤5 行），不复制规则正文。
- MCP：自动补齐/更新 `mcp.servers.mempalace`（remote，`http://127.0.0.1:8765/mcp`）；保留其他 MCP 服务与 headers/密钥。JSON 与 JSONC 均可自动改写；JSONC 用文本局部改写保留其余注释、格式与尾随逗号（被改写字段内部的注释会规范化）。
- 写门禁：`opencode.json(c)` 的 `permissions` 末尾追加受管规则：`mempalace_* → ask`（覆盖全部 MemPalace MCP 工具），以及按安全分类后的 hub 只读工具名单生成的 `allow`（重复工具名/注解冲突拒绝更新、注解缺失归写入、关键写工具静态强制写入）。保留用户已有规则和其他配置字段。
- 策略一致性：预览时读取 hub 工具策略，确认后、写入前再次读取并比对策略指纹；变化时中止写入并提示重新预览。`$DSH_HOME/hunyi/state/opencode-gate.json` 记录 `policyFingerprint`，后续工具策略变化时 `doctor` 报告 `stale`。
- 斜杠命令：`~/.config/opencode/commands/hunyi.md`（带 `hunyi:managed` 标记），提供 `/hunyi` 入口路由；已存在非托管文件时不覆盖并报错。
- 每次写入前备份到 `$DSH_HOME/hunyi/state/backups/opencode/`，并生成回执；`$DSH_HOME/hunyi/state/opencode-gate.json` 记录受管规则用于幂等更新/移除。
- 审计：`hunyi audit import --source opencode`（或 `all`）只读本地 OpenCode SQLite 会话库，提取 MemPalace 工具调用元数据并幂等追加到本地审计 JSONL；只保留时间/工具名/读写类别/门禁映射/结果/耗时/目标 key，不导入参数或结果文本。`review` / `upgrade` 会自动尽力导入。
- `hunyi doctor` 检查：托管块缺失/漂移/标记异常、`opencode.json(c)` 的 `mcp.servers.mempalace.url`、`permissions` 写门禁是否与当前 hub 工具清单一致（含策略指纹 `stale`）、`/hunyi` 命令是否安装。不自动改写 OpenCode 的 MCP 等配置。
- 能力声明：`inject` + `mcp` + `gate` + `audit`（审计为本地会话库按需导入，非实时钩子）。

## 统一管理：适配器清单与 doctor

插件维护一份本地适配器清单，记录：agent 名、版本、路径、能力声明、托管块位置、上次检查结果。

`hunyi doctor` 的四类动作：

1. **status**：检查各 agent 的钩子是否存在、MCP 是否配置、门禁是否启用、版本是否匹配。
2. **diff**：发现缺失或漂移时，只提出精确修改建议。
3. **apply**：`hunyi doctor --apply` 经预览与用户确认后才修复受管适配器与托管块，保留备份、读回校验、回执/失败回执，并更新 `$DSH_HOME/hunyi/adapters.json` 的本地适配器清单（`--dry-run` 只预览；托管 `capabilities`/`status` 始终以实时检测为准，自定义条目只可补 `path`/`version`/`notes`）。
4. **probe**：`hunyi doctor --probe` 输出可粘贴到新会话的测试用例（读 `hunyi/core`、验证写拦截等），不自动开新会话烧 token。

## 思源智能体适配

`hunyi setup siyuan`（需要思源桌面端正在运行）：

- **指针**：只在 `workspace/data/ai/AGENTS.md` 追加 `<!-- hunyi:begin -->` / `<!-- hunyi:end -->` 的 5 行入口指针，不动原有规则。
- **MCP**：通过思源内核 API（`/api/setting/patch`）在 `ai.mcp.servers` 登记/更新 `mempalace` HTTP MCP（`http://127.0.0.1:8765/mcp`，`trustToolAnnotations: false`，不依赖思源侧注解信任），不直接改运行中的 `conf.json`。
- **写门禁**：读取真实 MCP capabilities，按安全分类后的 hub 只读名单写 `ai.agent.approvalPolicy.overrides`：写入/未知工具 `default: confirm`，只读工具 `default: allow`；保留其他工具的审批设置。
- **策略一致性**：预览时读取 hub 工具策略，确认后、写入前再次读取并比对策略指纹；变化时中止写入。`$DSH_HOME/hunyi/state/siyuan-adapter.json` 记录 `policyFingerprint`，变化后 `doctor` 报告 `stale`。
- **安全**：预览 → 确认 → 备份（`conf.json` 与 `AGENTS.md`）→ 重新读取并比对 `ai.mcp.servers` 防止并发覆盖 → API/文件写入 → 读回；状态文件写入纳入事务，失败时写失败回执并保留备份与恢复信息。受管服务 ID、是否由 hunyi 添加、override keys 与 `policyFingerprint` 存在 `$DSH_HOME/hunyi/state/siyuan-adapter.json`，`--remove` 只清理自己管理的部分（保留用户自建的 mempalace MCP）。
- **审计**：`hunyi audit import --source siyuan`（或 `all`）只读思源本地会话目录中的 MemPalace 工具调用元数据并幂等追加到本地审计 JSONL；不导入参数、结果文本或对话正文。
- **能力声明**：`inject` + `mcp` + `gate` + `audit`（审计为本地会话目录按需导入，非实时钩子）。

### 从思源同步 tools / projects / principles（识别 + 工具文档回写）

`hunyi sync siyuan` 从固定来源识别并同步到 MemPalace；tools 额外把 `hunyi/tools` 回写为思源受管工具文档与总览：

- **tools（识别 + 回写）**：读取 `/概念笔记(N)/归档/工具旧稿/个人工具总管` 的 AttributeView 识别新工具；随后把 `hunyi/tools` 回写到思源固定目录 `/概念笔记(N)/工具` 的分类工具文档（`本地软件 / 命令行 / MCP 服务 / Agent Skill / SiYuan 插件 / 在线服务 / 模型与 API`）与根文档《工具》总览，带内容哈希、备份与读回校验。思源笔记本身、自动记账工具、AI 工具、MCP 与共享 Skill 同表并列；字段含 `文档 / 工程位置 / 启动命令 / 初始化 / 自检 / 恢复 / 个人偏好 / 升级` 等；来源提供则更新、来源缺失则保留 Hunyi 侧已有值。更新工具管理后必须运行 `hunyi sync siyuan --only tools`。识别数量为空或骤降时默认拒绝移除受管条目（`--dry-run` 只警告并可预览，实际执行需显式 `--allow-shrink`）。
- **projects**：读取 `/项目` 与 `/项目/归档` 的直接子文档（跳过无正文的目录容器与配置目录自身，提取名称、状态、摘要、下一步、卡点、最近更新；归档子树强制状态“归档”）。
- **principles**：读取固定原则笔记 `格言`、`为人处事的准则`、`个人素养与思维方法培养`、`笔记目录结构设计`；提取原文/出处/可操作表述/偏离信号/复查点，自动偏离信号标“待人工校准”；复查点只映射到三个固定提醒点（新建项目 / 项目更新 / 周回顾）。
- **字段保留**：已人工校准的原则字段（可操作表述/偏离信号/复查点；未校准的自动偏离信号与复查点随来源映射刷新）与项目人工维护的状态/下一步/卡点/较新更新时间在重新同步时保留；思源文档显式写出的下一步/卡点优先更新。
- **来源配置**：支持 `--tool-path` / `--project-dir` / `--principle-path` 覆盖来源（可重复），或在 `$DSH_HOME/hunyi/state/sync-sources.json` 配置 `toolRegistryPaths` / `projectDirs` / `principlePaths`。
- **写入安全**：只替换带 `来源：思源` 的受管条目，手工条目与人工维护字段保留；预览 → 一次性确认 → 备份 → 写入 → 读回；除浑仪管理的工具文档/总览外不改动思源其他笔记。支持 `--dry-run`、`--yes`、`--only tools|projects|principles`、`--allow-shrink`；缺失的固定原则来源跳过并在预览中报告。同步后可用 `hunyi tools check` / `hunyi projects check` / `hunyi principles check --checkpoint <新建项目|项目更新|周回顾>` 做只读体检。

思源笔记本身仍是素材与人类阅读界面，不是运行时 SSOT；浑仪规则不复制进笔记，运行时以 MemPalace `hunyi/*` 为准。

更多可复用经验见 [adapter-playbook.md](adapter-playbook.md)。

## 后续适配原则

- 先验证宿主能力，再声明能力等级。
- 适配器只做接入层；不为了适配某个宿主的限制而把规则复制到宿主。
- 无法提供写门禁的 agent 只承诺入口与读取，写入依赖语言层确认；在能力声明中明确标注。
