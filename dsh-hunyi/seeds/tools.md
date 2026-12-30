# 浑仪 · 工具注册表（hunyi/tools）

> 逻辑 key：`hunyi/tools` · v0.2

> 运行时工具事实源（SSOT）。AI 工具、Skill、MCP 与本地工具同表并列；所有工具在思源笔记维护一份文档，AI 工具与本地工具归一到思源 `/概念笔记(N)/工具` 目录下分类存放、渐进式展开。
> **思源笔记本身也是一个工具**：总体指导原则为《思源笔记框架》（`/主题知识(K)/工作流与信息流/流程库/思源笔记框架`），渐进式展开供 AI 查阅；浑仪规则以此为定义基础。思源负责人类阅读与素材沉淀，运行时规则与状态以 MemPalace 为准。

## 字段
| 字段 | 说明 |
| --- | --- |
| 名称 | 工具全名，唯一 |
| 类别 | 本地软件 / 命令行 / MCP 服务 / SiYuan 插件 / Agent Skill / 在线服务 / 模型与 API |
| 用途 | 一句话说明它替用户干什么 |
| 调用方式 | 命令、MCP 工具名、skill 名、网址、快捷键等 |
| 状态 | 在用 / 闲置 / 已弃用 / 待评估 |
| 替代品 | 有更优选时指向它 |
| 链接 | 官网 / 仓库 / 下载地址 |
| 文档 | 思源工具文档路径或 MemPalace 条目（渐进式展开入口） |
| 初始化 | 能被直接执行的装/配步骤；写不出来标“待补” |
| 自检 | 一条能判定真假的动作（命令、进程、curl、版本号） |
| 恢复 | 坏了怎么办；只写验证过的步骤 |
| 个人偏好 | 个人使用习惯、约定与踩坑提醒 |
| 升级 | 升级渠道、升级步骤与注意事项 |
| 备注 | 坑、授权、费用、踩过的雷 |

## 工具

### 思源笔记
- 名称：思源笔记
- 类别：本地软件
- 用途：本地知识管理与素材沉淀；人类阅读界面与思源侧边智能体入口
- 调用方式：桌面端；侧边智能体；MCP（见思源笔记 MCP 使用说明）
- 状态：在用
- 链接：https://b3log.org/siyuan/download.html
- 文档：/概念笔记(N)/工具/云服务/思源笔记
- 初始化：安装思源笔记桌面端并打开工作空间；需要同步时购买同步版本 + 配置 Cloudflare R2 存储
- 自检：思源内核 `/api/system/version` 返回版本，且工作空间可打开
- 恢复：重装后打开原工作空间；同步异常先检查同步版本与 Cloudflare R2 配置
- 个人偏好：知识沉淀与人类阅读优先放思源；AI 通过思源智能体或 MCP 读取，运行时不自动改思源内容
- 升级：随思源桌面端升级；升级后复测内核 API、MCP 与侧边智能体
- 备注：总体指导原则见《思源笔记框架》（/主题知识(K)/工作流与信息流/流程库/思源笔记框架），渐进式展开供 AI 查阅；运行规则以 MemPalace `hunyi/*` 为准
- 来源：设计 /项目/浑仪 · 项目agent 构建/personal-toolbox + 思源 /概念笔记(N)/工具/云服务/思源笔记

### OpenCode
- 名称：OpenCode
- 类别：命令行
- 用途：AI 编码 agent；通过 MemPalace MCP 接入浑仪规则、写门禁与 `/hunyi` 斜杠命令
- 调用方式：`opencode` 命令行 / 桌面端；`/hunyi` 斜杠命令
- 状态：在用
- 链接：https://opencode.ai
- 文档：/项目/工具与技能/AI 工具/Opencode
- 初始化：安装 OpenCode 后运行 `hunyi setup opencode`（托管块 + MCP + permissions 写门禁 + `/hunyi` 命令）
- 自检：`hunyi doctor` 中 opencode 适配器 active；`~/.config/opencode/commands/hunyi.md` 存在
- 恢复：重新运行 `hunyi setup opencode`；必要时 `--remove` 后重新安装
- 个人偏好：配置统一放在 `~/.config/opencode/`；权限规则只由 `setup opencode` 管受管部分
- 升级：升级 OpenCode 后运行 `hunyi doctor` 检查适配器与写门禁是否漂移
- 备注：浑仪能力声明 `inject + mcp + gate + audit`（审计为本地会话库元数据按需导入，非实时钩子）
- 来源：设计 /项目/浑仪 · 项目agent 构建/personal-toolbox

