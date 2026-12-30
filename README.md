# 浑仪（Hunyi）

浑仪是运行在本地多个 agent 之间的**规则与项目治理层**：以 **MemPalace 为唯一事实源（SSOT）**，以 **dsh 插件为主载体与总装配器**，其他 agent 通过薄适配器接入。

> 当前状态：v0.1 开发中。第一批已实现 `dsh-hunyi` 插件运行时（入口指针、MCP 装配、写门禁、本地审计）与 `hunyi help` / `hunyi doctor`；`setup` / `init` 待下一批实现。

## 快速开始（开发）

```bash
npm test                 # 单元测试（Node 内置 test runner，零依赖）
node bin/hunyi help      # 管理命令帮助
node bin/hunyi doctor    # 只读自检：插件、MCP、hub、白名单、审计、适配器
```

### 安装 dsh 插件（标准命令）

`dsh-hunyi` 是标准 dsh 组合包，安装只需要 dsh 自带命令，不需要额外配置脚本：

```bash
# 在仓库根目录；dsh 已在 PATH（~/.local/bin/dsh）
dsh plugin --profile desktop add ./dsh-hunyi

# 检查安装
node bin/hunyi doctor --profile desktop
```

- 桌面端实际启动的是 `desktop` profile；隔离验证时也可以用 `dsh plugin --profile hunyi add ./dsh-hunyi`。
- 插件包自带的 `cordis.patch.yml` 已包含 MemPalace MCP、入口指针、写门禁与审计配置，安装即生效；`hunyi setup` 不需要参与安装。
- 安装或更新后重启一次 dsh 桌面端。
- 卸载/回滚：`dsh plugin --profile desktop remove dsh-hunyi`。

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
