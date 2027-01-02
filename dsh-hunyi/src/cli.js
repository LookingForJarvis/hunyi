/**
 * hunyi 管理命令入口：help / install / init / doctor。
 */
import { readFileSync } from 'node:fs'
import { AdapterError, runSetupOpenCode } from './adapters.js'
import { AuditImportError, runAuditImport } from './audit-import.js'
import { runSetupSiyuan } from './siyuan.js'
import { runSyncSiyuan, SyncError } from './siyuan-sync.js'
import { ReviewError, runReview } from './review.js'
import { applyUpgradeProposals, runUpgrade } from './upgrade.js'
import { DashboardError, runDashboard } from './dashboard.js'
import { ScheduleError, installSchedule, removeSchedule, statusSchedule } from './schedule.js'
import { DEFAULT_PROFILE } from './paths.js'
import { formatDoctorReport, renderProbeCases, runDoctor } from './doctor.js'
import { runDoctorApply } from './doctor-apply.js'
import { ToolsError, runToolsCheck, runToolsList } from './tools-check.js'
import { ProjectsError, runProjectsCheck, runProjectsList } from './projects.js'
import { PrinciplesError, normalizeCheckpoint, runPrinciplesCheck, runPrinciplesList } from './principles.js'
import { SIYUAN_TOOL_CATEGORIES } from './siyuan-tools.js'
import { InitError, runInit } from './init.js'
import { InstallError, runInstall } from './install.js'

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return pkg.version || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const HELP_TEXT = `浑仪（hunyi）— 本地跨 agent 的规则与项目治理层

用法：
  hunyi help [command|examples]
  hunyi install [--profile <name>] [--yes] [--dry-run] [--hub-url <url>]
  hunyi init [--yes] [--dry-run] [--hub-url <url>]
  hunyi setup opencode [--yes] [--dry-run] [--remove]
  hunyi setup siyuan [--yes] [--dry-run] [--remove]
  hunyi sync siyuan [--only tools|projects|principles] [--yes] [--dry-run] [--hub-url <url>]
  hunyi review [--days <n>] [--conclusion <text>] [--yes] [--dry-run] [--hub-url <url>]
  hunyi upgrade [--days <n>] [--proposals <file>] [--json] [--yes] [--dry-run] [--hub-url <url>]
  hunyi upgrade apply <file> [--id <id>] [--yes] [--dry-run] [--hub-url <url>]
  hunyi dashboard [--output <file>] [--summary <file>] [--snapshot <file>] [--hub-url <url>]
  hunyi audit import [--source all|opencode|siyuan] [--days <n>]
  hunyi tools check|list [--json] [--category <类别>] [--status <状态>]
  hunyi projects check|list [--json] [--status <状态>]
  hunyi principles check|list [--checkpoint <新建项目|项目更新|周回顾>] [--json]
  hunyi schedule status|install|remove [--job review|dashboard] [--weekday <0-6>] [--hour <0-23>] [--minute <0-59>] [--yes] [--dry-run]
  hunyi doctor [--profile <name>] [--json] [--probe] [--apply] [--yes] [--dry-run] [--hub-url <url>] [--audit-dir <dir>]

选项：
  -p, --profile <name>  dsh profile 名称（install 默认 desktop；其他命令默认 ${DEFAULT_PROFILE}）
  -y, --yes             跳过确认直接执行（仅在你已明确接受预览内容时使用）
  --dry-run             只打印计划/预览，不做任何修改
  --remove              setup opencode / siyuan 时移除托管块与受管配置
  --only <kind>         sync siyuan 只识别 tools、projects 或 principles
  --tool-path <hpath>   sync siyuan 覆盖工具表来源路径（可重复）
  --project-dir <hpath> sync siyuan 覆盖项目目录（可重复）
  --principle-path <hpath> sync siyuan 覆盖原则笔记路径（可重复）
  --days <n>            review / upgrade / audit import 统计最近 n 天（默认 review 7，upgrade/audit 30）
  --conclusion <text>   review 时同时写入 hunyi/review 的周回顾结论
  --proposals <file>    upgrade 合并 agent/LLM 生成的结构化提案 JSON
  --id <id>             upgrade apply 只应用指定 id 的提案
  --output <file>       dashboard 输出 HTML 路径（默认 $DSH_HOME/hunyi/state/dashboard.html）
  --summary <file>      dashboard 显式指定大模型总结 JSON（默认自动读取 $DSH_HOME/hunyi/state/dashboard-summary.json）
  --no-summary          dashboard 忽略默认总结文件，只做程序渲染
  --snapshot <file>     dashboard 额外输出结构化状态快照 JSON（供大模型总结使用）
  --source <name>       audit import 指定来源：all / opencode / siyuan
  --job <name>          schedule 指定任务：review / dashboard（默认 review）
  --weekday/--hour/--minute  schedule 的每周执行时间（默认周日 20:00）
  --checkpoint <name>   principles check/list 复查点：新建项目 / 项目更新 / 周回顾
  --category <name>     tools list 按类别过滤
  --status <name>       tools/projects list 按状态过滤
  --json                doctor / upgrade / tools / projects / principles 输出结构化 JSON
  --probe               doctor 输出可粘贴到新会话的验证用例
  --apply               doctor 经确认后修复受管适配器并更新本地适配器清单
  --allow-shrink        sync siyuan 识别数量骤降/为空时确认允许移除受管条目（危险）
  --hub-url <url>       指定 hub 基地址（默认 http://127.0.0.1:8765；非 loopback 需显式启用远程策略）
  --audit-dir <dir>     doctor 检查的审计目录（默认 $DSH_HOME/hunyi/logs）
  -h, --help            显示帮助（hunyi help <command> 查看单命令示例）
  -V, --version         显示版本

install（从零一条命令安装）：
  1. 检查 dsh CLI；没有 MemPalace 时用 uv 自动安装（缺 uv 时尝试 Homebrew 安装 uv）
  2. 没有本机 MemPalace HTTP hub 时，启动单写者 hub（macOS 用 LaunchAgent，可开机自启）
  3. 用 dsh 标准命令安装插件：dsh plugin --profile desktop add <本插件包>
  4. 检查 wing_hunyi，只写入缺失的 hunyi/* 种子 key，不覆盖已有数据
  5. 运行 doctor 验证并写安装回执
  默认先显示完整计划并请求一次确认；--dry-run 只预览。

init（只补缺失种子）：
  要求 MemPalace hub 已就绪；读取 wing_hunyi 已有逻辑 key，只对缺失的
  hunyi/core、hunyi/skills/*、principles/tools/projects/log/review 写入种子，
  预览 → 确认 → 写入 → 读回校验；不覆盖已有语义数据。

setup opencode（薄适配 + 写门禁）：
  1. 在 OpenCode 全局 AGENTS.md 的 <!-- hunyi:begin --> / <!-- hunyi:end -->
     标记内写入 ≤5 行入口指针；不覆盖文件其他内容。
  2. 在 opencode.json / opencode.jsonc 中补齐/更新 mcp.servers.mempalace（remote，本机 hub），
     并在 permissions 末尾追加受管规则：mempalace_* → ask，按安全分类后的 hub 只读名单
     追加 allow（拒绝重复工具名/注解冲突、注解缺失归写入、关键写工具强制写入；
     JSONC 局部改写并保留其余注释）。
  3. 维护 ~/.config/opencode/commands/hunyi.md 的 /hunyi 斜杠命令（带托管标记）。
  4. 确认后、写入前重读 hub 工具策略，策略指纹变化则中止；指纹写入状态文件供 doctor 检测 stale。
  预览 → 确认 → 备份 → 写入 → 读回；--remove 移除托管块、受管 permissions、由 hunyi 添加的
  mcp.servers.mempalace 与 /hunyi 命令（已有冲突规则会拒绝写入，需先手工合并）。
  不改动 OpenCode 的其他 MCP、模型或密钥配置。

setup siyuan（思源智能体薄适配 + 写门禁）：
  通过思源内核 API（运行中的思源）配置：
  1. workspace/data/ai/AGENTS.md 的托管块（5 行入口指针，≤5 行）。
  2. ai.mcp.servers 登记 MemPalace HTTP MCP（trustToolAnnotations: false，不信任工具注解）。
  3. ai.agent.approvalPolicy：按安全分类后的 hub 只读名单设置只读工具 allow、写入工具 confirm。
  4. 确认后、写入前重读 hub 工具策略，指纹变化则中止；状态文件写入纳入事务，失败写失败回执。
  预览 → 确认 → 备份 → 写入 → 读回；--remove 移除托管块、MCP 与受管审批覆盖。

安全边界：
  - Hub 默认只允许本机 loopback；远程 hub 需 hub.allowRemote 或 HUNYI_ALLOW_REMOTE_HUB=1、
    https:// 地址，以及 hub.token 或 HUNYI_HUB_TOKEN（URL 不能内嵌凭据）。
  - 健康检查校验 healthz 内容与 MCP initialize 的 serverInfo.name（mempalace）；
    后续请求携带协商后的 MCP-Protocol-Version，404 会话失效时重新协商。
  - 只读白名单拒绝重复工具名与注解冲突，注解缺失归写入，关键写工具静态强制写入；
    写集合优先于只读集合，刷新失败保留 last-known-good，超过最大 stale 后 fail-closed。
  - 适配器策略指纹变化后 doctor 报告 stale；审计追踪器过期/溢出补写 incomplete 审计；
    audit import 在跨进程文件锁内去重追加。

sync siyuan（思源识别 + 工具文档回写 MemPalace）：
  - tools：读取固定路径的属性视图《个人工具总管》（/概念笔记(N)/归档/工具旧稿/个人工具总管），
    按字段识别 hunyi/tools 条目；随后把 hunyi/tools 回写到思源固定目录
    /概念笔记(N)/工具 的分类工具文档，并把根文档《工具》作为总览（内容哈希、备份、读回）。
    更新工具管理后必须运行本命令回写思源。
  - projects：读取固定项目目录（默认 /项目）的直接子文档，提取名称/状态/摘要/
    下一步/卡点/最近更新，写入 hunyi/projects。
  - principles：读取固定原则笔记（格言、为人处事的准则、个人素养与思维方法培养、
    笔记目录结构设计），提取原文/出处/可操作表述/偏离信号/复查点，写入 hunyi/principles。
  只替换带「来源：思源」的受管条目，保留手工条目；预览 → 确认 → 备份 → 写入 →
  读回；除浑仪管理的工具文档/总览外不改动思源其他笔记。支持 --dry-run、--yes、
  --only tools|projects|principles。来源可用 --tool-path / --project-dir /
  --principle-path 覆盖（可重复），也可在 $DSH_HOME/hunyi/state/sync-sources.json 中
  配置 toolRegistryPaths / projectDirs / principlePaths。

review（周回顾摘要）：
  读取本地 dsh 审计 JSONL（仅元数据）与 hunyi/projects 状态，汇总调用/门禁/
  结果/高频工具/写入目标/项目状态，预览后写入 hunyi/log 的周回顾摘要条目。
  可选 --conclusion "<结论>" 同时写入 hunyi/review；不读取对话正文。

upgrade（自我进化提案，只提案）：
  从本地审计与 hunyi/* 当前状态找出可验证的改进点，生成带来源、差异预览、
  风险的提案，确认后只写入 hunyi/review 的升级提案记录；不自动修改
  hunyi/core、skills、principles 或任何配置。

doctor（只读自检 + 可选 apply）：
  检查 dsh CLI 与版本、profile 中的插件安装、MCP 配置组合、hub 健康与连接策略/服务身份/单写者、
  只读白名单版本、本地审计目录与写入告警、OpenCode/思源适配与门禁（含策略指纹 stale）、
  适配器清单与能力。
  输出分为：正常 / 异常 / 盲区，并给出修复建议。默认只读。
  --probe 输出可粘贴到新会话的验证用例；--apply 预览并确认后修复受管适配器、
  保留备份/回执，并更新 $DSH_HOME/hunyi/adapters.json 的本地适配器清单。
  全部正常或只有盲区时退出码为 0；存在异常为 1；参数/执行错误为 2。

在 dsh 会话中的触发口令：
  新建项目 / 更新项目 / 周回顾 / 给建议 / 浑仪帮助 / 浑仪升级
  入口指针只有 5 行；规则正文在 MemPalace hunyi/*，按需读取。
  OpenCode 可直接用 /hunyi 斜杠命令（由 hunyi setup opencode 管理）。

使用示例：
  hunyi help examples                             查看完整使用示例
  hunyi sync siyuan --only principles --dry-run   只预览原则同步
  hunyi review --dry-run --days 7                 预览周回顾摘要
  hunyi audit import --days 30                    导入 OpenCode/思源本地会话元数据
  hunyi upgrade --json --days 30                  输出证据与提案 JSON
  hunyi upgrade --proposals proposals.json --yes  合并提案到 hunyi/review
  hunyi upgrade apply proposals.json --dry-run    预览逐项应用提案
  hunyi dashboard --snapshot state.json           生成看板与结构化快照
  hunyi schedule install --job review --dry-run   预览每周回顾定时任务
  hunyi doctor --probe                            输出新会话验证用例
`

