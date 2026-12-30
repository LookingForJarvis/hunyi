# 浑仪 · 共享 Skill：hunyi-upgrade

> 逻辑 key：`hunyi/skills/hunyi-upgrade` · v0.3

## 触发
- `浑仪升级` / `升级提案` / `hunyi-upgrade`。
- 用户要求回顾日志、原则、工具与项目流程，提出改进建议时。

## 读取范围
1. 先读 `hunyi/core`。
2. 读取 `hunyi/principles`、`hunyi/projects`、`hunyi/tools`、`hunyi/log`、`hunyi/review`（按需最小读取）。
3. 本地审计 JSONL 只读元数据（可用 `hunyi upgrade --json --days 30` 获取证据摘要，含 principles/projects/tools 洞察与确定性提案），不读取对话正文；不把个人信息写入提案。
4. 收集公开技术资料时只取公开信息，绝不外发个人信息、本地路径、账单、会话正文或私密笔记；提案中引用公开资料时写清来源链接与获取日期。

## 流程
1. **收集证据**：运行 `hunyi upgrade --json --days 30`（只读：输出审计统计、各条目计数与确定性提案 JSON，不写入 MemPalace），必要时运行 `hunyi review --dry-run --days 7`。
2. **生成结构化提案**（语言层）：基于证据补全更完整的规则/流程改进；每条必须带 `id`、`source`、`finding`、`proposal`、`diff`、`risk`；若提案可直接落到具体条目，可附带 `apply: { key, content, sha256? }`，其中 key 只能是 `hunyi/core`、`hunyi/principles`、`hunyi/tools`、`hunyi/projects`、`hunyi/log`、`hunyi/review` 或 `hunyi/skills/<name>`（新建或更新共享 skill），content 为应用后的完整条目正文，可选 `sha256` 为 content 的 SHA-256 校验和（更新与新建都会校验，不匹配时中止应用）；新建 skill 的正文头部必须包含 `> 逻辑 key：\`hunyi/skills/<name>\``，否则后续无法检索。不凭空编造证据。
3. **只提案**：把提案 JSON 写入临时文件后运行 `hunyi upgrade --proposals <file>`（预览 → 确认）只写入 `hunyi/review` 的“升级提案”记录；不自动修改任何规则或配置。
4. **逐项确认应用**：先运行 `hunyi upgrade apply <file> --dry-run` 展示每项差异；再按用户逐项确认执行 `hunyi upgrade apply <file> --id <id>`（或交互式逐项确认）。程序会白名单校验目标 key（支持新建 `hunyi/skills/<name>`）、校验可选 `apply.sha256`、逐项预览/确认、写入前备份（同名备份不覆盖）、写入后读回校验，并在 `hunyi/review` 追加“升级提案应用”记录与回执。
5. **收尾**：报告哪些已应用、哪些被拒绝/跳过、备份与回执路径；未确认的提案保持“仅提案”状态。

## 写入边界
- 默认只读/只提案；不自动改规则、不自动改思源笔记、不自动改 agent 配置。
- `apply` 也必须逐项确认；破坏性改写逐次确认，结果不明不自动重试，先读回。
- 不把个人隐私、凭据、对话正文写入提案；提案只引用审计元数据、公开技术资料与 `hunyi/*` 条目；公开资料只取公开信息且不外发个人信息。
- 没有证据时明确说“暂无提案”。

## 输出形态
- 提案清单：编号 / 来源 / 发现 / 建议 / 差异预览 / 风险 /（可选）可应用目标。
- 明确区分“仅写入 review 的提案”和“逐项确认应用后的条目变更”，附备份/回执。
