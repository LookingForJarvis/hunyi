/**
 * dsh 内嵌的浑仪帮助入口：运行时 skill、/hunyi 斜杠命令与完整 CLI 子命令索引。
 * 只放入口路由与命令说明，不复制规则正文；规则仍以 MemPalace hunyi/* 为准。
 */

export const HUNYI_SKILL_NAME = 'hunyi'

export const HUNYI_SKILL_DESCRIPTION =
  '浑仪（Hunyi）入口与帮助：用户说“浑仪帮助”、提到浑仪触发口令或任何 hunyi CLI 子命令时加载；内置帮助、触发口令与全部 CLI 用法，无需搜索路径或查源码。'

export const HUNYI_CLI_USAGE = [
  'hunyi help [command|examples]',
  'hunyi install [--profile <name>] [--yes] [--dry-run]',
  'hunyi init [--yes] [--dry-run]',
  'hunyi setup opencode|siyuan [--yes] [--dry-run] [--remove]',
  'hunyi sync siyuan [--only tools|projects|principles] [--yes] [--dry-run]',
  'hunyi review [--days <n>] [--conclusion <text>] [--yes] [--dry-run]',
  'hunyi upgrade [--days <n>] [--proposals <file>] [--json] [--yes] [--dry-run]',
  'hunyi upgrade apply <file> [--id <id>] [--yes] [--dry-run]',
  'hunyi dashboard [--output <file>] [--summary <file>] [--snapshot <file>] [--no-summary]',
  'hunyi audit import [--source all|opencode|siyuan] [--days <n>]',
  'hunyi tools check|list [--json] [--category <类别>] [--status <状态>]',
  'hunyi projects check|list [--json] [--status <状态>]',
  'hunyi principles check|list [--checkpoint <新建项目|项目更新|周回顾>] [--json]',
  'hunyi schedule status|install|remove [--job review|dashboard] [--weekday <0-6>] [--hour <0-23>] [--minute <0-59>] [--yes] [--dry-run]',
  'hunyi doctor [--profile <name>] [--json] [--probe] [--apply] [--yes] [--dry-run]',
].join('\n')

export const HUNYI_HELP_TEXT = [
  '浑仪（Hunyi）— 本地跨 agent 的规则与项目治理层',
  '',
  '会话口令（直接对 agent 说）：',
  '  浑仪帮助 — 显示本帮助',
  '  新建项目 — 起名字，确认立项理由、下一步、卡点，预览后写入 hunyi/projects',
  '  更新项目 — 更新状态、下一步、卡点与最近更新',
  '  周回顾 — 汇总本地审计、项目状态与待归位事项',
  '  给建议 — 只读进行中项目与最近日志，限定范围给建议',
  '  浑仪升级 — 从日志与回顾提炼改进提案，只提案不自动改规则',
  '  查工具 / 登记工具 — 管理 hunyi/tools 与思源工具文档（personal-toolbox）',
  '',
  '共享 skill：personal-toolbox（工具）、project-agenda（项目/待办）、hunyi-upgrade（自我进化）',
  '规则入口：先读 hunyi/core，按索引渐进展开；规则与状态以 MemPalace hunyi/* 为唯一事实源。',
  '写入边界：只读自由；语义写入先预览、确认再写入并读回；破坏性写入逐次确认；默认不自动改规则、配置或思源笔记。',
  '',
  '斜杠命令：/hunyi [帮助|examples|<子命令> ...]（直接执行下方 CLI 子命令）',
  '',
  'CLI 子命令（直接运行 hunyi <子命令>，或 dsh 内 /hunyi <子命令>）：',
  HUNYI_CLI_USAGE,
].join('\n')

export const HUNYI_EXAMPLES_TEXT = [
  '浑仪常用示例：',
  '  新建项目：新建项目：<名字>，理由是 …',
  '  更新项目：更新项目：<名字>，下一步 …，卡点 …',
  '  周回顾：周回顾',
  '  给建议：给建议：<当前问题>',
  '  CLI：hunyi help examples（完整示例）、hunyi doctor --profile desktop --probe（验证用例）',
].join('\n')

export const HUNYI_SKILL_CONTENT = [
  '# 浑仪（hunyi）入口与帮助',
  '',
  '- 用户说“浑仪帮助”：直接使用下方“帮助答复”回答；不要执行命令，不要为帮助检索 MemPalace，不写入任何内容。',
  '- 其它触发口令（新建项目、更新项目、周回顾、给建议、浑仪升级、查工具、登记工具）：通过 MemPalace MCP 读取 `hunyi/core`，再按索引读取对应 `hunyi/skills/<name>` 与所需条目；写入前先预览并得到确认。',
  '- 用户要运行浑仪 CLI 子命令（doctor、tools、projects、principles、review、sync、upgrade、dashboard、audit、schedule、setup 等）：先在下方 CLI 子命令列表找到用法，直接执行 `hunyi <子命令>`；若 bash 返回 command not found，改用 `node "$DSH_HUNYI_CLI" <子命令>`（插件注入的环境变量），或在 dsh 输入框用 `/hunyi <子命令>`。不要搜索 CLI 路径或源码；先 `--dry-run` 预览，得到用户确认后再写入；只有用户明确接受时才加 `--yes`。',
  '- 写入边界：只读自由；语义写入先预览、确认再写入并读回；破坏性写入逐次确认；不自动修改规则、配置或思源笔记。',
  '',
  '## 帮助答复',
  HUNYI_HELP_TEXT,
].join('\n')
