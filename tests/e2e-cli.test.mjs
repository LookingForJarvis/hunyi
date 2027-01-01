import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const BIN = path.join(REPO_ROOT, 'bin', 'hunyi')

const HUB_TOOLS = [
  { name: 'mempalace_status', annotations: { readOnlyHint: true } },
  { name: 'mempalace_search', annotations: { readOnlyHint: true } },
  { name: 'mempalace_list_drawers', annotations: { readOnlyHint: true } },
  { name: 'mempalace_update_drawer', annotations: { readOnlyHint: false } },
  { name: 'mempalace_add_drawer', annotations: { readOnlyHint: false } },
]

const CORE_SEED = `# 浑仪 · 核心定义（hunyi/core）v1.1

> 单一事实来源（SSOT）。
`

const TOOL_AV = {
  id: 'av-e2e',
  name: '个人工具总管',
  keyValues: [
    {
      key: { name: '名称', type: 'block' },
      values: [
        { blockID: 'row-1', type: 'block', block: { content: 'E2E 工具 A' } },
        { blockID: 'row-2', type: 'block', block: { content: 'E2E 工具 B' } },
      ],
    },
    {
      key: { name: '类别', type: 'select' },
      values: [
        { blockID: 'row-1', type: 'select', mSelect: [{ content: '命令行' }] },
        { blockID: 'row-2', type: 'select', mSelect: [{ content: '在线服务' }] },
      ],
    },
    {
      key: { name: '用途', type: 'text' },
      values: [
        { blockID: 'row-1', type: 'text', text: { content: '端到端测试工具一' } },
        { blockID: 'row-2', type: 'text', text: { content: '端到端测试工具二' } },
      ],
    },
    {
      key: { name: '状态', type: 'select' },
      values: [
        { blockID: 'row-1', type: 'select', mSelect: [{ content: '在用' }] },
        { blockID: 'row-2', type: 'select', mSelect: [{ content: '待评估' }] },
      ],
    },
  ],
}

