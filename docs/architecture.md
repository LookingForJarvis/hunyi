# 定位与总体架构

> 入口：[docs/README.md](README.md)

## 一句话定位

浑仪是本地跨 agent 的**规则与项目治理层**：管工具、管项目、给建议，不抢主流程、不烧 token；不是 agent 本体，也不是第二个记忆库。

## 设计总纲

1. **语言负责开放判断，程序守住确定不变量**：需要情境判断的交给语言层；可机械判定、重复出现的不变量下沉为插件、门禁或检查器。理想链路：LLM 提议 → 内核校验 → 用户确认 → MemPalace 记录。
2. **状态锚定单一事实源**：规则、原则、项目、工具、日志、回顾只在 MemPalace 维护一份；其他位置只做指针、索引或只读展示。
3. **写入分级授权**：越接近不可逆、越涉及语义，确认级别越高；能用预览说清就不靠口头保证。
4. **规则渐进式展开**：入口只给指针；命中触发后再读 `hunyi/core` 的索引，按需读取具体 skill 或数据；严禁把全部规则一次塞进上下文。
5. **最小高信号 token 集**：入口钩子、索引、skill 定义都要短；可 on-demand 加载的 MCP 工具不常驻 schema。
6. **简单高效，聚焦领域**：浑仪管工具、项目、建议、规则演进；不做通用记忆引擎，不接管 dsh 的规划/执行角色权限，不做实时提醒器。
7. **可追溯与诚实降级**：原则能回溯到素材原文，规则变更能回溯到确认记录；agent 做不到的强制力如实标注，不假装所有 agent 同等可控。
8. **先问具体问题再行动**：行动前把问题收敛到可解题空间，不靠暴力烧 token 试错，也不乱问无关问题。

## 统一术语

| 术语 | 含义 | 位置/边界 |
| --- | --- | --- |
| 浑仪（Hunyi） | 跨 agent 的规则与项目治理层，不是 agent 本体，也不是第二个记忆库 | 逻辑整体 |
| 共享内核 | `hunyi/*` 规则、原则、状态 + 统一读写约定 + 共享 skill 定义 | MemPalace |
| 主载体/总装配器 | `dsh-hunyi` 插件：注入指针、连接 MCP、写门禁、审计、`setup/init/doctor/...` 全套管理命令 | dsh |
| 薄适配器 | 各 agent 的入口钩子、MCP 配置、可选门禁；只做接入，不复制规则 | 宿主侧 |
| 唯一事实源（SSOT） | 运行时的规则与状态只以 MemPalace `hunyi/*` 为准 | MemPalace |
| 思源笔记 | 人类笔记与素材源：原则原文、旧版工具表、设计讨论；`/概念笔记(N)/工具` 由用户确认后的 `sync siyuan --only tools` 回写受管工具文档与总览 | 除受管工具文档/总览外不自动写 |
| 本地审计日志 | 插件自动追加的 JSONL 元数据日志，是回顾的原始依据 | 本机文件 |
| 运行日志 | 周回顾时从本地审计提炼、经确认后写入 MemPalace 的摘要 | `hunyi/log` |
| `personal-toolbox` | 静态能力面：工具有哪些、怎么调、什么状态 | 共享 skill |
| `project-agenda` | 动态项目与待办流：项目、任务、卡点、下一步、回顾 | 共享 skill；旧稿 `todo-palace` 作为历史别名 |

## 总体架构

~~~text
┌──────────────── L3 管理层 ────────────────┐
│ hunyi CLI：install/init/setup/sync/review │
│ tools/projects/principles/audit/upgrade   │
│ dashboard/schedule/doctor/help            │
│ dsh-hunyi 插件（主载体与总装配器）        │
└──────────────────┬────────────────────────┘
                   │
┌──────────────── L2 适配层 ────────────────┐
│ dsh：inject + mcp + gate + audit（强）    │
│ OpenCode：inject + mcp + gate + audit     │
│   （permissions 门禁 + 本地会话按需导入） │
│ 思源智能体：inject + mcp + gate + audit   │
│   （approvalPolicy 门禁 + 本地会话导入）  │
└──────────────────┬────────────────────────┘
                   │ MCP streamable-http：127.0.0.1:8765/mcp
┌──────────────── L1 共享内核 ──────────────┐
│ MemPalace：wing_hunyi / hunyi/*（SSOT）   │
│ 规则 · skill 定义 · 原则 · 工具 · 项目 ·   │
│ 日志 · 回顾                               │
└───────────────────────────────────────────┘
~~~

- **L1 共享层**：继续使用现有 MemPalace HTTP hub，不新增第二套记忆；所有 agent 读同一份 `hunyi/*`。MCP 只是共享服务层，不承担强制注入或写门禁。单写者约束：仅一个 HTTP hub，禁止额外 stdio 写者。Hub 默认只允许本机 loopback；远程连接必须显式启用、HTTPS、认证并绑定服务身份（`healthz` + MCP `initialize` 的 `serverInfo.name`）；不把工具注解当作授权事实。
- **L2 接入层**：每个 agent 一个薄适配器，按能力声明 `inject`（入口注入）、`mcp`（能连 MemPalace）、`gate`（写入拦截）、`audit`（自动留痕；OpenCode/思源为本地会话元数据按需导入，非实时钩子）。
- **L3 管理层**：插件内提供 `bin/hunyi` 管理工具，维护本地适配器清单（`$DSH_HOME/hunyi/adapters.json`：agent、版本、路径、能力）；`doctor` 只读自检，`doctor --apply` 经确认修复受管适配器并保留备份/回执/清单，`doctor --probe` 输出新会话验证用例。另有 `tools/projects/principles check|list` 只读体检与 `upgrade apply` 逐项确认应用。

## 边界三条

- MemPalace 只管“记忆与规则”，不负责规划/执行角色权限；那是 dsh profile / preset / 权限层的事。
- 思源是素材与人类阅读界面；除用户明确确认的写操作（含 `sync siyuan --only tools` 回写受管工具文档/总览）外，运行时不自动修改思源内容。
- 本方案不承诺“所有 agent 行为完全一致”；只承诺共享同一事实源与协议，并按宿主能力提供不同强度的保证。

相关阅读：[数据模型](data-model.md)、[写入与授权](write-policy.md)、[适配器](adapters.md)。
