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
- 不自动修改 `AGENTS.md`、思源内容、MemPalace 语义数据；`setup` / `init` / `doctor apply` / `sync siyuan` 也只在确认后执行，并附备份/回滚清单与回执。工具管理的例外：`sync siyuan --only tools` 经确认后把 `hunyi/tools` 回写为思源固定目录 `/概念笔记(N)/工具` 的受管工具文档与根文档《工具》总览（内容哈希、备份、读回）；其余思源笔记仍只读。
- 识别来源结果为空或数量骤降时，默认拒绝自动移除受管条目；只有用户显式确认（`--allow-shrink` 或逐项确认）才允许。
- 偏离提醒只在三个固定复查点触发（新建项目、项目更新、周回顾），每次最多一次；给建议只在用户询问范围内引用原则，不主动打断；待校准的偏离信号仅供参考。
- 未知或新出现的写入工具默认要求确认；无法确认时拒绝，不猜测。

## dsh 写门禁要点

- 监听 `tools/pre-execute` waterfall，匹配 `mcp__mempalace__*`。
- 只读白名单从 hub 实际工具清单生成，不手写死名单；`load_tools` 视为只读。注解只是提示而非授权事实：同名工具注解冲突时整份白名单拒绝更新（`WHITELIST_CONFLICT`），注解缺失或未声明 `readOnlyHint: true` 的工具归入写入；关键写工具按名称动词静态强制归 write，且与只读集合不重叠；分类时写入集合优先于只读集合。
- 刷新失败保留 last-known-good 缓存；从未加载成功或超过最大 stale 时间后 fail-closed（未知写入处理），由审批通道决定是否放行。
- Hub 信任边界：默认只允许本机 loopback；远程 Hub 必须显式启用（`hub.allowRemote` / `HUNYI_ALLOW_REMOTE_HUB=1`）、使用 HTTPS 并提供认证令牌（`hub.token` / `HUNYI_HUB_TOKEN`）。健康检查校验 `healthz` 内容，并通过 MCP `initialize` 验证 `serverInfo.name`（`mempalace`）；后续 MCP 请求携带协商后的 `MCP-Protocol-Version`。
- 适配器静态权限（OpenCode permissions / 思源 approvalPolicy）由 hub 工具策略生成；setup 确认后、写入前重读策略并比对指纹，变化即中止；策略指纹写入适配器状态，`doctor` 发现指纹不一致时报告 `stale`。
- 白名单之外的调用返回 `{ kind: 'ask', reason }`，并说明工具名与写入对象。
- 未识别的新工具默认 `ask`；没有审批服务时应拒绝（`createGate` 支持 `approvalAvailable: false` 时直接 `deny`；dsh 桌面端由宿主审批通道把 `ask` 转为拒绝，真实拒绝路径待人工验收）；需要不可绕过的同步拒绝时使用 `ctx.tools.guard()`。
- 同一批写入尽量合并为一次确认，减少弹窗；不因 `ask` 自动重试或跳过确认。
- 白名单加载失败或从未成功加载时，除 `load_tools` 外全部按 fail-closed 处理（未知写入）；`load_tools` 始终只读。
- 调用追踪状态过期或超过容量上限被清理时，补写 `result: incomplete` 审计（`TRACKER_EXPIRED` / `TRACKER_EVICTED`）并告警，不静默丢弃未完成写操作。

## 本地审计

- 默认路径：`$DSH_HOME/hunyi/logs/YYYY-MM.jsonl`，按月文件追加，不自动删除旧文件。
- 只记元数据：时间、agent、session、工具名、读写类别、门禁决定、结果、耗时、目标 key；不记参数正文、对话内容、个人信息。
- 通过 `tools/result` 做不可变的最终观察，记录成功/失败/被拒。
- 日志写失败要显式报错并进入 `doctor` 告警，不静默吞掉：写入 `$DSH_HOME/hunyi/state/audit-error.json` marker，下一次成功写入自动清除；`doctor` 检查 marker、当月文件可写性与最后一条是否含非元数据字段。
- 本地审计目录解析优先级：显式 `--audit-dir` > 环境变量 `HUNYI_AUDIT_DIR` > 插件配置 `audit.dir` > 默认 `$DSH_HOME/hunyi/logs`；`review` / `upgrade` / `audit import` / `doctor` 共用同一解析逻辑。
- 外部会话元数据导入（`audit import`）在跨进程文件锁内重读已有 `entryId`、去重并追加，锁释放/过期清理校验 inode，避免并发重复记录；`review` 摘要统计 `incomplete` 次数。
- 周回顾时从本地 JSONL 提炼摘要，生成 `hunyi/log` 候选条目；经确认后批量写入 MemPalace。原始 JSONL 保留在本机，供回溯。

示例元数据行（不含参数正文）：

~~~json
{
  "ts": "2026-01-01T00:00:00.000Z",
  "agent": "dsh",
  "session": "session-id",
  "tool": "mcp__mempalace__mempalace_update_drawer",
  "kind": "write",
  "gate": "ask",
  "policy": "write",
  "result": "ok",
  "durationMs": 120,
  "target": "key:hunyi/projects"
}
~~~

## 失败与降级

- hub 不可用：读取失败时向用户简短说明“浑仪暂时不可用”，不阻塞宿主主流程；写门禁继续 fail-closed。
- MCP 断开：重连后台进行，`doctor` 显示状态；插件不因连接失败阻止 dsh 启动。
- 宿主升级导致钩子/事件签名变化：`doctor` 报告差异，不自动打补丁。
