# 适配器工程手册（从 dsh / OpenCode / SiYuan 实践固化）

> 入口：[docs/README.md](README.md) · 目标：新增一个 agent 适配时，按同一套边界和验收清单落地，不重复踩坑。

## 1. 先盘点宿主原语，再决定写什么

按顺序问四个问题，优先使用宿主已有能力，不急着写自定义 runtime：

| 能力 | 宿主里找什么 | 找不到时的诚实降级 |
| --- | --- | --- |
| `inject` | 系统提示词/规则文件是否支持托管块或插件注入 | 只保留托管块指针 |
| `mcp` | 是否能配置 Streamable HTTP MCP，是否已有本机 hub | 声明仅人工/只读 |
| `gate` | 是否有原生权限/审批规则可拦截工具调用 | 用语言层提示，不声称硬门禁 |
| `audit` | 是否有工具执行事件或本地日志钩子；没有钩子时是否能只读导入本地会话元数据 | 明确声明为“按需导入（非实时钩子）”或 `audit` 暂无 |

已落地的三种宿主机制：

- **dsh**：插件 API 注入 `systemPrompt.section()`；`tools/pre-execute` 门禁；`tools/result` 写本地 JSONL 审计。
- **OpenCode**：`AGENTS.md` 托管块注入；`opencode.json(c)` 的 `permissions` 数组提供 `ask`/`allow` 门禁；`commands/hunyi.md` 提供 `/hunyi` 命令；审计通过 `hunyi audit import` 只读本地 SQLite 会话库元数据按需导入。
- **SiYuan 智能体**：`data/ai/AGENTS.md` 托管块注入；内核 API 写 `ai.mcp.servers`；`ai.agent.approvalPolicy` 提供 `confirm`/`allow` 门禁；审计通过 `hunyi audit import` 只读本地会话文件元数据按需导入。

## 2. 四条固化约定

1. **入口只放 5 行指针，不放规则正文**：规则与状态以 MemPalace `hunyi/*` 为唯一事实源，按需读取 `hunyi/core`。
2. **只读白名单动态生成，但不能只信注解**：从 hub `tools/list` 的 `annotations.readOnlyHint === true` 生成；重复工具名/注解冲突拒绝更新，注解缺失归写入，关键写工具静态强制写入，写入集合优先；只读自动放行，写入/未知工具必须确认，白名单不可用时 fail-closed。适配器静态权限在确认后、写入前重读 hub 工具策略并比对指纹，变化即中止；`doctor` 报告 `stale`。
3. **写入管理配置必须可回滚**：预览 → 一次确认 → 备份 → 原子写/宿主 API → 读回校验 → 回执；保留用户其他配置和已有规则。
4. **能力声明诚实**：在 `doctor` 适配器清单里写清 `inject` / `mcp` / `gate` / `audit`，不把语言层提示包装成程序门禁。

## 3. 托管块规范

- 固定标记：`<!-- hunyi:begin -->` / `<!-- hunyi:end -->`。
- 标记内不超过 5 行；只改标记区间，不覆盖文件其他内容。
- 标记缺失时追加；标记内容不一致时替换；标记异常（重复/顺序错误）时拒绝修改。
- 写入前备份到 `$DSH_HOME/hunyi/state/backups/<adapter>/`；重复执行保持幂等。

## 4. 配置修改的安全模式

- **正在运行的宿主优先走本机 API**，不要直接改它可能回写的配置文件（例如思源 `conf.json` 通过 `/api/setting/patch`）。
- **JSON 直接结构化改写，JSONC 用文本局部改写**：解析时兼容注释/尾随逗号；写入 JSONC 时只替换目标键/值范围（如 `permissions`、`mcp.servers.mempalace`），保留其他位置的注释、格式与用户字段，并在写入前校验解析结果与预期对象一致；被改写字段内部的注释会规范化。
- **只增删自己管理的规则**：在 `$DSH_HOME/hunyi/state/<adapter>-*.json` 记录受管规则/服务 ID，移除时只清理自己的部分，保留用户已有规则。
- **额外的托管文件用显式标记保护**：例如 OpenCode 的 `/hunyi` 命令文件带 `hunyi:managed` 标记；遇到同名非托管文件时拒绝覆盖，移除时也保留非托管文件。
- **不输出密钥**：预览、日志、回执只展示配置结构、计数和路径，不打印 headers、token、API key。
- **写完必读回**：以宿主实际状态（API 或文件）为准校验，而不是相信写入调用成功。

## 5. 从笔记同步到 SSOT（只读素材 → 结构化状态）

