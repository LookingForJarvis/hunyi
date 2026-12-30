# AGENTS.md

本仓库是公开仓库。任何 agent 在本仓库提交代码前，都必须使用敏感信息检查脚本。

## 提交前（强制）

1. 先暂存改动：`git add <files>`。
2. 运行：

   ```bash
   node scripts/check-sensitive.mjs --staged
   ```

3. 只有退出码为 `0`（未发现疑似敏感信息）时才允许提交。
4. 若检查失败，先移除或脱敏相关内容，重新暂存并再次运行；**不得绕过检查**（例如不得使用 `--no-verify`）。
5. 提交前用 `git diff --cached` 复核：不得包含日志、审计流水、数据库、环境变量、凭据、个人信息或本地绝对路径。

## 推送前

- 运行 `node scripts/check-sensitive.mjs --all`（或检查本次提交范围 `node scripts/check-sensitive.mjs --range origin/main..HEAD`），通过后再推送。
- 如有个性化敏感词（姓名、私人项目名等），写入仓库根目录的 `.sensitive-words`，每行一个词。该文件已被 `.gitignore` 忽略，**不得提交**；脚本会自动读取。

## 绝对不要提交

- 日志与审计数据：`logs/`、`audit/`、`*.log`、`*.jsonl`、`*.ndjson`、`*.har`
- 本地数据与数据库：`.hunyi/`、`.dsh/`、`.mempalace/`、`palace/`、`*.sqlite*`、`*.db*`
- 凭据与环境配置：`.env*`、`.npmrc`、`.pypirc`、`.netrc`、`.git-credentials`、`.sensitive-words`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.ppk`、`id_rsa*`、`id_ed25519*`、`credentials*`、`secrets*`
- 真实密钥 / Token、非 noreply 邮箱、手机号、本地绝对路径、思源文档块 ID、对话正文、审计原文、个人身份信息

完整忽略规则见 `.gitignore`。检查失败时不要提交或推送，先修复问题。

## 分支约定

- `main`：稳定基线
- `feature/<topic>`：新功能
- `bugfix/<topic>`：缺陷修复
- `chore/<topic>`：维护、配置、文档等非功能性改动

所有改动从 `main` 切分支，完成后经确认再合入。
