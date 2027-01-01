# 浑仪（Hunyi）设计文档

> 状态：Draft，待评审。本目录是公开、脱敏版本的设计文档；个人工作区中的讨论与实例数据不随仓库发布。

浑仪是运行在本地多个 agent 之间的**规则与项目治理层**：以 **MemPalace 为唯一事实源（SSOT）**，以 **dsh 插件为主载体与总装配器**，其他 agent 通过**薄适配器**接入。

## 怎么读（给 AI 和人类）

先读本页，再按任务只读需要的文件；不要一次把全部文档塞进上下文。

| 你想了解 | 读这个 |
| --- | --- |
| 定位、总纲、术语、总体架构 | [architecture.md](architecture.md) |
| MemPalace 数据模型、`hunyi/*` 与存储约定 | [data-model.md](data-model.md) |
| 读取路径、写入分级、审计与权限 | [write-policy.md](write-policy.md) |
| dsh 插件：入口指针、MCP、写门禁、doctor | [dsh-plugin.md](dsh-plugin.md) |
| OpenCode、思源与其他 agent 适配 | [adapters.md](adapters.md) |
| 适配器工程手册（从 dsh/OpenCode/SiYuan 实践固化） | [adapter-playbook.md](adapter-playbook.md) |
| 触发口令、能力/skill、偏离提醒、自我进化 | [workflows.md](workflows.md) |
| v0.1 范围、验收、风险与待定项 | [v0.1.md](v0.1.md) |
| v0.2 安全加固与一致性修复（H-01～H-09） | [v0.2.md](v0.2.md) |

## 最小必要事实

- **SSOT**：运行时规则与状态只以 MemPalace `hunyi/*` 为准。
- **主载体**：dsh 插件负责注入指针、连接 MCP、写门禁、本地审计和管理命令；不放规则正文。
- **薄适配器**：各 agent 只留不超过 5 行的钩子；能强制的声明 `gate` / `audit`，不能的诚实降级。
- **渐进展开**：入口只有短指针；命中触发后才读 `hunyi/core` 及所需条目。
- **写入分级**：只读自由；机械追加留痕；语义写入预览 + 确认；破坏性写入逐次确认。
- **不自动改**：不自动修改 `AGENTS.md`、思源内容或 MemPalace 语义数据；所有写入均需预览、确认并保留备份/回执（工具管理的受管文档回写见 `write-policy.md`）。
- **单写者**：不内置第二套记忆，不启动第二个 MemPalace stdio 写者。

## 文档约定

- 本目录中的设计文档是公开可读版本；单个主题一个文件，入口页保持短小。
- 运行时规则正文不复制进代码或插件；以 MemPalace 中的规则条目为准。
- 文档中不包含个人信息、凭据、本地绝对路径或个人工作区链接。