function createMockServer({ workspace }) {
  let nextId = 1
  const drawers = [
    {
      drawer_id: 'drawer-core',
      wing: 'wing_hunyi',
      room: 'core',
      content: CORE_SEED,
      metadata: { source_file: 'core', wing: 'wing_hunyi', room: 'core' },
    },
  ]
  const conf = {
    system: { workspaceDir: workspace },
    ai: {
      mcp: { servers: [], exposurePolicy: { default: 'allow', overrides: {} } },
      agent: { approvalPolicy: { default: 'risk', overrides: {} } },
    },
  }
  const confFile = path.join(workspace, 'conf', 'conf.json')
  const persistConf = () => writeFileSync(confFile, JSON.stringify(conf, null, 2))
  persistConf()

  const docs = {
    'doc-tools-root': {
      id: 'doc-tools-root',
      hpath: '/概念笔记(N)/工具',
      content: '工具',
      kramdown: '# 工具\n',
    },
    'doc-tools': {
      id: 'doc-tools',
      hpath: '/概念笔记(N)/归档/工具旧稿/个人工具总管',
      content: '个人工具总管',
      kramdown: '<div data-type="NodeAttributeView" data-av-id="av-e2e"></div>\n',
    },
    'doc-proj-1': {
      id: 'doc-proj-1',
      hpath: '/项目/E2E 项目一',
      content: 'E2E 项目一',
      updated: '20261230120000',
      kramdown: '# E2E 项目一\n\n> 项目一摘要\n\n下一步：做 A\n卡点：等接口\n',
    },
    'doc-proj-2': {
      id: 'doc-proj-2',
      hpath: '/项目/E2E 项目二完成',
      content: 'E2E 项目二完成',
      updated: '20261231123000',
      kramdown: '# E2E 项目二完成\n\n> 已交付\n',
    },
    'doc-empty': {
      id: 'doc-empty',
      hpath: '/项目/空容器',
      content: '空容器',
      updated: '20261201000000',
      kramdown: '# 空容器\n\n',
    },
  }

  const toolDocs = new Map()
  let toolDocSeq = 1
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : {}
      const json = (payload, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      const url = new URL(req.url, 'http://127.0.0.1')

      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
        return
      }

      if (url.pathname === '/mcp' && req.method === 'POST') {
        const message = body
        if (message.method === 'initialize') {
          return json({
            jsonrpc: '2.0', id: message.id,
            result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mempalace' } },
          })
        }
        if (message.method === 'notifications/initialized') {
          res.writeHead(202)
          res.end()
          return
        }
        if (message.method === 'tools/list') {
          return json({ jsonrpc: '2.0', id: message.id, result: { tools: HUB_TOOLS } })
        }
        if (message.method === 'tools/call') {
          const { name, arguments: args } = message.params
          const result = (textObj) => json({
            jsonrpc: '2.0', id: message.id,
            result: { content: [{ type: 'text', text: JSON.stringify(textObj) }] },
          })
          if (name === 'mempalace_list_drawers') {
            const filtered = drawers.filter((d) => !args.wing || d.wing === args.wing)
            const limit = Math.min(args.limit || 20, 100)
            const offset = args.offset || 0
            const page = filtered.slice(offset, offset + limit).map((d) => ({
              drawer_id: d.drawer_id,
              wing: d.wing,
              room: d.room,
              content_preview: d.content.slice(0, 150),
              metadata: { ...d.metadata },
            }))
            return result({ drawers: page, total: filtered.length, count: page.length, offset, limit })
          }
          if (name === 'mempalace_get_drawer') {
            const d = drawers.find((item) => item.drawer_id === args.drawer_id)
            if (!d) return json({ jsonrpc: '2.0', id: message.id, result: { isError: true, content: [{ type: 'text', text: 'not found' }] } })
            return result({ drawer_id: d.drawer_id, content: d.content, metadata: d.metadata })
          }
          if (name === 'mempalace_add_drawer') {
            const existing = drawers.find((d) => d.metadata?.source_file === args.source_file)
            if (existing) return result({ success: true, reason: 'already_exists', drawer_id: existing.drawer_id })
            const d = {
              drawer_id: `drawer-${nextId++}`,
              wing: args.wing,
              room: args.room,
              content: args.content,
              metadata: { wing: args.wing, room: args.room, source_file: args.source_file, added_by: args.added_by },
            }
            drawers.push(d)
            return result({ success: true, drawer_id: d.drawer_id })
          }
          if (name === 'mempalace_update_drawer') {
            const d = drawers.find((item) => item.drawer_id === args.drawer_id)
            if (!d) return json({ jsonrpc: '2.0', id: message.id, result: { isError: true, content: [{ type: 'text', text: 'not found' }] } })
            d.content = args.content
            return result({ success: true, drawer_id: d.drawer_id })
          }
          return json({ jsonrpc: '2.0', id: message.id, result: { isError: true, content: [{ type: 'text', text: `unknown ${name}` }] } })
        }
        return json({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } })
      }

      // SiYuan kernel API
      if (url.pathname === '/api/system/getConf') {
        return json({ code: 0, msg: '', data: { conf, start: {}, settingTasks: [], revision: 1 } })
      }
      if (url.pathname === '/api/query/sql') {
        const stmt = body.stmt || ''
        if (stmt.includes("hpath = '/概念笔记(N)/归档/工具旧稿/个人工具总管'")) {
          return json({ code: 0, msg: '', data: [docs['doc-tools']] })
        }
        if (stmt.includes('hpath LIKE')) {
          return json({ code: 0, msg: '', data: [docs['doc-proj-1'], docs['doc-proj-2'], docs['doc-empty']] })
        }
        const exact = /hpath = '((?:[^']|'')+)'/.exec(stmt)
        if (exact) {
          const hpath = exact[1].replace(/''/g, "'")
          const found = toolDocs.get(hpath) || Object.values(docs).find((item) => item.hpath === hpath)
          return json({ code: 0, msg: '', data: found ? [found] : [] })
        }
        return json({ code: 0, msg: '', data: [] })
      }
      if (url.pathname === '/api/block/getBlockKramdown') {
        const dynamic = [...toolDocs.values()].find((item) => item.id === body.id)
        if (dynamic) return json({ code: 0, msg: '', data: { kramdown: dynamic.kramdown || '' } })
        const doc = Object.values(docs).find((item) => item.id === body.id)
        return json({ code: 0, msg: '', data: { kramdown: doc?.kramdown || '' } })
      }
      if (url.pathname === '/api/av/getAttributeView') {
        return json({ code: 0, msg: '', data: { av: TOOL_AV } })
      }
      if (url.pathname === '/api/filetree/createDocWithMd') {
        const hpath = body.path
        const id = `tool-doc-${toolDocSeq++}`
        toolDocs.set(hpath, {
          id,
          box: body.notebook,
          path: `/mock/${id}.sy`,
          hpath,
          content: hpath.split('/').filter(Boolean).pop(),
          kramdown: body.markdown || '',
        })
        return json({ code: 0, msg: '', data: id })
      }
      if (url.pathname === '/api/block/updateBlock') {
        const dynamic = [...toolDocs.values()].find((item) => item.id === body.id)
        if (dynamic) dynamic.kramdown = body.data || ''
        const staticDoc = Object.values(docs).find((item) => item.id === body.id)
        if (staticDoc) staticDoc.kramdown = body.data || ''
        return json({ code: 0, msg: '', data: null })
      }
      if (url.pathname === '/api/setting/patch') {
        if (body.ai?.mcp?.servers) {
          conf.ai.mcp.servers = body.ai.mcp.servers.map((server) =>
            server.id ? server : { ...server, id: 'siyuan-server-e2e' },
          )
          persistConf()
        }
        if (body.ai?.agent?.approvalPolicy) {
          const policy = body.ai.agent.approvalPolicy
          conf.ai.agent.approvalPolicy = {
            ...policy,
            overrides: Object.fromEntries(
              Object.entries(policy.overrides || {}).map(([key, value]) => [key, { default: value.default, actions: value.actions || {} }]),
            ),
          }
          persistConf()
        }
        return json({ code: 0, msg: '', data: null })
      }
      if (url.pathname === '/api/ai/lsCapabilities') {
        const server = conf.ai.mcp.servers.find((item) => item.name === 'mempalace')
        const caps = server
          ? HUB_TOOLS.map((tool) => ({
              id: `mcp/backend/${server.id}/${tool.name}`,
              name: `mcp_mempalace_${tool.name}`,
              source: 'mcp',
              ownerId: server.id,
              ownerName: 'mempalace',
              runtime: 'mcp',
              effects: {},
              available: true,
            }))
          : []
        return json({ code: 0, msg: '', data: caps })
      }
      return json({ code: 404, msg: `unknown path ${url.pathname}`, data: null }, 404)
    })
  })
  return { server, drawers, conf, confFile }
}