### dsh（DeepSeek Harness）
- 名称：dsh（DeepSeek Harness）
- 类别：本地软件
- 用途：桌面端 AI 宿主；浑仪 `dsh-hunyi` 插件的主载体与总装配器
- 调用方式：`dsh` 命令行 / 桌面端；`dsh plugin --profile desktop add ./dsh-hunyi`
- 状态：在用
- 文档：/项目/工具与技能/AI 工具/deepseek harness
- 初始化：安装 DeepSeek Harness 并用 dsh 标准命令安装 `dsh-hunyi` 插件
- 自检：`dsh -V` 可返回版本；`hunyi doctor --profile desktop` 正常
- 恢复：重新安装插件并重启桌面端；hub 离线不会阻止启动，按 doctor 建议排查
- 个人偏好：桌面端使用 `desktop` profile；隔离验证用独立 profile
- 升级：升级桌面端后运行 `hunyi doctor` 检查 dsh 版本与插件配置是否漂移
- 备注：插件提供入口指针、MemPalace MCP、写门禁与本地 JSONL 审计
- 来源：设计 /项目/浑仪 · 项目agent 构建/personal-toolbox

### MemPalace
- 名称：MemPalace
- 类别：MCP 服务
- 用途：本地长期记忆与浑仪运行时唯一事实源（`wing_hunyi`）
- 调用方式：MCP streamable-http `http://127.0.0.1:8765/mcp`；本机 `mempalace` CLI
- 状态：在用
- 链接：https://github.com/MemPalace/mempalace
- 文档：/项目/工具与技能/agent & 技能/本地思维宫殿使用手册（MemPalace）
- 初始化：`uv tool install mempalace`；由本机 launchd/LaunchAgent 托管单写者 hub（`mempalace serve --host 127.0.0.1 --port 8765`）
- 自检：`curl http://127.0.0.1:8765/healthz` 返回 `ok`
- 恢复：hub 异常时重启本机 hub 的 LaunchAgent；禁止另起第二个 stdio 写者
- 个人偏好：所有客户端统一连接本机 HTTP hub；palace 与 KG 只由单写者维护
- 升级：升级 `mempalace` 后重启 hub 并运行 `hunyi doctor` 检查工具清单与白名单版本
- 备注：浑仪 SSOT；dsh 通过插件连接，OpenCode/思源通过薄适配器接入
- 来源：设计 /项目/浑仪 · 项目agent 构建/personal-toolbox

### personal-toolbox
- 名称：personal-toolbox
- 类别：Agent Skill
- 用途：管理个人所有工具：查询、登记、对账、偏好、升级与运维，并引用思源工具文档渐进式展开
- 调用方式：`hunyi/skills/personal-toolbox`；触发“查工具 / 登记工具 / 工具维护 / 工具升级”
- 状态：在用
- 文档：MemPalace `hunyi/skills/personal-toolbox`；设计 /项目/浑仪 · 项目agent 构建/personal-toolbox
- 初始化：`hunyi init` 只补缺失种子
- 自检：读取 `hunyi/skills/personal-toolbox` 与 `hunyi/tools` 可返回工具清单
- 恢复：`hunyi init --yes` 补齐缺失种子（不覆盖已有）
- 个人偏好：运行时读 `hunyi/tools`；人工阅读与详细文档看思源 `/概念笔记(N)/工具`
- 升级：更新 `dsh-hunyi/seeds/skills-personal-toolbox.md` 后用 `hunyi upgrade apply` 逐项确认更新
- 备注：浑仪共享 skill；不自动修改思源
- 来源：设计 /项目/浑仪 · 项目agent 构建/personal-toolbox

### project-agenda
- 名称：project-agenda
- 类别：Agent Skill
- 用途：项目与待办流跟踪：新建、更新、周回顾、给建议
- 调用方式：`hunyi/skills/project-agenda`；触发“新建项目 / 更新项目 / 周回顾 / 给建议”
- 状态：在用
- 文档：MemPalace `hunyi/skills/project-agenda`
- 初始化：`hunyi init` 只补缺失种子
- 自检：读取 `hunyi/skills/project-agenda` 与 `hunyi/projects` 可返回项目状态
- 恢复：`hunyi init --yes` 补齐缺失种子（不覆盖已有）
- 个人偏好：项目名一名到底；完成/归档用状态表达，不删记录
- 升级：更新 seed 后经确认写入 MemPalace
- 备注：浑仪共享 skill；与 personal-toolbox 交叉引用
- 来源：设计 /项目/浑仪 · 项目agent 构建/personal-toolbox

### hunyi-upgrade
- 名称：hunyi-upgrade
- 类别：Agent Skill
- 用途：证据驱动的自我进化：输出证据、生成提案、逐项确认应用
- 调用方式：`hunyi/skills/hunyi-upgrade`；触发“浑仪升级 / 升级提案”；CLI `hunyi upgrade`
- 状态：在用
- 文档：MemPalace `hunyi/skills/hunyi-upgrade`
- 初始化：`hunyi init` 只补缺失种子
- 自检：`hunyi upgrade --json --days 30` 可输出证据与提案 JSON
- 恢复：`hunyi init --yes` 补齐缺失种子（不覆盖已有）
- 个人偏好：默认只提案；应用必须逐项确认、备份并读回
- 升级：更新 seed 后经确认写入 MemPalace
- 备注：浑仪共享 skill；不自动修改 core/skills/principles 或配置
- 来源：设计 /项目/浑仪 · 项目agent 构建/personal-toolbox
