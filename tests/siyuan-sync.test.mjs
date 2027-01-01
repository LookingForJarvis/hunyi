import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { sink } from './helpers/mock-hub.mjs'
import {
  extractPrincipleCandidates,
  loadSyncSourcesConfig,
  mergePrincipleFields,
  mergeProjectFields,
  mergeToolFields,
  planSectionMerge,
  readSiyuanPrinciples,
  readSiyuanProjects,
  readSiyuanTools,
  runSyncSiyuan,
  SIYUAN_SYNC_SOURCES,
} from '../dsh-hunyi/src/siyuan-sync.js'

const TOOL_SEED = `# 浑仪 · 工具注册表（hunyi/tools）

## 字段
| 字段 | 说明 |
| --- | --- |
| 名称 | 工具全名 |

## 工具

（尚未登记工具）
`

const PROJECT_SEED = `# 浑仪 · 项目与待办（hunyi/projects）

## 约定
- 名称、状态、下一步、卡点。

## 项目

### 手工项目
- 名称：手工项目
- 状态：进行中
- 下一步：人工维护
`

const PRINCIPLE_SEED = `# 浑仪 · 原则（hunyi/principles）

## 使用约定
- 每条原则记录：id、原文/出处、可操作表述、偏离信号、适用复查点。

## 条目
（暂无经确认的原则条目）
`