test('命令行端到端：init → sync → review → upgrade → setup → doctor', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-e2e-'))
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const workspace = path.join(root, 'siyuan')
  const configDir = path.join(home, '.config', 'siyuan')
  const opencodeDir = path.join(home, '.config', 'opencode')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  mkdirSync(path.join(workspace, 'data', 'ai'), { recursive: true })
  mkdirSync(path.join(workspace, 'conf'), { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(opencodeDir, { recursive: true })
  mkdirSync(path.join(profileDir, 'node_modules', 'dsh-hunyi'), { recursive: true })

  writeFileSync(path.join(configDir, 'workspace.json'), JSON.stringify([workspace]))
  const siyuanAgents = path.join(workspace, 'data', 'ai', 'AGENTS.md')
  writeFileSync(siyuanAgents, '# SiYuan Agent\n\n- keep me\n')
  const opencodeAgents = path.join(opencodeDir, 'AGENTS.md')
  const opencodeConfig = path.join(opencodeDir, 'opencode.json')
  writeFileSync(opencodeAgents, '# OpenCode\n\n- keep me\n')
  writeFileSync(opencodeConfig, JSON.stringify({ mcp: { servers: {} } }, null, 2) + '\n')

  // 假 dsh CLI 与 profile（doctor 用）
  const fakeBin = path.join(root, 'bin')
  mkdirSync(fakeBin, { recursive: true })
  const dumpConfigFile = path.join(root, 'dump-config.yml')
  writeFileSync(dumpConfigFile, [
    '- id: hunyi-mempalace',
    "  name: '@deepseek-ai/dsh-mcp-client'",
    '  config:',
    '    serverName: mempalace',
    '    transport: streamable-http',
    '    url: http://127.0.0.1:8765/mcp',
    '    reconnect:',
    '      enabled: true',
    '    toolLoading: on-demand',
    '    failOnStartupError: false',
    '- id: hunyi',
    '  name: dsh-hunyi',
    '  config:',
    '    pointer:',
    '      enabled: true',
    '',
  ].join('\n'))
  const fakeDsh = path.join(fakeBin, 'dsh')
  writeFileSync(fakeDsh, `#!/bin/sh
if [ "$1" = "-V" ]; then printf '0.4.0-rc.2\\n'; exit 0; fi
if [ "$1" = "--profile" ] && [ "$3" = "--dump-config" ]; then cat "$DUMP_CONFIG_FILE"; exit 0; fi
exit 1
`)
  chmodSync(fakeDsh, 0o755)
  // 防止测试受开发机上真实 MemPalace 进程影响：单写者检查看到固定的一个 hub 进程
  const fakePs = path.join(fakeBin, 'ps')
  writeFileSync(fakePs, '#!/bin/sh\nprintf "  123 /usr/local/bin/mempalace serve --host 127.0.0.1 --port 8765\\n"\n')
  chmodSync(fakePs, 0o755)
  writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: { 'dsh-hunyi': 'link:../../../dsh-hunyi' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-hunyi'] } },
  }))
  writeFileSync(path.join(profileDir, 'node_modules', 'dsh-hunyi', 'package.json'), JSON.stringify({ name: 'dsh-hunyi', version: '0.1.0' }))
  writeFileSync(path.join(profileDir, 'node_modules', 'dsh-hunyi', 'index.js'), 'export function apply() {}\n')
  writeFileSync(path.join(profileDir, 'node_modules', 'dsh-hunyi', 'cordis.patch.yml'), '- insert: []\n')

  // 审计日志（用于 review/upgrade）
  const logDir = path.join(dshHome, 'hunyi', 'logs')
  mkdirSync(logDir, { recursive: true })
  const now = new Date()
  const auditMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const recentTs = new Date(now.getTime() - 3600 * 1000).toISOString()
  writeFileSync(path.join(logDir, `${auditMonth}.jsonl`), [
    JSON.stringify({ ts: recentTs, agent: 'dsh', session: 'e2e', tool: 'mcp__mempalace__load_tools', kind: 'read', gate: 'allow', result: 'ok', durationMs: 10 }),
    JSON.stringify({ ts: recentTs, agent: 'dsh', session: 'e2e', tool: 'mcp__mempalace__mempalace_search', kind: 'read', gate: 'allow', result: 'ok', durationMs: 20 }),
    JSON.stringify({ ts: recentTs, agent: 'dsh', session: 'e2e', tool: 'mcp__mempalace__mempalace_update_drawer', kind: 'write', gate: 'ask', result: 'ok', durationMs: 30, target: 'drawer:x' }),
  ].join('\n') + '\n')

  const mock = createMockServer({ workspace })
  await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve))
  const port = mock.server.address().port
  const baseUrl = `http://127.0.0.1:${port}`
  writeFileSync(path.join(configDir, 'port.json'), JSON.stringify({ '1': String(port) }))

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    DSH_HOME: dshHome,
    HUNYI_HUB_URL: baseUrl,
    HUNYI_DSH_BIN: fakeDsh,
    DUMP_CONFIG_FILE: dumpConfigFile,
    SIYUAN_CONFIG_DIR: configDir,
    SIYUAN_WORKSPACE: workspace,
    HUNYI_OPENCODE_AGENTS: opencodeAgents,
    HUNYI_OPENCODE_CONFIG: opencodeConfig,
    PATH: `${fakeBin}:/usr/bin:/bin`,
  }

  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
  const expectOk = async (args) => {
    const result = await run(args)
    assert.equal(result.status, 0, `command failed: hunyi ${args.join(' ')}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
    return result
  }

  try {
    const help = await expectOk(['help'])
    assert.match(help.stdout, /hunyi review/)
    assert.match(help.stdout, /hunyi upgrade/)

    const init = await expectOk(['init', '--yes'])
    assert.match(init.stdout, /新增 8 个 key|完成：新增 8/)
    assert.equal(mock.drawers.length, 9)

    const dryInit = await expectOk(['init', '--dry-run'])
    assert.match(dryInit.stdout, /全部 hunyi\/\* 种子 key 已存在/)

    const sync = await expectOk(['sync', 'siyuan', '--yes'])
    assert.match(sync.stdout, /已写入并读回校验：hunyi\/tools/)
    assert.match(sync.stdout, /已写入并读回校验：hunyi\/projects/)
    const toolsDrawer = mock.drawers.find((d) => d.metadata?.source_file === 'hunyi/tools')
    const projectsDrawer = mock.drawers.find((d) => d.metadata?.source_file === 'hunyi/projects')
    assert.match(toolsDrawer.content, /### E2E 工具 A/)
    assert.match(projectsDrawer.content, /### E2E 项目一/)
    assert.match(projectsDrawer.content, /### E2E 项目二完成/)
    assert.ok(!projectsDrawer.content.includes('空容器'))

    const drySync = await expectOk(['sync', 'siyuan', '--dry-run'])
    assert.match(drySync.stdout, /已是最新/)

    const review = await expectOk(['review', '--yes', '--days', '7', '--conclusion', 'E2E 周回顾结论：先收尾'])
    assert.match(review.stdout, /已写入并读回校验：hunyi\/log/)
    assert.match(review.stdout, /已写入并读回校验：hunyi\/review/)
    const logDrawer = mock.drawers.find((d) => d.metadata?.source_file === 'hunyi/log')
    const reviewDrawer = mock.drawers.find((d) => d.metadata?.source_file === 'hunyi/review')
    assert.match(logDrawer.content, /周回顾摘要/)
    assert.match(logDrawer.content, /共 3 次/)
    assert.match(reviewDrawer.content, /E2E 周回顾结论：先收尾/)

    const dryReview = await expectOk(['review', '--dry-run', '--days', '7', '--conclusion', 'E2E 周回顾结论：先收尾'])
    assert.match(dryReview.stdout, /已是最新/)

    const upgrade = await expectOk(['upgrade', '--yes', '--days', '30'])
    assert.match(upgrade.stdout, /principles-empty/)
    assert.match(upgrade.stdout, /仅记录升级提案，未自动修改任何规则/)
    assert.match(reviewDrawer.content, /升级提案/)

    const dryUpgrade = await expectOk(['upgrade', '--dry-run', '--days', '30'])
    assert.match(dryUpgrade.stdout, /已是最新/)

    const upgradeJson = await expectOk(['upgrade', '--json', '--days', '30'])
    const evidence = JSON.parse(upgradeJson.stdout)
    assert.equal(evidence.days, 30)
    assert.equal(evidence.counts.projects, 2)
    assert.ok(Array.isArray(evidence.proposals))

    const proposalsFile = path.join(root, 'proposals.json')
    writeFileSync(proposalsFile, JSON.stringify({
      proposals: [{
        id: 'e2e-apply',
        source: 'e2e 证据',
        finding: '补充原则条目',
        proposal: '写入一条经确认的测试原则',
        diff: 'hunyi/principles 新增一条',
        risk: '低',
        apply: {
          key: 'hunyi/principles',
          content: '# 浑仪 · 原则（hunyi/principles）\n\n## 条目\n\n### P-E2E · 测试原则\n- 原文：先验证再行动\n',
        },
      }],
    }))
    const applyDry = await expectOk(['upgrade', 'apply', proposalsFile, '--dry-run'])
    assert.match(applyDry.stdout, /would-apply|差异：/)
    const applyReal = await expectOk(['upgrade', 'apply', proposalsFile, '--yes'])
    assert.match(applyReal.stdout, /已写入并读回校验：hunyi\/principles/)
    const principlesDrawer = mock.drawers.find((d) => d.metadata?.source_file === 'hunyi/principles')
    assert.match(principlesDrawer.content, /P-E2E · 测试原则/)

    const auditImport = await expectOk(['audit', 'import', '--days', '30'])
    assert.match(auditImport.stdout, /外部会话审计导入/)

    const dashboardFile = path.join(root, 'dashboard.html')
    const snapshotFile = path.join(root, 'snapshot.json')
    const dashboard = await expectOk(['dashboard', '--output', dashboardFile, '--snapshot', snapshotFile])
    assert.match(dashboard.stdout, /浑仪看板已生成/)
    assert.match(dashboard.stdout, /看板加载时间/)
    assert.ok(existsSync(dashboardFile))
    assert.ok(existsSync(snapshotFile))
    assert.match(readFileSync(dashboardFile, 'utf8'), /浑仪看板/)
    assert.match(readFileSync(dashboardFile, 'utf8'), /E2E 项目一/)
    const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'))
    assert.equal(snapshot.counts.projects, 2)
    assert.equal(snapshot.counts.principles, 1)

    const probe = await expectOk(['doctor', '--probe'])
    assert.match(probe.stdout, /浑仪验证用例/)

    const setupOpenCode = await expectOk(['setup', 'opencode', '--yes'])
    assert.match(setupOpenCode.stdout, /已读回校验/)
    const ocConfig = JSON.parse(readFileSync(opencodeConfig, 'utf8'))
    assert.equal(ocConfig.mcp.servers.mempalace.type, 'remote')
    assert.equal(ocConfig.mcp.servers.mempalace.url, `${baseUrl}/mcp`)
    assert.ok(ocConfig.permissions.some((rule) => rule.action === 'mempalace_*' && rule.effect === 'ask'))
    assert.ok(readFileSync(opencodeAgents, 'utf8').includes('<!-- hunyi:begin -->'))
    const opencodeCommand = path.join(opencodeDir, 'commands', 'hunyi.md')
    assert.ok(existsSync(opencodeCommand))
    assert.match(readFileSync(opencodeCommand, 'utf8'), /hunyi\/core/)
    const dryOpenCode = await expectOk(['setup', 'opencode', '--dry-run'])
    assert.match(dryOpenCode.stdout, /均已是最新/)

    const setupSiyuan = await expectOk(['setup', 'siyuan', '--yes'])
    assert.match(setupSiyuan.stdout, /已读回校验/)
    const conf = JSON.parse(readFileSync(mock.confFile, 'utf8'))
    assert.equal(conf.ai.mcp.servers[0].name, 'mempalace')
    assert.equal(conf.ai.mcp.servers[0].url, `${baseUrl}/mcp`)
    const overrideValues = Object.values(conf.ai.agent.approvalPolicy.overrides)
    assert.ok(overrideValues.some((item) => item.default === 'confirm'))
    assert.ok(overrideValues.some((item) => item.default === 'allow'))
    assert.ok(readFileSync(siyuanAgents, 'utf8').includes('<!-- hunyi:begin -->'))
    const drySiyuan = await expectOk(['setup', 'siyuan', '--dry-run'])
    assert.match(drySiyuan.stdout, /均已是最新/)

    const doctor = await expectOk(['doctor', '--profile', 'desktop', '--json'])
    const report = JSON.parse(doctor.stdout)
    assert.equal(report.ok, true)
    assert.equal(report.adapters.find((a) => a.name === 'opencode').status, 'active')
    assert.equal(report.adapters.find((a) => a.name === 'siyuan').status, 'active')
    assert.deepEqual(report.adapters.find((a) => a.name === 'opencode').capabilities, ['inject', 'mcp', 'gate', 'audit'])
    assert.deepEqual(report.adapters.find((a) => a.name === 'siyuan').capabilities, ['inject', 'mcp', 'gate', 'audit'])
    assert.ok(report.checks.some((check) => check.id === 'opencode-gate' && check.status === 'ok'))
    assert.ok(report.checks.some((check) => check.id === 'opencode-command' && check.status === 'ok'))
    assert.ok(report.checks.some((check) => check.id === 'siyuan-gate' && check.status === 'ok'))
  } finally {
    await new Promise((resolve) => mock.server.close(resolve))
  }
})