const EXAMPLES_TEXT = `浑仪使用示例（full shots）

1. 安装与自检
   hunyi install --dry-run
   hunyi install
   hunyi doctor --profile desktop
   hunyi doctor --profile desktop --apply --dry-run   # 预览修复受管适配器与清单
   hunyi doctor --profile desktop --apply             # 确认后修复并写回执
   hunyi doctor --probe

2. 会话触发（dsh / OpenCode / 思源）
   新会话：
     - 触发口令：新建项目 / 更新项目 / 周回顾 / 给建议 / 浑仪帮助 / 浑仪升级
     - OpenCode 斜杠命令：/hunyi 帮助、/hunyi 周回顾、/hunyi 给建议
   预期：按需加载 MemPalace 工具 → 读取 hunyi/core → 按索引读取相关条目。

3. 新建项目
   对 agent 说：“新建项目：<名字>，理由是 <...>”
   agent 读取 hunyi/core + project-agenda + principles → 按原则检查 → 预览条目 → 确认后写入 hunyi/projects。

4. 更新项目
   对 agent 说：“更新项目：<名字>，下一步是 <...>，卡点是 <...>”
   agent 读取当前条目 → 预览变更 → 确认后写入；保留全生命周期记录。

5. 周回顾
   hunyi audit import --days 7          # 导入 OpenCode / 思源本地会话元数据
   hunyi review --dry-run --days 7      # 预览审计摘要 + 项目状态
   hunyi review --days 7                # 确认后写入 hunyi/log
   hunyi review --days 7 --conclusion "本周结论..."
   hunyi schedule install --job review  # macOS 每周自动运行 review
   会话内直接说：“周回顾”。

6. 给建议
   对 agent 说：“给建议：<当前问题>”
   agent 只读进行中项目 + 最近日志 + 相关原则，在询问范围内给建议，默认不写。

7. 工具维护
   hunyi tools check                           # 字段/运维盲区/文档镜像/工程位置
   hunyi tools list --category 本地软件 --status 在用
   hunyi sync siyuan --only tools --dry-run
   hunyi sync siyuan --only tools
   # 若识别来源异常为空/骤降，先核对 --dry-run 的待移除清单，确认后才加 --allow-shrink
   或对 agent 说：“查工具 / 登记工具”（personal-toolbox）。

8. 项目、原则与同步
   hunyi projects check                        # 进行中 ≤3、缺下一步/卡点/陈旧、聚焦建议
   hunyi projects list --status 进行中
   hunyi principles check --checkpoint 周回顾   # 新建项目 / 项目更新 / 周回顾
   hunyi sync siyuan --only principles --dry-run
   hunyi sync siyuan --only principles
   支持 --tool-path / --project-dir / --principle-path 覆盖来源，或在
   $DSH_HOME/hunyi/state/sync-sources.json 配置 toolRegistryPaths / projectDirs / principlePaths。

9. 自我进化（只提案 → 逐项确认应用）
   hunyi upgrade --json --days 30 > evidence.json
   # agent 或你根据证据生成 proposals.json（含 diff、风险、可选 apply.key/content）
   hunyi upgrade --proposals proposals.json
   hunyi upgrade apply proposals.json --dry-run
   hunyi upgrade apply proposals.json --id <proposal-id>

10. 看板（可选大模型总结）
    hunyi dashboard --snapshot $DSH_HOME/hunyi/state/dashboard-snapshot.json
    # 基于快照写 summary JSON（含 summaryDurationMs/summary/highlights/focus/risks）
    hunyi dashboard --summary summary.json   # 或保存到 $DSH_HOME/hunyi/state/dashboard-summary.json 自动读取
    # 打开 $DSH_HOME/hunyi/state/dashboard.html，可看到“看板加载时间 = 大模型总结 + 程序执行”

11. 定时任务（macOS LaunchAgent）
    hunyi schedule status
    hunyi schedule install --job dashboard --weekday 1 --hour 9 --dry-run
    hunyi schedule remove --job review

12. OpenCode / 思源适配
    hunyi setup opencode --dry-run
    hunyi setup opencode    # 托管块 + MCP + permissions 写门禁 + /hunyi 斜杠命令
    hunyi setup siyuan --dry-run
    hunyi setup siyuan      # 托管块 + MCP + approvalPolicy 写门禁
    # 配置为 JSONC 的 opencode.jsonc 会保留注释做局部改写；备份在 $DSH_HOME/hunyi/state/backups/
`