当 SSOT 里的条目为空、而人类笔记已经有结构时，用固定的只读来源做单向同步，而不是让用户手工抄一遍：

- 固定来源：单个工具表 AV 或若干固定目录；默认路径集中在代码常量，同时支持 CLI 参数与 `$DSH_HOME/hunyi/state/sync-sources.json` 覆盖，便于目录调整。
- 解析降级：结构化表按字段直接转换；普通目录按标题/首段/显式字段（下一步、卡点）提取，不凭空补全。
- 保留人工校准：原则的 `可操作表述`/`偏离信号`/`复查点` 与项目的 `状态`/`下一步`/`卡点`/较新更新时间在后续同步时保留（未校准的自动偏离信号与复查点随来源映射刷新）；但思源文档显式写出的下一步/卡点优先。工具字段来源提供则更新，来源缺失则保留 Hunyi 侧已有值。
- 受管标记：每条同步条目带 `来源：思源 <path>`；同步只替换受管条目，手工条目保留；缺失的旧受管条目在预览中列为移除。识别数量为空或骤降（≤ 原有受管数一半）时默认中止，`--dry-run` 只警告并可预览待移除项，实际执行需显式 `--allow-shrink`。
- 同步流程同样是：只读预览 → 一次确认 → 备份目标抽屉 → 写入 → 读回 → 回执；常规来源笔记不修改，例外是工具管理的受管文档回写：`hunyi sync siyuan --only tools` 经确认后把 `hunyi/tools` 回写为 `/概念笔记(N)/工具` 的分类工具文档与根文档《工具》总览（内容哈希、备份、读回）。
- 空容器/无正文文档跳过并在预览中列出，避免把目录误当项目；配置目录自身与嵌套子文档不计入项目条目。

当前实现：`hunyi sync siyuan`：

- 工具表 `/概念笔记(N)/归档/工具旧稿/个人工具总管`（AttributeView）→ 回写 `/概念笔记(N)/工具` 受管文档/总览
- 项目目录 `/项目` 与 `/项目/归档` 的直接子文档
- 原则笔记 `格言`、`为人处事的准则`、`个人素养与思维方法培养`、`笔记目录结构设计`（自动提取偏离信号标“待人工校准”，复查点只映射到三个固定提醒点：新建项目 / 项目更新 / 周回顾）

## 6. 当前适配器矩阵

| agent | inject | mcp | gate | audit | 配置入口 |
| --- | --- | --- | --- | --- | --- |
| **dsh** | 插件 5 行指针 | `@deepseek-ai/dsh-mcp-client` | `tools/pre-execute` → `ask` | 本地 JSONL（仅元数据） | `cordis.patch.yml` |
| **OpenCode** | `AGENTS.md` 托管块 | `opencode.json(c)` `mcp.servers.mempalace` | `permissions`：`mempalace_* → ask` + 只读 `allow` | 本地 SQLite 会话元数据按需导入（`audit import`） | `AGENTS.md` + `opencode.json(c)` + `commands/hunyi.md` |
| **SiYuan 智能体** | `data/ai/AGENTS.md` 托管块 | 内核 API 写入 `ai.mcp.servers` | `ai.agent.approvalPolicy`：写入 `confirm` + 只读 `allow` | 本地会话文件元数据按需导入（`audit import`） | `AGENTS.md` + 思源内核配置 |
| 其他 MCP 客户端 | 按客户端能力 | 直连 `http://127.0.0.1:8765/mcp` | 由客户端权限/人工确认 | 按客户端能力 | 客户端自身 |

## 7. 新适配器落地清单

- [ ] 明确注入文件/插件 API，写入 ≤5 行指针
- [ ] 配置 MemPalace HTTP MCP（`http://127.0.0.1:8765/mcp`），不启动第二个 stdio 写者
- [ ] 找到宿主原生门禁原语，按安全分类后的 hub 只读名单放行、其余为确认/询问；不要信任宿主侧工具注解（如思源 `trustToolAnnotations: false`）
- [ ] 实现 `setup <agent>`：`--dry-run`、确认、备份、读回、`--remove`、幂等；确认后写入前重读工具策略，指纹变化中止；状态记录策略指纹供 `doctor` 报告 `stale`
- [ ] 实现 `doctor` 检查：托管块、MCP、门禁配置漂移、能力声明
- [ ] 若宿主没有实时审计钩子：实现 `audit import` 只读会话元数据（跨进程锁内重读去重、不存参数/正文），能力声明标“按需导入（非实时）”
- [ ] 单元测试覆盖预览、取消、写入、幂等、移除、异常标记
- [ ] 更新本手册与 `docs/adapters.md` 的适配器矩阵
