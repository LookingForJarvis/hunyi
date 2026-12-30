# 触发、能力与自我进化

> 入口：[docs/README.md](README.md)

## 显式触发

使用显式口令，不做隐式唤醒或实时监控；OpenCode 通过 `hunyi setup opencode` 安装的 `/hunyi` 斜杠命令做入口路由：

| 口令 | 行为 | 读取范围 | 写入（均需确认） |
| --- | --- | --- | --- |
| 新建项目 | 先命名，再建条目；提醒检查与立项相关原则 | `core`、相关 `skills`、`principles`、`projects` | `projects` 新项目 |
| 更新项目 | 更新状态、下一步、卡点；保留全生命周期记录 | `projects`、`principles`、相关 `log` | `projects` 更新 + 可选日志摘要 |
| 周回顾 | 汇总本地审计、项目状态、待归位事项；提出该不该立项目 | 本地 JSONL、`projects`、`principles`、`tools`、`review` | `review` + 批量 `log` |
| 给建议 | 只读进行中项目 + 最近日志，给流程/难点/聚焦建议 | 限定范围，不扫全库 | 默认不写；要写先确认 |
| 浑仪帮助 | 列出能力与用法示例（`hunyi help examples`） | `core` + help 定义 | 不写 |
| 浑仪升级 | 证据驱动改进提案；`upgrade apply` 逐项确认应用 | 审计元数据、`principles`、`projects`、`tools`、`log`、`review` | 提案写 `review`；应用白名单条目需逐项确认 |

## 共享 skill

| Skill | 管什么 | 边界 |
| --- | --- | --- |
| `personal-toolbox` | 工具管理：有哪些工具、怎么调、什么状态；维护个人使用偏好、持续改进工具使用方式与规则、管理升级更新；思源笔记本身作为工具（总体原则《思源笔记框架》），本地软件/CLI/MCP/SiYuan 插件/Agent Skill/在线服务/模型 API 同表并列 | 运行时 SSOT 为 `hunyi/tools`；所有工具在思源固定目录 `/概念笔记(N)/工具` 按分类维护人类可读文档；每次更新工具管理后必须运行 `hunyi sync siyuan --only tools` 回写文档与总览 |
| `project-agenda` | 动态项目与待办流：项目、任务、卡点、下一步、回顾；旧稿 `todo-palace` 作为历史别名 | 只管项目/事，不维护工具表；需要选工具时引用 `personal-toolbox` |
| 回顾/建议/帮助 | 周回顾、限定范围给建议、man 风格示例 | 默认只读，写入需确认 |
| `hunyi-upgrade` | 高阶自我进化：从日志、回顾、素材与公开技术资料提炼改进提案；`--json` 证据 → `--proposals` 提案 → `apply` 逐项确认 | 默认只提案写 `hunyi/review`；应用限白名单 `hunyi/*` key，逐项确认、备份、读回；不自动改规则/思源/配置 |
| 看板/定时（CLI） | `hunyi dashboard` 只读渲染 HTML（可配大模型总结与耗时）；`hunyi schedule` 用 macOS LaunchAgent 定时 review/dashboard | 不写回 MemPalace 语义数据；定时 review 只写确定性审计摘要，不自动写结论 |

- 共享 skill 定义存放在 `hunyi/skills/<name>`，由各 agent 按需加载；插件与入口只留指针。
- `personal-toolbox` 与 `project-agenda` 不合并：工具是静态能力面，项目/待办是动态流；合并会让查工具时加载待办流程、推进待办时加载工具表，互相稀释。
- 两者用引用交叉：`personal-toolbox` 知道 `project-agenda` 的存在；`project-agenda` 需要工具细节时按 `personal-toolbox` 索引查。

## 偏离提醒

只在三个固定复查点提醒：

1. 新建项目
2. 项目更新
3. 周回顾

规则：

- 每个复查点最多提醒一次。
- 只针对当前动作相关的原则偏离信号。
- 不监听 `agent/pre-step`，不做实时监控，不在每轮对话里主动提醒。
- 给建议时只在用户询问范围内引用原则，不主动打断。

## 自我进化（`hunyi-upgrade`）

- **输入**：本地审计（dsh 实时 JSONL + OpenCode/思源本地会话元数据按需导入）与回顾摘要、项目/工具状态、思源中的思想方法素材、公开的最新技术资料（只取公开信息，不外发个人信息）。
- **产出**：对原则、规则、工作流、项目跟踪方式的改进提案，必须带来源依据、差异预览与风险；agent 可用 `hunyi upgrade --json` 获取证据，生成结构化 proposals JSON 后交给 `hunyi upgrade --proposals <file>`。
- **写入**：默认只把提案写入 `hunyi/review`；用户逐项确认后才用 `hunyi upgrade apply <file> --id <id>` 应用带 `apply.key/apply.content` 的提案（白名单 `hunyi/*` key，自动备份、读回并在 `hunyi/review` 追加应用记录）；不自动修改规则，不自动改思源/配置。
- **边界**：浑仪先独立跑起来；更高层的编排/人格 agent 是未来平级客户端，不是浑仪上层，不合并立项。

## 只读体检与对账

- `hunyi tools check`：检查 `hunyi/tools` 必填字段、运维盲区（初始化/自检/恢复待补）、文档是否位于 `/概念笔记(N)/工具` 镜像目录、工程位置是否存在；`tools list` 按类别/状态查询。不执行自检命令。
- `hunyi projects check`：统计进行中数量（建议 ≤3）、缺下一步/卡点/陈旧项目，并给出确定性聚焦建议；`projects list` 按状态查询。
- `hunyi principles check --checkpoint <新建项目|项目更新|周回顾>`：只读筛选适用于当前复查点的原则与偏离信号；待校准信号仅供参考。
- `hunyi doctor --apply`：对 doctor 发现的受管适配器漂移，经预览确认后修复并更新本地适配器清单（备份/读回/回执）；宿主版本变化只报告差异，不自动打补丁。
