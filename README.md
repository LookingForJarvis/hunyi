# 浑仪（Hunyi）

浑仪是运行在本地多个 agent 之间的**规则与项目治理层**：以 **MemPalace 为唯一事实源（SSOT）**，以 **dsh 插件为主载体与总装配器**，其他 agent 通过薄适配器接入。

> 当前状态：v0.1 开发中。第一批已实现 `dsh-hunyi` 插件运行时（入口指针、MCP 装配、写门禁、本地审计）与 `hunyi help` / `hunyi doctor`；`setup` / `init` 待下一批实现。

## 快速开始

### 开发与测试

```bash
npm test                 # 单元测试（Node 内置 test runner，零依赖）
```

### 安装 dsh 插件（标准命令）

`dsh-hunyi` 是标准 dsh 组合包，安装只需要 dsh 自带命令，不需要额外配置脚本。

先确保 `dsh` 在 PATH 中（桌面端 CLI 位于 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`，可链接到 `~/.local/bin/dsh`），然后在仓库根目录执行：

```bash
dsh plugin --profile desktop add ./dsh-hunyi
node bin/hunyi doctor --profile desktop
```

- 桌面端实际启动的是 `desktop` profile；隔离验证时也可以用 `dsh plugin --profile hunyi add ./dsh-hunyi`。
- 插件包自带的 `cordis.patch.yml` 已包含 MemPalace MCP、入口指针、写门禁与审计配置，安装即生效；安装不依赖 `hunyi setup`。
- 安装或更新后重启一次 dsh 桌面端。
- 卸载/回滚：`dsh plugin --profile desktop remove dsh-hunyi`。

## 使用方式

### 命令行（hunyi CLI）

在仓库根目录运行：

```bash
node bin/hunyi help                          # 查看帮助
node bin/hunyi --version                     # 查看版本
node bin/hunyi doctor                        # 自检默认 hunyi profile
node bin/hunyi doctor --profile desktop      # 自检桌面端 profile
node bin/hunyi doctor --profile desktop --json
```

`doctor` 是只读自检，检查：

- dsh CLI 与版本
- profile 中的插件安装
- `--dump-config` 组合配置（`desktop` profile 由 Electron 独占时回退读取安装包 patch，会标为盲区）
- MemPalace hub 健康（默认 `http://127.0.0.1:8765/healthz`）
- 只读白名单版本与本地缓存
- 本地审计目录可写性与本月日志
- 适配器清单与能力声明

输出分为 **正常 / 异常 / 盲区**：全部正常或仅有盲区时退出码为 `0`，存在异常为 `1`，参数或执行错误为 `2`。

常用选项：

```bash
node bin/hunyi doctor --profile <name>        # 指定 profile，默认 hunyi
node bin/hunyi doctor --hub-url <url>         # 指定 hub 基地址
node bin/hunyi doctor --audit-dir <dir>       # 指定检查的审计目录
```

本地审计日志默认写入 `$DSH_HOME/hunyi/logs/YYYY-MM.jsonl`，只记录元数据，不记录工具参数正文、查询词或对话内容。

### dsh 会话内使用

安装或更新后先退出并重新打开 dsh 桌面端，然后**新建会话**（旧会话可能没有新的入口指针）。

插件会自动注入 4 行“浑仪”入口指针，并装配 MemPalace MCP 客户端。无需手动调用工具，直接对 agent 说触发口令即可：

| 触发口令 | 用途 |
| --- | --- |
| `浑仪帮助` | 让 agent 说明浑仪当前能力与用法 |
| `新建项目` | 新建项目条目 |
| `更新项目` | 更新项目状态、下一步、卡点 |
| `周回顾` | 汇总项目与日志，给出回顾建议 |
| `给建议` | 基于进行中项目给建议 |

验证入口指针是否生效，可以在新会话中直接说：

```text
读一下 hunyi/core，确认浑仪入口指针已生效
```

预期链路：agent 命中触发 → 按需加载 MemPalace 工具（`mcp__mempalace__load_tools`）→ 读取 `hunyi/core` → 按索引继续读取。

写入门禁会自动生效：只读的 MemPalace 工具调用直接放行；非只读调用（写入、更新、删除等）会弹出确认，未确认不会执行。只读白名单来自 hub 的 `tools/list` 与 `readOnlyHint`；白名单不可用时按 fail-closed 处理。

> 当前 v0.1 第一批已具备：入口指针、MemPalace MCP 读取/写门禁、本地审计、`help`/`doctor`。`hunyi setup`、`hunyi init`、种子数据（`hunyi/skills`、`hunyi/projects` 等）和 OpenCode 托管块适配将在下一批实现；在此之前 `新建项目` 等完整流程可能只能部分运行。

## 文档

设计文档采用渐进式展开，先读入口页，再按任务读对应专题：

- [docs/README.md](docs/README.md)

## 目标

- 共享规则、原则、工具与项目状态；跨会话、跨项目、跨 agent 通过 MemPalace 通信。
- 简单高效：不抢主流程，不常驻大量规则与工具 schema。
- 写入分级授权：只读自由；机械追加留痕；语义写入预览并确认；破坏性写入逐次确认。
- 可判定的不变量由程序/检查器守住，需要情境判断的留在语言层。
- 适配器按能力声明接入：`inject` / `mcp` / `gate` / `audit`，不能硬约束时诚实降级。

## 规划结构

```text
dsh-hunyi/        dsh 插件（主载体与总装配器）
bin/              hunyi 管理命令入口
adapters/         其他 agent 适配器（OpenCode、SiYuan 等）
docs/             仓库内技术文档
tests/            测试
```

具体结构以评审通过后的设计为准。

## 分支约定

- `main`：稳定基线
- `feature/<topic>`：新功能
- `bugfix/<topic>`：缺陷修复
- `chore/<topic>`：维护、配置、文档等非功能性修改

所有改动从 `main` 切分支，完成后经确认再合入。

## 提交前敏感信息检查

公开仓库不允许提交日志、审计流水、数据库、凭据、环境变量文件或个人信息。提交前运行零依赖检查脚本：

```bash
# 检查暂存区（适合 pre-commit）
node scripts/check-sensitive.mjs --staged

# 检查当前分支历史（HEAD 可达提交）
node scripts/check-sensitive.mjs

# 检查所有引用历史 / 当前已跟踪工作区文件
node scripts/check-sensitive.mjs --all
node scripts/check-sensitive.mjs --tree
```

脚本会检查密钥/Token、非 noreply 邮箱、本地绝对路径、工作区块 ID、手机号、敏感文件路径等；如有个性化敏感词，可写入本地 `.sensitive-words`（每行一个词，已被 `.gitignore` 忽略），脚本会自动读取。

## 设计约束

- 不内置第二套记忆，不启动第二个 MemPalace stdio 写者。
- 不自动修改 `AGENTS.md`、思源内容或 MemPalace 语义数据。
- 个人信息只存本地，不写入本仓库。
- 文档与代码中的规则正文不复制，运行时以 MemPalace `hunyi/*` 为准。