function makeFixture(options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hunyi-sync-'))
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'siyuan')
  const configDir = path.join(home, '.config', 'siyuan')
  const dshHome = path.join(home, '.dsh')
  mkdirSync(path.join(workspace, 'conf'), { recursive: true })
  mkdirSync(path.join(workspace, 'data', 'ai'), { recursive: true })
  mkdirSync(configDir, { recursive: true })
  writeFileSync(path.join(configDir, 'workspace.json'), JSON.stringify([workspace]))
  writeFileSync(path.join(configDir, 'port.json'), JSON.stringify({ '1': '51676' }))
  writeFileSync(path.join(workspace, 'conf', 'conf.json'), JSON.stringify({
    system: { workspaceDir: workspace },
    ai: { mcp: { servers: [] }, agent: { approvalPolicy: { default: 'risk', overrides: {} } } },
  }))

  const docs = {
    'doc-tools': {
      id: 'doc-tools',
      hpath: '/概念笔记(N)/归档/工具旧稿/个人工具总管',
      content: '个人工具总管',
      kramdown: '<div data-type="NodeAttributeView" data-av-id="av-tools"></div>\n',
    },
    'doc-proj-1': {
      id: 'doc-proj-1',
      hpath: '/项目/项目一',
      content: '项目一',
      updated: '20261230120000',
      kramdown: '# 项目一\n\n> 项目一的摘要\n\n下一步：做 A\n卡点：等接口\n',
    },
    'doc-proj-2': {
      id: 'doc-proj-2',
      hpath: '/项目/项目二完成',
      content: '项目二完成',
      updated: '20261231123000',
      kramdown: '# 项目二完成\n\n> 已交付并合并\n',
    },
    'doc-empty': {
      id: 'doc-empty',
      hpath: '/项目/空容器',
      content: '空容器',
      updated: '20261201000000',
      kramdown: '# 空容器\n\n',
    },
  }

  const av = {
    id: 'av-tools',
    name: '个人工具总管',
    keyValues: [
      {
        key: { name: '名称', type: 'block' },
        values: [
          { id: 'r1', blockID: 'row-1', type: 'block', block: { content: '工具A' } },
          { id: 'r2', blockID: 'row-2', type: 'block', block: { content: '工具B' } },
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
          { blockID: 'row-1', type: 'text', text: { content: '做 A 的工具' } },
          { blockID: 'row-2', type: 'text', text: { content: '做 B 的服务' } },
        ],
      },
      {
        key: { name: '状态', type: 'select' },
        values: [
          { blockID: 'row-1', type: 'select', mSelect: [{ content: '在用' }] },
          { blockID: 'row-2', type: 'select', mSelect: [{ content: '待评估' }] },
        ],
      },
      {
        key: { name: '链接', type: 'url' },
        values: [
          { blockID: 'row-1', type: 'url', url: { content: 'https://example.test/a' } },
          { blockID: 'row-2', type: 'url', url: { content: 'https://example.test/b' } },
        ],
      },
    ],
  }

  const drawers = new Map([
    ['drawer-tools', { id: 'drawer-tools', key: 'hunyi/tools', content: TOOL_SEED }],
    ['drawer-projects', { id: 'drawer-projects', key: 'hunyi/projects', content: options.projectSeed || PROJECT_SEED }],
    ['drawer-principles', { id: 'drawer-principles', key: 'hunyi/principles', content: PRINCIPLE_SEED }],
  ])
  if (options.toolsSeed) drawers.get('drawer-tools').content = options.toolsSeed
  if (options.emptyToolsAv) av.keyValues = []
  if (options.singleToolAv) {
    for (const kv of av.keyValues) {
      kv.values = (kv.values || []).filter((value) => (value.blockID || value.rowID) === 'row-1')
    }
  }

  const hubCalls = []
  const siyuanCalls = []
  const toolDocs = new Map()
  toolDocs.set('/概念笔记(N)/工具', {
    id: 'doc-tools-root',
    box: 'box-knowledge',
    path: '/box-knowledge/root.sy',
    hpath: '/概念笔记(N)/工具',
    content: '工具',
    kramdown: '# 工具\n',
  })
  let toolDocSeq = 1
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    if (target.startsWith('http://127.0.0.1:8765')) {
      if (target.endsWith('/healthz')) return new Response('ok', { status: 200 })
      const message = JSON.parse(init.body)
      if (message.method === 'initialize') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0', id: message.id,
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mempalace' } },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (message.method === 'tools/call') {
        const { name, arguments: args } = message.params
        hubCalls.push({ name, args })
        const reply = (result) => new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
          status: 200, headers: { 'content-type': 'application/json' },
        })
        if (name === 'mempalace_list_drawers') {
          const list = [...drawers.values()].map((d) => ({
            drawer_id: d.id,
            wing: 'wing_hunyi',
            room: 'technical',
            content_preview: d.content.slice(0, 120),
            metadata: { source_file: d.key, wing: 'wing_hunyi', room: 'technical' },
          }))
          return reply({ content: [{ type: 'text', text: JSON.stringify({ drawers: list, total: list.length }) }] })
        }
        if (name === 'mempalace_get_drawer') {
          const drawer = drawers.get(args.drawer_id)
          if (!drawer) return reply({ isError: true, content: [{ type: 'text', text: 'not found' }] })
          return reply({ content: [{ type: 'text', text: JSON.stringify({ drawer_id: drawer.id, content: drawer.content }) }] })
        }
        if (name === 'mempalace_update_drawer') {
          const drawer = drawers.get(args.drawer_id)
          if (!drawer) return reply({ isError: true, content: [{ type: 'text', text: 'not found' }] })
          drawer.content = args.content
          return reply({ content: [{ type: 'text', text: JSON.stringify({ success: true, drawer_id: drawer.id }) }] })
        }
      }
      throw new Error(`unexpected hub call ${message.method}`)
    }

    const apiPath = new URL(target).pathname
    const body = init.body ? JSON.parse(init.body) : {}
    siyuanCalls.push({ apiPath, body })
    const ok = (data) => new Response(JSON.stringify({ code: 0, msg: '', data }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
    if (apiPath === '/api/system/getConf') {
      return ok({ conf: { system: { workspaceDir: workspace }, ai: { mcp: { servers: [] }, agent: { approvalPolicy: { default: 'risk', overrides: {} } } } } })
    }
    if (apiPath === '/api/query/sql') {
      const stmt = body.stmt
      if (stmt.includes("hpath = '/概念笔记(N)/归档/工具旧稿/个人工具总管'")) {
        return ok([docs['doc-tools']])
      }
      if (stmt.includes('hpath LIKE')) {
        return ok([docs['doc-proj-1'], docs['doc-proj-2'], docs['doc-empty']])
      }
      const exact = /hpath = '((?:[^']|'')+)'/.exec(stmt)
      if (exact) {
        const hpath = exact[1].replace(/''/g, "'")
        const found = toolDocs.get(hpath) || Object.values(docs).find((item) => item.hpath === hpath)
        return ok(found ? [found] : [])
      }
      return ok([])
    }
    if (apiPath === '/api/block/getBlockKramdown') {
      const dynamic = [...toolDocs.values()].find((item) => item.id === body.id)
      if (dynamic) return ok({ kramdown: dynamic.kramdown || '' })
      const doc = Object.values(docs).find((item) => item.id === body.id)
      return ok({ kramdown: doc?.kramdown || '' })
    }
    if (apiPath === '/api/av/getAttributeView') {
      return ok({ av })
    }
    if (apiPath === '/api/filetree/createDocWithMd') {
      const hpath = body.path
      const id = `tool-doc-${toolDocSeq++}`
      const title = hpath.split('/').filter(Boolean).pop()
      toolDocs.set(hpath, {
        id,
        box: body.notebook,
        path: `/mock/${id}.sy`,
        hpath,
        content: title,
        kramdown: body.markdown || '',
      })
      return ok(id)
    }
    if (apiPath === '/api/block/updateBlock') {
      const doc = [...toolDocs.values()].find((item) => item.id === body.id)
      if (!doc) return ok(null)
      doc.kramdown = body.data || ''
      return ok(null)
    }
    throw new Error(`unexpected siyuan api ${apiPath}`)
  }

  const env = {
    HOME: home,
    DSH_HOME: dshHome,
    SIYUAN_CONFIG_DIR: configDir,
    SIYUAN_WORKSPACE: workspace,
    PATH: '/usr/bin:/bin',
  }
  return { root, home, workspace, dshHome, env, fetchImpl, hubCalls, siyuanCalls, drawers, av, docs, toolDocs }
}

