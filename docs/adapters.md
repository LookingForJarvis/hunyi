# 其他 agent 适配与统一管理

> 入口：[docs/README.md](README.md)

## 能力分级

不能承诺所有 agent 同等强制力。每个适配器必须声明支持哪些能力：

| 能力 | 含义 |
| --- | --- |
| `inject` | 入口能稳定注入薄指针 |
| `mcp` | 能连接 MemPalace MCP |
| `gate` | 能在执行前拦截写入并要求确认 |
| `audit` | 能自动记录调用元数据 |

## 适配器矩阵

| agent | 接入方式 | 能力声明 | 说明 |
| --- | --- | --- | --- |
| **dsh** | 插件：`systemPrompt.section()` + mcp-client + `tools/pre-execute` + 审计 | `inject` / `mcp` / `gate` / `audit` 全有 | 主载体与总装配器 |
| **OpenCode** | 全局/项目 `AGENTS.md` 托管块 + MCP 配置 + `permissions` 写门禁 | `inject` + `mcp` + `gate`；`audit` 暂无 | 规则更新无需改入口文件；托管块只放不超过 5 行的指针；写门禁由 OpenCode permissions 提供 |
| **思源侧边 agent** | 规则文档或 `AGENTS.md` 指针；能否接 MCP 待核实 | 弱；先按只读素材/人工查询 | 不承诺强制写门禁；不自动改智能体配置 |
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

- 命令：`hunyi setup opencode`（预览 → 确认 → 备份 → 写入 → 读回）；`--dry-run` 只预览，`--remove` 移除托管块与受管 permissions。
- 托管块：`~/.config/opencode/AGENTS.md`，只改标记区间；指针与 dsh 入口指针一致（4 行，≤5 行），不复制规则正文。
- 写门禁：`~/.config/opencode/opencode.json` 的 `permissions` 末尾追加受管规则：`mempalace_* → ask`（覆盖全部 MemPalace MCP 工具），以及按 hub `readOnlyHint` 生成的只读工具 `allow`。保留用户已有规则和其他配置字段；仅支持纯 JSON 配置（JSONC 不自动改写，避免丢注释）。
- 每次写入前备份到 `$DSH_HOME/hunyi/state/backups/opencode/`，并生成回执；`$DSH_HOME/hunyi/state/opencode-gate.json` 记录受管规则用于幂等更新/移除。
- `hunyi doctor` 检查：托管块缺失/漂移/标记异常、`opencode.json(c)` 的 `mcp.servers.mempalace.url`、`permissions` 写门禁是否与当前 hub 工具清单一致。不自动改写 OpenCode 的 MCP 等配置。
- 能力声明：`inject` + `mcp` + `gate`；`audit` 暂无。

## 统一管理：适配器清单与 doctor

插件维护一份本地适配器清单，记录：agent 名、版本、路径、能力声明、托管块位置、上次检查结果。

`hunyi doctor` 的四类动作：

1. **status**：检查各 agent 的钩子是否存在、MCP 是否配置、门禁是否启用、版本是否匹配。
2. **diff**：发现缺失或漂移时，只提出精确修改建议。
3. **apply**：经用户确认后才改配置或托管块，并保留回滚记录。
4. **probe**：提供新会话测试用例（读 `hunyi/core`、验证写拦截），不自动开新会话烧 token。

## 思源侧边界

- 思源是素材与人类阅读界面：原则原文、工具表、设计讨论都在这里作为输入，不是运行时 SSOT。
- 思源侧的总体指导原则参考其笔记框架文档；浑仪规则不复制进笔记，运行时以 MemPalace `hunyi/*` 为准。
- 思源侧边 agent 是否能接入 MCP 尚未核实；在验证前按弱能力处理，不自动修改 `data/ai/AGENTS.md` 或任何笔记。

## 后续适配原则

- 先验证宿主能力，再声明能力等级。
- 适配器只做接入层；不为了适配某个宿主的限制而把规则复制到宿主。
- 无法提供写门禁的 agent 只承诺入口与读取，写入依赖语言层确认；在能力声明中明确标注。