const COMMAND_HELP = {
  install: `用法：hunyi install [--profile <name>] [--yes] [--dry-run]\n从零安装：检查 dsh、安装/启动 MemPalace hub、安装 dsh-hunyi 插件、补齐缺失种子、运行 doctor。\n示例：hunyi install --dry-run / hunyi install`,
  init: `用法：hunyi init [--yes] [--dry-run] [--hub-url <url>]\n只补缺失的 hunyi/* 种子 key，不覆盖已有数据；预览 → 确认 → 写入 → 读回。`,
  setup: `用法：hunyi setup opencode|siyuan [--yes] [--dry-run] [--remove]\nOpenCode：托管块 + MCP + permissions 写门禁 + /hunyi 斜杠命令（支持 JSONC 局部改写）。\n思源：AGENTS.md 托管块 + ai.mcp.servers + approvalPolicy 写门禁。\n修改前备份，写入后读回校验；--remove 只移除托管部分。`,
  sync: `用法：hunyi sync siyuan [--only tools|projects|principles] [--dry-run] [--yes]\n可选 --tool-path / --project-dir / --principle-path 覆盖来源（可重复），或配置 $DSH_HOME/hunyi/state/sync-sources.json。\n只替换带“来源：思源”的受管条目，保留手工条目与已校准字段；tools 同步会把 hunyi/tools 回写到思源固定目录 /概念笔记(N)/工具（分类工具文档 + 工具总览），更新工具管理后必须运行。`,
  review: `用法：hunyi review [--days <n>] [--conclusion <text>] [--dry-run] [--yes]\n汇总本地审计 JSONL 元数据（含可选导入的 OpenCode/思源会话元数据）与项目状态，写入 hunyi/log；--conclusion 同时写 hunyi/review。`,
  upgrade: `用法：hunyi upgrade [--days <n>] [--proposals <file>] [--json] [--dry-run] [--yes]\n      hunyi upgrade apply <file> [--id <id>] [--dry-run] [--yes]\n生成/合并证据驱动提案写入 hunyi/review；--json 输出证据供 agent 生成更完整提案；apply 逐项确认应用带 apply.key/content 的提案（白名单 key、备份、读回）。`,
  dashboard: `用法：hunyi dashboard [--output <file>] [--snapshot <file>] [--summary <file>] [--no-summary]\n读取 hunyi/* 生成静态 HTML 看板。--snapshot 输出结构化状态；--summary 传入大模型总结 JSON（含 summaryDurationMs）；未指定时自动读取 $DSH_HOME/hunyi/state/dashboard-summary.json；页面显示“看板加载时间 = 大模型总结 + 程序执行”。`,
  audit: `用法：hunyi audit import [--source all|opencode|siyuan] [--days <n>]\n只读提取 OpenCode 会话库与思源智能体会话中的 MemPalace 工具调用元数据，幂等追加到本地审计 JSONL；不读取参数正文或对话。`,
  schedule: `用法：hunyi schedule status|install|remove [--job review|dashboard] [--weekday 0-6] [--hour 0-23] [--minute 0-59] [--days <n>] [--dry-run] [--yes]\nmacOS LaunchAgent 定时任务；默认 review 每周日 20:00 运行 hunyi review --yes --days 7。`,
  tools: `用法：hunyi tools check|list [--json] [--category <类别>] [--status <状态>]\n只读检查 hunyi/tools 字段完整度、运维盲区、文档镜像路径与工程位置；list 按类别/状态查看工具。不执行自检命令、不修改数据。`,
  projects: `用法：hunyi projects check|list [--json] [--status <状态>]\n只读查看 hunyi/projects 并输出项目健康（进行中 ≤3、下一步/卡点/陈旧项目）与确定性聚焦建议。`,
  principles: `用法：hunyi principles check|list --checkpoint <新建项目|项目更新|周回顾> [--json]\n只读读取 hunyi/principles，按三个固定复查点筛选相关原则与偏离信号；每个复查点最多提醒一次，待校准信号仅供参考。给建议不属于偏离提醒复查点，只在用户询问范围内引用原则。`,
  doctor: `用法：hunyi doctor [--profile <name>] [--json] [--probe] [--apply] [--yes] [--dry-run] [--hub-url <url>] [--audit-dir <dir>]\n只读自检 hub 连接策略/身份、单写者、插件、白名单、审计目录与写入告警、适配器（含 OpenCode/思源 gate、策略指纹 stale、斜杠命令、能力声明）。\n--probe 输出可粘贴新会话的验证用例；--apply 经确认后修复受管适配器并更新本地适配器清单（预览/确认/备份/读回/回执）。`,
  examples: EXAMPLES_TEXT,
  help: `用法：hunyi help [command|examples]\n查看全部帮助或单命令用法；hunyi help examples 列出完整使用示例。`,
}