test('planSectionMerge 只替换带来源标记的受管条目并保留手工条目', () => {
  const current = `# 示例

## 工具

### 手工工具
- 名称：手工工具
- 状态：在用

### 旧受管工具
- 名称：旧受管工具
- 状态：在用
- 来源：思源 /旧路径

（尚未登记工具）
`
  const plan = planSectionMerge(current, {
    heading: '工具',
    placeholder: '（尚未登记工具）',
    fieldOrder: ['名称', '状态', '备注'],
    entries: [
      { name: '工具A', fields: { 名称: '工具A', 状态: '在用', 备注: '来自新表', 来源: '思源 /工具/个人工具总管' } },
      { name: '旧受管工具', fields: { 名称: '旧受管工具', 状态: '待评估', 来源: '思源 /工具/个人工具总管' } },
    ],
  })
  assert.equal(plan.changed, true)
  assert.equal(plan.manualCount, 1)
  assert.deepEqual(plan.added, ['工具A'])
  assert.deepEqual(plan.updated, ['旧受管工具'])
  assert.deepEqual(plan.removed, [])
  assert.match(plan.content, /### 手工工具/)
  assert.match(plan.content, /### 工具A/)
  assert.match(plan.content, /- 名称：工具A/)
  assert.match(plan.content, /- 状态：待评估/)
  assert.ok(!plan.content.includes('来源：思源 /旧路径'))

  const removed = planSectionMerge(plan.content, {
    heading: '工具',
    placeholder: '（尚未登记工具）',
    fieldOrder: ['名称', '状态'],
    entries: [{ name: '工具A', fields: { 名称: '工具A', 状态: '在用', 来源: '思源 /工具/个人工具总管' } }],
  })
  assert.deepEqual(removed.removed, ['旧受管工具'])
  assert.ok(!removed.content.includes('旧受管工具'))
  assert.ok(removed.content.includes('手工工具'))
})

test('extractPrincipleCandidates 从固定笔记提取原文/出处并跳过元数据', () => {
  const kramdown = `---
title: 格言
date: 2026-05-24
---

# 格言

> 测试原则一：先验证再行动，不要凭猜测下结论

- **测试原则二**：保持简单，聚焦当前目标
- [ ] 待办事项不应该成为原则

## 来源

- [1] https://example.test/source
`
  const items = extractPrincipleCandidates(kramdown, '/主题知识(K)/我的/个人素养与思维方法培养/格言')
  assert.equal(items.length, 2)
  assert.match(items[0].name, /^P-[0-9a-f]{8} · /)
  assert.match(items[0].fields['原文'], /先验证再行动/)
  assert.equal(items[0].fields['出处'], '思源 /主题知识(K)/我的/个人素养与思维方法培养/格言')
  assert.equal(items[0].fields['适用复查点'], '新建项目 / 项目更新 / 周回顾')
  assert.match(items[0].fields['偏离信号'], /待人工校准/)
  assert.match(items[1].fields['原文'], /^\*\*测试原则二\*\*/)
  assert.ok(!items.some((item) => item.fields['原文'].includes('https://')))
  assert.ok(!items.some((item) => item.fields['原文'].includes('待办事项')))
})

test('readSiyuanPrinciples 缺失固定笔记时跳过并报告', async () => {
  const client = {
    async post(apiPath) {
      if (apiPath === '/api/query/sql') return []
      return {}
    },
  }
  const result = await readSiyuanPrinciples(client)
  assert.equal(result.principles.length, 0)
  assert.equal(result.missing.length, 4)
  assert.ok(result.sources.every((source) => source.missing))
})

test('同步字段合并保留人工维护的项目进度与已校准原则', () => {
  const project = {
    name: '项目A',
    declared: { 下一步: false, 卡点: false },
    fields: {
      名称: '项目A',
      状态: '进行中',
      立项理由: '新摘要',
      下一步: '待补充',
      卡点: '无',
      最近更新: '2026-12-27',
      来源: '思源 /项目/项目A',
    },
  }
  const merged = mergeProjectFields(project, {
    状态: '完成',
    下一步: '人工维护的下一步',
    卡点: '等待外部评审',
    最近更新: '2026-12-31',
  })
  assert.equal(merged.fields['状态'], '完成')
  assert.equal(merged.fields['下一步'], '人工维护的下一步')
  assert.equal(merged.fields['卡点'], '等待外部评审')
  assert.equal(merged.fields['最近更新'], '2026-12-31')
  assert.equal(merged.fields['立项理由'], '新摘要')

  const declared = mergeProjectFields({ ...project, declared: { 下一步: true, 卡点: true }, fields: { ...project.fields, 下一步: '思源下一步', 卡点: '思源卡点' } }, { 下一步: '旧人工', 卡点: '旧人工' })
  assert.equal(declared.fields['下一步'], '思源下一步')
  assert.equal(declared.fields['卡点'], '思源卡点')

  const principle = {
    name: 'P-1 · 原则',
    fields: {
      原文: '原文',
      可操作表述: '原文',
      偏离信号: '待人工校准：...',
      适用复查点: '周回顾',
      来源: '思源 /原则',
    },
  }
  const calibrated = mergePrincipleFields(principle, {
    可操作表述: '人工改写的可操作表述',
    偏离信号: '当出现 X 时提醒',
    适用复查点: '新建项目 / 周回顾',
  })
  assert.equal(calibrated.fields['可操作表述'], '人工改写的可操作表述')
  assert.equal(calibrated.fields['偏离信号'], '当出现 X 时提醒')
  assert.equal(calibrated.fields['适用复查点'], '新建项目 / 周回顾')

  // 来源原文变化后，未人工校准（自动复制旧原文）的可操作表述应跟随新原文刷新
  const refreshed = mergePrincipleFields({
    name: 'P-2 · 原则',
    fields: {
      原文: '新原文：先验证再行动并记录结论',
      可操作表述: '新原文：先验证再行动并记录结论',
      偏离信号: '待人工校准：...',
      适用复查点: '周回顾',
      来源: '思源 /原则',
    },
  }, {
    原文: '旧原文：先验证再行动',
    可操作表述: '旧原文：先验证再行动',
    偏离信号: '待人工校准：旧信号',
    适用复查点: '周回顾 / 给建议',
  })
  assert.equal(refreshed.fields['可操作表述'], '新原文：先验证再行动并记录结论')
  assert.equal(refreshed.fields['适用复查点'], '周回顾')

  // 未校准的旧偏离信号/复查点属于自动提取内容，重新同步时跟随来源映射刷新
  const uncalibrated = mergePrincipleFields(principle, {
    可操作表述: '原文',
    偏离信号: '待人工校准：在「周回顾 / 给建议」复查点出现与该原则相反或未执行的做法',
    适用复查点: '周回顾 / 给建议',
  })
  assert.equal(uncalibrated.fields['偏离信号'], '待人工校准：...')
  assert.equal(uncalibrated.fields['适用复查点'], '周回顾')

  const tool = {
    name: '工具A',
    fields: {
      名称: '工具A',
      类别: '命令行',
      文档: '/概念笔记(N)/归档/工具旧稿/个人工具总管',
      来源: '思源 /概念笔记(N)/归档/工具旧稿/个人工具总管',
    },
  }
  const mergedTool = mergeToolFields(tool, {
    文档: '/自定义/文档',
    工程位置: '~/software/tool-a',
    启动命令: './start.sh',
    初始化: '运行安装脚本',
    自检: 'tool-a --version',
    恢复: '重装 tool-a',
    备注: '保留备注',
    个人偏好: '偏好用快捷键调用',
    升级: '每年检查一次版本',
  })
  assert.equal(mergedTool.fields['文档'], '/概念笔记(N)/归档/工具旧稿/个人工具总管')
  assert.equal(mergedTool.fields['工程位置'], '~/software/tool-a')
  assert.equal(mergedTool.fields['启动命令'], './start.sh')
  assert.equal(mergedTool.fields['初始化'], '运行安装脚本')
  assert.equal(mergedTool.fields['自检'], 'tool-a --version')
  assert.equal(mergedTool.fields['恢复'], '重装 tool-a')
  assert.equal(mergedTool.fields['备注'], '保留备注')
  assert.equal(mergedTool.fields['个人偏好'], '偏好用快捷键调用')
  assert.equal(mergedTool.fields['升级'], '每年检查一次版本')
  // 源表新增的文档字段优先于旧值
  const explicitDoc = mergeToolFields({ ...tool, fields: { ...tool.fields, 文档: '/新/文档' } }, { 文档: '/旧/文档', 个人偏好: '保留' })
  assert.equal(explicitDoc.fields['文档'], '/新/文档')
  assert.equal(explicitDoc.fields['个人偏好'], '保留')

  // AV 未显式提供文档时（docDefault）保留 Hunyi 侧手工维护的文档
  const defaultDoc = mergeToolFields({
    name: '工具B',
    docDefault: true,
    fields: { 名称: '工具B', 类别: '在线服务', 文档: '/默认/文档' },
  }, { 文档: '/手工/文档', 工程位置: '~/software/b' })
  assert.equal(defaultDoc.fields['文档'], '/手工/文档')
  assert.equal(defaultDoc.fields['工程位置'], '~/software/b')
  assert.equal('docDefault' in defaultDoc, false)
})

test('planSectionMerge 保留受管章节之外的原始空行与内容', () => {
  const current = '# 示例\n\n\n## 说明\n\n保留空行\n\n\n## 工具\n\n### 手工工具\n- 名称：手工工具\n\n\n## 尾部\n\n\n结束\n'
  const plan = planSectionMerge(current, {
    heading: '工具',
    placeholder: '（尚未登记工具）',
    fieldOrder: ['名称'],
    entries: [{ name: '工具A', fields: { 名称: '工具A', 来源: '思源 /工具/个人工具总管' } }],
  })
  assert.equal(plan.changed, true)
  assert.ok(plan.content.includes('## 说明\n\n保留空行\n\n\n## 工具'))
  assert.ok(plan.content.includes('## 尾部\n\n\n结束'))
  assert.match(plan.content, /### 工具A/)
})

test('readSiyuanTools 默认文档标记与手工文档保留', async () => {
  const fx = makeFixture()
  const client = {
    async post(apiPath, body) {
      const response = await fx.fetchImpl(`http://127.0.0.1:51676${apiPath}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      return (await response.json()).data
    },
  }
  const result = await readSiyuanTools(client)
  assert.equal(result.tools[0].docDefault, true)
})

test('同步空识别保护：识别为 0 时拒绝移除现有受管条目', async () => {
  const toolsSeed = `# 浑仪 · 工具注册表（hunyi/tools）\n\n## 工具\n\n### 旧工具\n- 名称：旧工具\n- 类别：命令行\n- 状态：在用\n- 来源：思源 /概念笔记(N)/工具/旧稿与归档/个人工具总管\n`
  const fx = makeFixture({ toolsSeed, emptyToolsAv: true })
  const out = sink()
  await assert.rejects(
    () => runSyncSiyuan({ env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, only: 'tools', yes: true, stdout: out }),
    /识别结果为 0.*--allow-shrink/,
  )
  assert.equal(fx.hubCalls.filter((call) => call.name === 'mempalace_update_drawer').length, 0)
})

test('项目归档目录识别与 deriveStatus 收紧', async () => {
  const { __test } = await import('../dsh-hunyi/src/siyuan-sync.js')
  assert.equal(__test.deriveStatus('项目X', '状态：里程碑达成', '/项目/项目X'), '进行中')
  assert.equal(__test.deriveStatus('项目X', '已完成并交付', '/项目/项目X'), '完成')
  assert.equal(__test.deriveStatus('项目X', '', '/项目/归档/项目X'), '归档')

  const client = {
    async post(apiPath, body) {
      if (apiPath !== '/api/query/sql') return {}
      assert.match(body.stmt, /项目\/归档/)
      return [{
        id: 'doc-archive',
        hpath: '/项目/归档/旧项目',
        content: '旧项目',
        updated: '20261230000000',
      }, {
        id: 'doc-archive-empty',
        hpath: '/项目/归档/空容器',
        content: '空容器',
        updated: '20261230000000',
      }]
    },
    async get() { return {} },
  }
  // 为 getBlockKramdown 单独提供 client 包装
  const wrapped = {
    async post(apiPath, body) {
      if (apiPath === '/api/block/getBlockKramdown') {
        return { kramdown: body.id === 'doc-archive' ? '# 旧项目\n\n> 项目摘要\n' : '# 空容器\n\n' }
      }
      return client.post(apiPath, body)
    },
  }
  const result = await readSiyuanProjects(wrapped)
  assert.equal(result.projects.length, 1)
  assert.equal(result.projects[0].name, '旧项目')
  assert.equal(result.projects[0].fields['状态'], '归档')
  assert.equal(result.projects[0].archivedByPath, true)
  assert.equal(result.skipped.length, 1)
  const merged = mergeProjectFields(result.projects[0], { 状态: '进行中', 下一步: '人工下一步' })
  assert.equal(merged.fields['状态'], '归档')
  assert.equal(merged.fields['下一步'], '人工下一步')
})

test('原则同步来源映射只使用三个固定复查点，不含给建议', () => {
  const kramdown = '# 原则\n\n> 测试原则：先验证再行动，不要凭猜测下结论\n'
  const items = extractPrincipleCandidates(kramdown, '/主题知识(K)/我的/个人素养与思维方法培养')
  assert.equal(items.length, 1)
  assert.equal(items[0].fields['适用复查点'], '周回顾')
  for (const item of items) assert.ok(!item.fields['适用复查点'].includes('给建议'))
})

test('readSiyuanTools 按固定路径解析 AttributeView 行', async () => {
  const fx = makeFixture()
  const client = {
    async post(apiPath, body) {
      const response = await fx.fetchImpl(`http://127.0.0.1:51676${apiPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return (await response.json()).data
    },
  }
  const result = await readSiyuanTools(client)
  assert.equal(result.tools.length, 2)
  assert.equal(result.tools[0].name, '工具A')
  assert.equal(result.tools[0].fields['类别'], '命令行')
  assert.equal(result.tools[0].fields['链接'], 'https://example.test/a')
  assert.equal(result.tools[0].fields['文档'], '/概念笔记(N)/工具/命令行/工具A')
  assert.equal(result.tools[1].fields['文档'], '/概念笔记(N)/工具/在线服务/工具B')
  assert.equal(result.tools[0].fields['来源'], '思源 /概念笔记(N)/归档/工具旧稿/个人工具总管')
  assert.equal(result.sources[0].avId, 'av-tools')
  assert.equal(result.sources[0].count, 2)
})

test('readSiyuanProjects 来源计数按直接子文档统计，归档项目不重复计入项目目录', async () => {
  const rows = [
    { id: 'd1', hpath: '/项目/普通项目', content: '普通项目', updated: '20261230000000' },
    { id: 'd2', hpath: '/项目/归档/旧项目', content: '旧项目', updated: '20261230000000' },
    { id: 'd3', hpath: '/项目/归档', content: '归档容器', updated: '20261230000000' },
  ]
  let stmt = ''
  const wrapped = {
    async post(apiPath, body) {
      if (apiPath === '/api/query/sql') {
        stmt = body.stmt
        return rows
      }
      if (apiPath === '/api/block/getBlockKramdown') {
        return { kramdown: body.id === 'd3' ? '# 归档容器\n\n有正文的目录容器\n' : `# 项目\n\n> 摘要 ${body.id}\n` }
      }
      return {}
    },
  }
  const result = await readSiyuanProjects(wrapped)
  assert.equal(result.projects.length, 2)
  assert.deepEqual(result.sources.map((source) => [source.hpath, source.count]), [
    ['/项目', 1],
    ['/项目/归档', 1],
  ])
  assert.equal((stmt.match(/NOT LIKE/g) || []).length, 2)
  assert.ok(result.projects.some((project) => project.name === '旧项目' && project.fields['状态'] === '归档'))
})

test('同步骤降保护覆盖 2→1 边界，dry-run 只警告不抛错并可预览', async () => {
  const toolsSeed = `# 浑仪 · 工具注册表（hunyi/tools）

## 工具

### 工具A
- 名称：工具A
- 类别：命令行
- 状态：在用
- 来源：思源 /概念笔记(N)/归档/工具旧稿/个人工具总管

### 工具B
- 名称：工具B
- 类别：在线服务
- 状态：在用
- 来源：思源 /概念笔记(N)/归档/工具旧稿/个人工具总管
`
  const fx = makeFixture({ toolsSeed, singleToolAv: true })
  const dryOut = sink()
  const dry = await runSyncSiyuan({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, only: 'tools', dryRun: true, stdout: dryOut,
  })
  assert.equal(dry.code, 0)
  assert.ok(dry.warnings.some((warning) => /骤降（2 → 1）/.test(warning)))
  assert.match(dryOut.text, /dry-run 未写入/)
  assert.equal(fx.hubCalls.filter((call) => call.name === 'mempalace_update_drawer').length, 0)

  await assert.rejects(
    () => runSyncSiyuan({ env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, only: 'tools', yes: true, stdout: sink() }),
    /骤降（2 → 1）.*--allow-shrink/,
  )

  const allowed = await runSyncSiyuan({
    env: fx.env, dshHome: fx.dshHome, fetchImpl: fx.fetchImpl, only: 'tools', yes: true, allowShrink: true, stdout: sink(),
  })
  assert.equal(allowed.ok, true)
  assert.ok(!fx.drawers.get('drawer-tools').content.includes('### 工具B'))
})

test('自定义归档目录首次同步的归档项目状态为归档', async () => {
  const wrapped = {
    async post(apiPath, body) {
      if (apiPath === '/api/query/sql') {
        return [{ id: 'd-arch', hpath: '/项目/旧项目/老项目', content: '老项目', updated: '20261230000000' }]
      }
      if (apiPath === '/api/block/getBlockKramdown') return { kramdown: '# 老项目\n\n> 旧项目摘要\n' }
      return {}
    },
  }
  const result = await readSiyuanProjects(wrapped, {
    projectDirs: ['/项目'],
    projectArchiveDirs: ['/项目/旧项目'],
  })
  assert.equal(result.projects.length, 1)
  assert.equal(result.projects[0].fields['状态'], '归档')
  const merged = mergeProjectFields(result.projects[0], undefined)
  assert.equal(merged.fields['状态'], '归档')
})

test('readSiyuanProjects LIKE 查询转义目录名中的 %、_ 与反斜杠', async () => {
  let captured = ''
  const client = {
    async post(apiPath, body) {
      if (apiPath === '/api/query/sql') {
        captured = body.stmt
        return []
      }
      return {}
    },
  }
  await readSiyuanProjects(client, {
    projectDirs: ['/项目_100%\\x'],
    projectArchiveDirs: ['/项目_100%\\x/归档'],
  })
  assert.ok(captured.includes("ESCAPE '\\'"))
  assert.ok(captured.includes('项目\\_100\\%\\\\x/%'))
  assert.ok(captured.includes('项目\\_100\\%\\\\x/%/%'))
  assert.ok(!captured.includes('%\\\\x/\\%'))
})

test('runSyncSiyuan 预览/取消/确认识别 tools 与 projects 并保留手工条目', async () => {
  const fx = makeFixture()
  const out = sink()
  const dry = await runSyncSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    fetchImpl: fx.fetchImpl,
    dryRun: true,
    stdout: out,
    now: new Date(2026, 0, 1),
  })
  assert.equal(dry.code, 0)
  assert.equal(dry.changed, false)
  assert.equal(fx.drawers.get('drawer-tools').content, TOOL_SEED)
  assert.equal(fx.drawers.get('drawer-projects').content, PROJECT_SEED)
  assert.match(out.text, /识别 2 个工具/)
  assert.match(out.text, /识别 2 个项目/)
  assert.match(out.text, /跳过 1 个无正文目录容器/)
  assert.match(out.text, /思源工具文档（\/概念笔记\(N\)\/工具）：创建 2/)
  assert.match(out.text, /\[dry-run\]/)
  assert.equal(fx.hubCalls.filter((call) => call.name === 'mempalace_update_drawer').length, 0)

  const cancel = await runSyncSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    fetchImpl: fx.fetchImpl,
    confirm: async () => false,
    stdout: sink(),
  })
  assert.equal(cancel.cancelled, true)
  assert.equal(fx.hubCalls.filter((call) => call.name === 'mempalace_update_drawer').length, 0)

  const applied = await runSyncSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    fetchImpl: fx.fetchImpl,
    yes: true,
    stdout: sink(),
    now: new Date(2026, 0, 1),
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.changed, true)
  assert.equal(fx.hubCalls.filter((call) => call.name === 'mempalace_update_drawer').length, 2)
  // tools 抽屉、projects 抽屉、根文档索引
  assert.equal(applied.backups.length, 3)
  for (const backup of applied.backups) {
    assert.ok(existsSync(backup))
    assert.equal(statSync(backup).mode & 0o777, 0o600)
    assert.equal(statSync(path.dirname(backup)).mode & 0o777, 0o700)
  }
  assert.ok(applied.receipt && existsSync(applied.receipt))

  const toolsContent = fx.drawers.get('drawer-tools').content
  assert.match(toolsContent, /### 工具A/)
  assert.match(toolsContent, /- 类别：命令行/)
  assert.match(toolsContent, /- 文档：\/概念笔记\(N\)\/工具\/命令行\/工具A/)
  assert.match(toolsContent, /### 工具B/)
  assert.ok(!toolsContent.includes('（尚未登记工具）'))
  assert.ok(fx.toolDocs.has('/概念笔记(N)/工具/命令行/工具A'))
  assert.ok(fx.toolDocs.has('/概念笔记(N)/工具/在线服务/工具B'))
  assert.match(fx.toolDocs.get('/概念笔记(N)/工具/命令行/工具A').kramdown, /工具A/)
  assert.match(fx.toolDocs.get('/概念笔记(N)/工具').kramdown, /工具A/)
  assert.match(fx.toolDocs.get('/概念笔记(N)/工具').kramdown, /siyuan:\/\/blocks\/tool-doc-/)

  const projectsContent = fx.drawers.get('drawer-projects').content
  assert.match(projectsContent, /### 手工项目/)
  assert.match(projectsContent, /### 项目一/)
  assert.match(projectsContent, /- 状态：进行中/)
  assert.match(projectsContent, /- 立项理由：项目一的摘要/)
  assert.match(projectsContent, /- 下一步：做 A/)
  assert.match(projectsContent, /- 卡点：等接口/)
  assert.match(projectsContent, /- 最近更新：2026-12-30/)
  assert.match(projectsContent, /### 项目二完成/)
  assert.match(projectsContent, /- 状态：完成/)
  assert.ok(!projectsContent.includes('空容器'))

  const idempotent = await runSyncSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    fetchImpl: fx.fetchImpl,
    yes: true,
    stdout: sink(),
  })
  assert.equal(idempotent.changed, false)
})

test('--only 与异常输入', async () => {
  const fx = makeFixture()
  const onlyTools = await runSyncSiyuan({
    env: fx.env,
    dshHome: fx.dshHome,
    fetchImpl: fx.fetchImpl,
    only: 'tools',
    yes: true,
    stdout: sink(),
  })
  assert.equal(onlyTools.ok, true)
  assert.equal(fx.drawers.get('drawer-projects').content, PROJECT_SEED)
  assert.equal(fx.hubCalls.filter((call) => call.name === 'mempalace_update_drawer').length, 1)
  await assert.rejects(
    () => runSyncSiyuan({ env: fx.env, fetchImpl: fx.fetchImpl, only: 'bad', stdout: sink() }),
    /无效的 --only/,
  )
})

test('readSiyuanProjects 在项目表缺失时抛出可读错误', async () => {
  const fx = makeFixture()
  const client = {
    async post(apiPath, body) {
      if (apiPath === '/api/query/sql' && body.stmt.includes('hpath = ')) return []
      const response = await fx.fetchImpl(`http://127.0.0.1:51676${apiPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return (await response.json()).data
    },
  }
  await assert.rejects(() => readSiyuanTools(client), /思源工具表不存在/)
})

test('loadSyncSourcesConfig 支持状态文件与命令行来源覆盖', () => {
  const fx = makeFixture()
  const defaults = loadSyncSourcesConfig({ env: fx.env, dshHome: fx.dshHome })
  assert.deepEqual(defaults.toolRegistryPaths, SIYUAN_SYNC_SOURCES.toolRegistryPaths)
  assert.deepEqual(defaults.projectDirs, SIYUAN_SYNC_SOURCES.projectDirs)
  assert.deepEqual(defaults.principlePaths, SIYUAN_SYNC_SOURCES.principlePaths)

  const stateDir = path.join(fx.dshHome, 'hunyi', 'state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(path.join(stateDir, 'sync-sources.json'), JSON.stringify({
    toolRegistryPaths: ['/自定义/工具表'],
    projectDirs: ['/自定义/项目'],
    principlePaths: ['/自定义/原则'],
  }))
  const fromFile = loadSyncSourcesConfig({ env: fx.env, dshHome: fx.dshHome })
  assert.deepEqual(fromFile.toolRegistryPaths, ['/自定义/工具表'])
  assert.deepEqual(fromFile.projectDirs, ['/自定义/项目'])
  assert.deepEqual(fromFile.principlePaths, ['/自定义/原则'])

  const overridden = loadSyncSourcesConfig({
    env: fx.env,
    dshHome: fx.dshHome,
    toolPaths: ['/CLI/工具'],
    principlePaths: ['/CLI/原则A', '/CLI/原则B'],
  })
  assert.deepEqual(overridden.toolRegistryPaths, ['/CLI/工具'])
  assert.deepEqual(overridden.projectDirs, ['/自定义/项目'])
  assert.deepEqual(overridden.principlePaths, ['/CLI/原则A', '/CLI/原则B'])

  writeFileSync(path.join(stateDir, 'sync-sources.json'), '{invalid')
  assert.throws(() => loadSyncSourcesConfig({ env: fx.env, dshHome: fx.dshHome }), /无法解析/)
})
