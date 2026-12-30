# 读取路径与写入授权

> 入口：[docs/README.md](README.md) · dsh 插件实现细节见 [dsh-plugin.md](dsh-plugin.md)

## 读取路径（渐进展开）

1. 入口只有静态薄钩子（dsh 由 `systemPrompt.section()` 注入），不包含规则正文。
2. 命中触发语或 agent 判断需要浑仪时，先确保 MCP 工具已加载（on-demand 模式调用 `mcp__mempalace__load_tools`），再读 `hunyi/core`。
3. 按 `core` 索引只读所需的最小条目：例如“查工具”读 `hunyi/tools`，“周回顾”读 `hunyi/review` 与最近 `hunyi/log`。
4. 不要求每次会话无条件拉取 MemPalace；入口钩子常驻，但内容读取由触发驱动，避免每轮多一次工具调用和 token 消耗。

## 写入分级

| 级别 | 范围 | 授权方式 | 例子 |
| --- | --- | --- | --- |
| L0 只读 | 查询、检索、列目录、读抽屉、读知识图谱 | 自由 | `search`、`get_drawer`、`kg_query` |
| L1 机械追加 | 插件自动写本地审计 JSONL、时间戳、工具调用元数据 | 可预授权自动写，必须留痕，不记对话正文 | 每次 MemPalace 工具调用记录 |
| L2 语义写入 | 新建/更新项目、状态流转、工具登记、回顾结论、修改 `core` / `skills` / `principles` | 预览变更 + 用户明确确认；同类写入尽量合并为一次确认 | 新增项目、更新下一步、写入周回顾 |
| L3 破坏性写入 | 删除、覆盖、归档、批量替换、改写已有原则 | 逐次明确确认；默认不自动重试；失败或状态不明先读回 | 删除抽屉、覆盖原则条目 |

## 写入流程

所有语义与破坏性写入遵循同一流程：

1. 先读目标现状。
2. 生成预览：目标 key、变更点、影响范围；同类变更尽量合并为一次预览。
3. 得到用户明确确认后才执行。
4. 提交后读回验证。
5. 失败或结果不明时不得自动重试，先读回确认状态。

补充规则：

- 门禁覆盖整个 MemPalace，不只 `hunyi/*`；任何非只读的 MemPalace 工具调用都按语义/破坏性写入对待。
- 不自动修改 `AGENTS.md`、思源内容、MemPalace 语义数据；`setup` / `init` / `doctor apply` 也只在确认后执行，并附回滚清单。
- 未知或新出现的写入工具默认要求确认；无法确认时拒绝，不猜测。

## dsh 写门禁要点

- 监听 `tools/pre-execute` waterfall，匹配 `mcp__mempalace__*`。
- 只读白名单从 hub 实际工具清单生成，不手写死名单；`load_tools` 视为只读。
- 白名单之外的调用返回 `{ kind: 'ask', reason }`，并说明工具名与写入对象。
- 未识别的新工具默认 `ask`；没有审批服务时走 `deny`；需要不可绕过的同步拒绝时使用 `ctx.tools.guard()`。
- 同一批写入尽量合并为一次确认，减少弹窗；不因 `ask` 自动重试或跳过确认。
- 白名单加载失败时写操作 fail-closed，只读操作不受影响。

## 本地审计

- 默认路径：`$DSH_HOME/hunyi/logs/YYYY-MM.jsonl`，按月文件追加，不自动删除旧文件。
- 只记元数据：时间、agent、session、工具名、读写类别、门禁决定、结果、耗时、目标 key；不记参数正文、对话内容、个人信息。
- 通过 `tools/result` 做不可变的最终观察，记录成功/失败/被拒。
- 日志写失败要显式报错并进入 `doctor` 告警，不静默吞掉。
- 周回顾时从本地 JSONL 提炼摘要，生成 `hunyi/log` 候选条目；经确认后批量写入 MemPalace。原始 JSONL 保留在本机，供回溯。

示例元数据行（不含参数正文）：

~~~json
{
  "ts": "2026-01-01T00:00:00Z",
  "agent": "dsh",
  "session": "session-id",
  "tool": "mcp__mempalace__example_tool",
  "kind": "write",
  "decision": "ask",
  "result": "confirmed",
  "target": "hunyi/projects",
  "duration_ms": 120
}
~~~

## 失败与降级

- hub 不可用：读取失败时向用户简短说明“浑仪暂时不可用”，不阻塞宿主主流程；写门禁继续 fail-closed。
- MCP 断开：重连后台进行，`doctor` 显示状态；插件不因连接失败阻止 dsh 启动。
- 宿主升级导致钩子/事件签名变化：`doctor` 报告差异，不自动打补丁。