function parseArgs(argv) {
  const opts = {
    command: 'help',
    commandSet: false,
    profile: undefined,
    json: false,
    yes: false,
    dryRun: false,
    remove: false,
    only: undefined,
    days: undefined,
    conclusion: undefined,
    toolPaths: [],
    projectDirs: [],
    principlePaths: [],
    output: undefined,
    summary: undefined,
    snapshot: undefined,
    source: undefined,
    proposalFile: undefined,
    proposalId: undefined,
    job: undefined,
    weekday: undefined,
    hour: undefined,
    minute: undefined,
    probe: false,
    apply: false,
    allowShrink: false,
    checkpoint: undefined,
    category: undefined,
    status: undefined,
    noSummary: false,
    extra: [],
    hubUrl: undefined,
    auditDir: undefined,
    help: false,
    version: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--version' || arg === '-V') {
      opts.version = true
    } else if (arg === '--json') {
      opts.json = true
    } else if (arg === '--yes' || arg === '-y') {
      opts.yes = true
    } else if (arg === '--dry-run') {
      opts.dryRun = true
    } else if (arg === '--remove') {
      opts.remove = true
    } else if (arg === '--only') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--only 需要 tools、projects 或 principles')
      if (!['tools', 'projects', 'principles'].includes(value)) throw new Error(`--only 只支持 tools、projects 或 principles（当前：${value}）`)
      opts.only = value
      i += 1
    } else if (arg === '--days') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-') || !/^\d+$/.test(value)) throw new Error('--days 需要一个 1–365 的整数')
      const n = Number(value)
      if (n < 1 || n > 365) throw new Error('--days 必须是 1–365 的整数')
      opts.days = n
      i += 1
    } else if (arg === '--weekday' || arg === '--hour' || arg === '--minute') {
      const value = argv[i + 1]
      const ranges = { weekday: [0, 6], hour: [0, 23], minute: [0, 59] }
      const [min, max] = ranges[arg.slice(2)]
      if (!value || value.startsWith('-') || !/^\d+$/.test(value)) throw new Error(`${arg} 需要一个 ${min}–${max} 的整数`)
      const n = Number(value)
      if (n < min || n > max) throw new Error(`${arg} 必须是 ${min}–${max} 的整数`)
      opts[arg.slice(2)] = n
      i += 1
    } else if (arg === '--proposals' || arg === '--proposal-file') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error(`${arg} 需要一个 JSON 文件路径`)
      opts.proposalFile = value
      i += 1
    } else if (arg === '--id') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--id 需要一个提案 id')
      opts.proposalId = value
      i += 1
    } else if (arg === '--source') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--source 需要 all、opencode 或 siyuan')
      if (!['all', 'opencode', 'siyuan'].includes(value)) throw new Error(`--source 只支持 all、opencode 或 siyuan（当前：${value}）`)
      opts.source = value
      i += 1
    } else if (arg === '--job') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--job 需要 review 或 dashboard')
      if (!['review', 'dashboard'].includes(value)) throw new Error(`--job 只支持 review 或 dashboard（当前：${value}）`)
      opts.job = value
      i += 1
    } else if (arg === '--summary' || arg === '--snapshot') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error(`${arg} 需要一个 JSON 文件路径`)
      opts[arg.slice(2)] = value
      i += 1
    } else if (arg === '--probe') {
      opts.probe = true
    } else if (arg === '--apply') {
      opts.apply = true
    } else if (arg === '--allow-shrink') {
      opts.allowShrink = true
    } else if (arg === '--checkpoint') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--checkpoint 需要 新建项目、项目更新 或 周回顾')
      const checkpoint = normalizeCheckpoint(value)
      if (!checkpoint) throw new Error(`--checkpoint 只支持 新建项目、项目更新 或 周回顾（当前：${value}）`)
      opts.checkpoint = checkpoint
      i += 1
    } else if (arg === '--category' || arg === '--status') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error(`${arg} 需要一个值`)
      opts[arg.slice(2)] = value
      i += 1
    } else if (arg === '--no-summary') {
      opts.noSummary = true
    } else if (arg === '--tool-path' || arg === '--project-dir' || arg === '--principle-path') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error(`${arg} 需要一个思源 hpath`)
      if (arg === '--tool-path') opts.toolPaths.push(value)
      else if (arg === '--project-dir') opts.projectDirs.push(value)
      else opts.principlePaths.push(value)
      i += 1
    } else if (arg === '--conclusion') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--conclusion 需要一段结论文本')
      opts.conclusion = value
      i += 1
    } else if (arg === '--output' || arg === '-o') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--output 需要一个文件路径')
      opts.output = value
      i += 1
    } else if (arg === '--profile' || arg === '-p') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error(`${arg} 需要一个 profile 名称`)
      opts.profile = value
      i += 1
    } else if (arg === '--hub-url') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--hub-url 需要一个 URL')
      opts.hubUrl = value
      i += 1
    } else if (arg === '--audit-dir') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) throw new Error('--audit-dir 需要一个目录路径')
      opts.auditDir = value
      i += 1
    } else if (arg.startsWith('-')) {
      throw new Error(`未知选项：${arg}`)
    } else if (!opts.commandSet) {
      opts.command = arg
      opts.commandSet = true
    } else {
      opts.extra.push(arg)
    }
  }
  return opts
}

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [io]
 * @returns {Promise<number>} 退出码
 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout
  const stderr = io.stderr || process.stderr
  const env = io.env || process.env
  const version = readVersion()

  let opts
  try {
    opts = parseArgs(argv)
  } catch (error) {
    stderr.write(`hunyi: ${error.message}\n运行 hunyi help 查看用法。\n`)
    return 2
  }

  if (opts.version) {
    stdout.write(`hunyi ${version}\n`)
    return 0
  }
  if (opts.help || opts.command === 'help') {
    let body = HELP_TEXT
    if (opts.command === 'help' && opts.extra.length > 0) {
      const first = opts.extra[0]
      const second = opts.extra[1]
      const specific = (second && COMMAND_HELP[`${first} ${second}`]) || COMMAND_HELP[first]
      if (!specific) {
        stderr.write(`hunyi: 没有 ${opts.extra.join(' ')} 的帮助；运行 hunyi help 查看命令列表。\n`)
        return 2
      }
      body = specific
    } else if (opts.help && opts.commandSet && COMMAND_HELP[opts.command]) {
      body = COMMAND_HELP[opts.command]
    }
    stdout.write(`${version === '0.0.0' ? body : `hunyi ${version}\n\n${body}`}`)
    if (!body.endsWith('\n')) stdout.write('\n')
    return 0
  }

  const profile = opts.profile || (opts.command === 'install' ? 'desktop' : DEFAULT_PROFILE)
  const common = {
    env,
    profile,
    stdout,
    stderr,
    ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
  }

  const extraAllowed =
    ['setup', 'sync', 'audit', 'schedule', 'tools', 'projects', 'principles'].includes(opts.command) ||
    (opts.command === 'upgrade' && opts.extra[0] === 'apply')
  if (!extraAllowed && opts.extra.length > 0) {
    stderr.write(`hunyi: 多余参数：${opts.extra.join(' ')}\n运行 hunyi help 查看用法。\n`)
    return 2
  }

  try {
    if (opts.command === 'review') {
      const result = await runReview({
        env,
        profile,
        stdout,
        ...(opts.days !== undefined ? { days: opts.days } : {}),
        ...(opts.conclusion !== undefined ? { conclusion: opts.conclusion } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
        ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
        ...(opts.auditDir ? { auditDir: opts.auditDir } : {}),
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.reviewDeps ? { ...io.reviewDeps } : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'upgrade') {
      if (opts.extra[0] === 'apply') {
        if (opts.extra.length !== 2) {
          stderr.write('hunyi: upgrade apply 需要一个提案文件路径\n运行 hunyi help upgrade 查看用法。\n')
          return 2
        }
        if (opts.proposalFile) {
          stderr.write('hunyi: upgrade apply 直接接收提案文件，不要再传 --proposals\n')
          return 2
        }
        const result = await applyUpgradeProposals({
          env,
          stdout,
          proposalFile: opts.extra[1],
          ...(opts.proposalId ? { id: opts.proposalId } : {}),
          ...(opts.dryRun ? { dryRun: true } : {}),
          ...(opts.yes ? { yes: true } : {}),
          ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
          ...(io.confirm ? { confirm: io.confirm } : {}),
          ...(io.input ? { input: io.input } : {}),
          ...(io.output ? { output: io.output } : {}),
          ...(io.upgradeDeps ? { ...io.upgradeDeps } : {}),
        })
        return result.code ?? (result.ok ? 0 : 1)
      }
      const result = await runUpgrade({
        env,
        profile,
        stdout,
        ...(opts.days !== undefined ? { days: opts.days } : {}),
        ...(opts.proposalFile ? { proposalFile: opts.proposalFile } : {}),
        ...(opts.json ? { json: true } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
        ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
        ...(opts.auditDir ? { auditDir: opts.auditDir } : {}),
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.upgradeDeps ? { ...io.upgradeDeps } : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'dashboard') {
      const result = await runDashboard({
        env,
        stdout,
        ...(opts.output ? { output: opts.output } : {}),
        ...(opts.summary ? { summaryFile: opts.summary } : {}),
        ...(opts.noSummary ? { useDefaultSummary: false } : {}),
        ...(opts.snapshot ? { snapshot: opts.snapshot } : {}),
        ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(io.dashboardDeps ? { ...io.dashboardDeps } : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'audit') {
      const action = opts.extra[0] || 'import'
      if (action !== 'import' || opts.extra.length > 1) {
        stderr.write('hunyi: audit 仅支持 import [--source all|opencode|siyuan] [--days <n>]\n')
        return 2
      }
      const result = await runAuditImport({
        env,
        profile,
        stdout,
        ...(opts.days !== undefined ? { days: opts.days } : {}),
        ...(opts.source ? { source: opts.source } : {}),
        ...(opts.auditDir ? { auditDir: opts.auditDir } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'tools') {
      const action = opts.extra[0] || 'check'
      if (!['check', 'list'].includes(action) || opts.extra.length > 1) {
        stderr.write('hunyi: tools 支持 check / list\n运行 hunyi help tools 查看用法。\n')
        return 2
      }
      if (opts.category && !SIYUAN_TOOL_CATEGORIES.includes(opts.category)) {
        stderr.write(`hunyi: 未知工具类别：${opts.category}（可选 ${SIYUAN_TOOL_CATEGORIES.join(' / ')}）\n`)
        return 2
      }
      if (opts.status && !['在用', '闲置', '已弃用', '待评估'].includes(opts.status)) {
        stderr.write(`hunyi: 未知工具状态：${opts.status}（可选 在用 / 闲置 / 已弃用 / 待评估）\n`)
        return 2
      }
      const result = action === 'list'
        ? await runToolsList({
            env,
            stdout,
            ...(opts.json ? { json: true } : {}),
            ...(opts.status ? { status: opts.status } : {}),
            ...(opts.category ? { category: opts.category } : {}),
            ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
          })
        : await runToolsCheck({
            env,
            stdout,
            ...(opts.json ? { json: true } : {}),
            ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
          })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'projects') {
      const action = opts.extra[0] || 'check'
      if (!['check', 'list'].includes(action) || opts.extra.length > 1) {
        stderr.write('hunyi: projects 支持 check / list\n运行 hunyi help projects 查看用法。\n')
        return 2
      }
      if (opts.status && !['进行中', '完成', '归档'].includes(opts.status)) {
        stderr.write(`hunyi: 未知项目状态：${opts.status}（可选 进行中 / 完成 / 归档）\n`)
        return 2
      }
      const result = action === 'list'
        ? await runProjectsList({
            env,
            stdout,
            ...(opts.json ? { json: true } : {}),
            ...(opts.status ? { status: opts.status } : {}),
            ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
          })
        : await runProjectsCheck({
            env,
            stdout,
            ...(opts.json ? { json: true } : {}),
            ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
          })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'principles') {
      const action = opts.extra[0] || 'check'
      if (!['check', 'list'].includes(action) || opts.extra.length > 1) {
        stderr.write('hunyi: principles 支持 check / list\n运行 hunyi help principles 查看用法。\n')
        return 2
      }
      if (action === 'check' && !opts.checkpoint) {
        stderr.write('hunyi: principles check 需要 --checkpoint <新建项目|项目更新|周回顾>\n运行 hunyi help principles 查看用法。\n')
        return 2
      }
      const common = {
        env,
        stdout,
        ...(opts.json ? { json: true } : {}),
        ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
      }
      const result = action === 'list'
        ? await runPrinciplesList({ ...common, ...(opts.checkpoint ? { checkpoint: opts.checkpoint } : {}) })
        : await runPrinciplesCheck({ ...common, checkpoint: opts.checkpoint })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'schedule') {
      const action = opts.extra[0] || 'status'
      if (!['status', 'install', 'remove'].includes(action) || opts.extra.length > 1) {
        stderr.write('hunyi: schedule 支持 status / install / remove\n运行 hunyi help schedule 查看用法。\n')
        return 2
      }
      const scheduleOptions = {
        env,
        stdout,
        ...(opts.job ? { job: opts.job } : {}),
        ...(opts.weekday !== undefined ? { weekday: opts.weekday } : {}),
        ...(opts.hour !== undefined ? { hour: opts.hour } : {}),
        ...(opts.minute !== undefined ? { minute: opts.minute } : {}),
        ...(opts.days !== undefined ? { days: opts.days } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
      }
      const result = action === 'install'
        ? await installSchedule(scheduleOptions)
        : action === 'remove'
          ? await removeSchedule(scheduleOptions)
          : await statusSchedule(scheduleOptions)
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'sync') {
      const source = opts.extra[0] || 'siyuan'
      if (opts.extra.length > 1) {
        stderr.write('hunyi: sync 只支持一个来源参数\n运行 hunyi help 查看用法。\n')
        return 2
      }
      if (source !== 'siyuan') {
        stderr.write(`hunyi: 未知同步来源：${source}（当前支持 siyuan）\n`)
        return 2
      }
      const result = await runSyncSiyuan({
        env,
        stdout,
        ...(opts.only ? { only: opts.only } : {}),
        ...(opts.toolPaths.length > 0 ? { toolSources: { toolRegistryPaths: opts.toolPaths } } : {}),
        ...(opts.projectDirs.length > 0 ? { projectSources: { projectDirs: opts.projectDirs } } : {}),
        ...(opts.principlePaths.length > 0 ? { principleSources: { principlePaths: opts.principlePaths } } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
        ...(opts.allowShrink ? { allowShrink: true } : {}),
        ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.syncDeps ? { ...io.syncDeps } : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'setup') {
      const adapter = opts.extra[0]
      if (!adapter) {
        stderr.write('hunyi: setup 需要指定适配器：opencode 或 siyuan\n运行 hunyi help setup 查看用法。\n')
        return 2
      }
      if (opts.extra.length > 1) {
        stderr.write(`hunyi: setup 只支持一个适配器参数\n运行 hunyi help 查看用法。\n`)
        return 2
      }
      if (adapter !== 'opencode' && adapter !== 'siyuan') {
        stderr.write(`hunyi: 未知适配器：${adapter}（当前支持 opencode、siyuan）\n`)
        return 2
      }
      const setupOptions = {
        env,
        stdout,
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
        ...(opts.remove ? { remove: true } : {}),
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.adapterDeps ? { ...io.adapterDeps } : {}),
      }
      const result = adapter === 'siyuan'
        ? await runSetupSiyuan(setupOptions)
        : await runSetupOpenCode(setupOptions)
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'install') {
      const result = await runInstall({
        ...common,
        yes: opts.yes,
        dryRun: opts.dryRun,
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.installDeps ? io.installDeps : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    if (opts.command === 'init') {
      const result = await runInit({
        ...common,
        yes: opts.yes,
        dryRun: opts.dryRun,
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.initDeps ? io.initDeps : {}),
      })
      if (result.cancelled) return 1
      return result.ok ? 0 : 1
    }

    if (opts.command !== 'doctor') {
      stderr.write(`hunyi: 未知命令：${opts.command}\n运行 hunyi help 查看可用命令。\n`)
      return 2
    }

    if (opts.probe) {
      stdout.write(`${renderProbeCases()}\n`)
      return 0
    }

    if (opts.apply) {
      const result = await runDoctorApply({
        env,
        profile,
        stdout,
        ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
        ...(opts.auditDir ? { auditDir: opts.auditDir } : {}),
        ...(opts.json ? { json: true } : {}),
        ...(opts.dryRun ? { dryRun: true } : {}),
        ...(opts.yes ? { yes: true } : {}),
        ...(io.confirm ? { confirm: io.confirm } : {}),
        ...(io.input ? { input: io.input } : {}),
        ...(io.output ? { output: io.output } : {}),
        ...(io.doctorApplyDeps ? { ...io.doctorApplyDeps } : {}),
      })
      return result.code ?? (result.ok ? 0 : 1)
    }

    const report = await runDoctor({
      env,
      profile,
      ...(opts.hubUrl ? { hubUrl: opts.hubUrl } : {}),
      ...(opts.auditDir ? { auditDir: opts.auditDir } : {}),
    })
    if (opts.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      stdout.write(`${formatDoctorReport(report)}\n`)
    }
    return report.ok ? 0 : 1
  } catch (error) {
    const label =
      opts.command === 'install'
        ? 'hunyi install'
        : opts.command === 'init'
          ? 'hunyi init'
          : opts.command === 'setup'
            ? 'hunyi setup'
            : opts.command === 'sync'
              ? 'hunyi sync siyuan'
              : opts.command === 'review'
                ? 'hunyi review'
                : opts.command === 'upgrade'
                  ? 'hunyi upgrade'
                  : opts.command === 'dashboard'
                    ? 'hunyi dashboard'
                    : opts.command === 'audit'
                      ? `hunyi audit${opts.extra[0] === 'import' ? ' import' : ''}`
                      : opts.command === 'tools'
                        ? 'hunyi tools'
                        : opts.command === 'projects'
                          ? 'hunyi projects'
                          : opts.command === 'principles'
                            ? 'hunyi principles'
                            : opts.command === 'schedule'
                              ? 'hunyi schedule'
                              : 'hunyi doctor'
    stderr.write(`${label} 执行失败：${error?.message || String(error)}\n`)
    if (
      error instanceof InstallError ||
      error instanceof InitError ||
      error instanceof AdapterError ||
      error instanceof SyncError ||
      error instanceof ReviewError ||
      error instanceof DashboardError ||
      error instanceof AuditImportError ||
      error instanceof ScheduleError ||
      error instanceof ToolsError ||
      error instanceof ProjectsError ||
      error instanceof PrinciplesError
    ) {
      return 1
    }
    return 2
  }
}
