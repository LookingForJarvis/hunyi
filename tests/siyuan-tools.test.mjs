import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  SIYUAN_TOOLS_ROOT,
  SIYUAN_TOOL_INDEX_HPATH,
  applySiyuanToolDocs,
  extractToolMarker,
  planSiyuanToolDocs,
  renderToolDoc,
  renderToolsIndex,
  toolDocHpath,
  toolDocName,
} from '../dsh-hunyi/src/siyuan-tools.js'

function makeSiyuanMock() {
  const docs = new Map()
  docs.set(SIYUAN_TOOLS_ROOT, {
    id: 'root',
    box: 'box-1',
    path: '/box-1/root.sy',
    hpath: SIYUAN_TOOLS_ROOT,
    content: '工具',
    kramdown: '# 工具\n',
  })
  let seq = 1
  const calls = []
  const client = {
    async post(apiPath, body = {}) {
      calls.push({ apiPath, body })
      if (apiPath === '/api/query/sql') {
        const match = /hpath = '((?:[^']|'')+)'/.exec(body.stmt || '')
        if (!match) return []
        const hpath = match[1].replace(/''/g, "'")
        const doc = docs.get(hpath)
        return doc ? [{ id: doc.id, box: doc.box, path: doc.path, hpath: doc.hpath, content: doc.content }] : []
      }
      if (apiPath === '/api/block/getBlockKramdown') {
        const doc = [...docs.values()].find((item) => item.id === body.id)
        return { kramdown: doc?.kramdown || '' }
      }
      if (apiPath === '/api/filetree/createDocWithMd') {
        const id = `doc-${seq++}`
        docs.set(body.path, {
          id,
          box: body.notebook,
          path: `/box-1/${id}.sy`,
          hpath: body.path,
          content: body.path.split('/').filter(Boolean).pop(),
          kramdown: body.markdown || '',
        })
        return id
      }
      if (apiPath === '/api/block/updateBlock') {
        const doc = [...docs.values()].find((item) => item.id === body.id)
        assert.ok(doc, `missing doc ${body.id}`)
        doc.kramdown = body.data || ''
        return null
      }
      throw new Error(`unexpected ${apiPath}`)
    },
  }
  return { docs, calls, client }
}

const ENTRIES = [
  {
    name: '工具A',
    fields: {
      名称: '工具A',
      类别: '命令行',
      用途: '测试工具',
      调用方式: 'tool-a',
      状态: '在用',
      工程位置: '~/software/tool-a',
      启动命令: './start.sh',
      个人偏好: '本地运行',
      来源: '设计',
    },
  },
  {
    name: '工具/斜杠',
    fields: {
      名称: '工具/斜杠',
      类别: '本地软件',
      用途: '测试斜杠',
      状态: '待评估',
      来源: '设计',
    },
  },
]

test('renderToolDoc / renderToolsIndex 包含哈希标记、字段与分类链接（根文档即总览）', () => {
  assert.equal(toolDocName('工具/斜杠'), '工具／斜杠')
  assert.equal(toolDocHpath(ENTRIES[1]), `${SIYUAN_TOOLS_ROOT}/本地软件/工具／斜杠`)
  const doc = renderToolDoc(ENTRIES[0])
  assert.match(doc, /<!-- hunyi:tool:sha256:[0-9a-f]{64} -->/)
  assert.match(doc, /工程位置/)
  assert.match(doc, /~\/software\/tool-a/)
  assert.match(doc, /启动命令/)
  assert.ok(extractToolMarker(doc))
  const index = renderToolsIndex(ENTRIES, new Map([['工具A', 'doc-9']]))
  assert.match(index, /<!-- hunyi:tools-index:sha256:[0-9a-f]{64} -->/)
  assert.match(index, /## 本地软件（1）/)
  assert.match(index, /## 命令行（1）/)
  assert.match(index, /\[工具A\]\(siyuan:\/\/blocks\/doc-9\)/)
  assert.equal(extractToolMarker(index, 'index').length, 64)
})

test('planSiyuanToolDocs / applySiyuanToolDocs 创建分类、工具文档与总览，幂等更新并备份', async () => {
  const mock = makeSiyuanMock()
  const plan1 = await planSiyuanToolDocs(mock.client, ENTRIES)
  assert.equal(plan1.ok, true)
  assert.equal(plan1.hasChanges, true)
  assert.equal(plan1.toolActions.filter((item) => item.action === 'create').length, 2)
  assert.deepEqual(plan1.categoryActions.map((item) => item.category).sort(), ['命令行', '本地软件'].sort())
  assert.equal(SIYUAN_TOOL_INDEX_HPATH, SIYUAN_TOOLS_ROOT)
  assert.equal(plan1.index.action, 'update')

  const dshHome = mkdtempSync(path.join(os.tmpdir(), 'hunyi-siyuan-tools-'))
  const now = new Date('2026-12-31T00:00:00.000Z')
  const applied = await applySiyuanToolDocs(mock.client, plan1, { dshHome, now })
  assert.equal(applied.changed, true)
  assert.equal(applied.categoryCreated.length, 2)
  assert.equal(applied.created.length, 2)
  assert.equal(applied.indexAction, 'update')
  assert.ok(mock.docs.has(`${SIYUAN_TOOLS_ROOT}/命令行/工具A`))
  assert.ok(mock.docs.has(`${SIYUAN_TOOLS_ROOT}/本地软件/工具／斜杠`))
  assert.ok(mock.docs.has(SIYUAN_TOOL_INDEX_HPATH))
  assert.match(mock.docs.get(SIYUAN_TOOL_INDEX_HPATH).kramdown, /工具\/斜杠/)
  assert.match(mock.docs.get(SIYUAN_TOOL_INDEX_HPATH).kramdown, /siyuan:\/\/blocks\/doc-/)

  // 幂等
  const plan2 = await planSiyuanToolDocs(mock.client, ENTRIES)
  assert.equal(plan2.hasChanges, false)
  assert.equal(plan2.index.action, 'unchanged')
  assert.ok(plan2.toolActions.every((item) => item.action === 'unchanged'))

  // 更新字段 → 仅相关文档与总览更新，并保留旧内容备份
  const changedEntries = structuredClone(ENTRIES)
  changedEntries[0].fields['状态'] = '闲置'
  changedEntries[0].fields['升级'] = '每季度检查'
  const plan3 = await planSiyuanToolDocs(mock.client, changedEntries)
  assert.equal(plan3.hasChanges, true)
  assert.equal(plan3.toolActions.find((item) => item.name === '工具A').action, 'update')
  assert.equal(plan3.toolActions.find((item) => item.name === '工具/斜杠').action, 'unchanged')
  const applied3 = await applySiyuanToolDocs(mock.client, plan3, { dshHome, now: new Date('2026-12-31T01:00:00.000Z') })
  assert.equal(applied3.updated.length, 1)
  assert.ok(applied3.updated[0].backup && existsSync(applied3.updated[0].backup))
  assert.match(mock.docs.get(`${SIYUAN_TOOLS_ROOT}/命令行/工具A`).kramdown, /状态\*\*：闲置/)
  assert.equal(applied3.indexAction, 'update')

  const plan4 = await planSiyuanToolDocs(mock.client, changedEntries)
  assert.equal(plan4.hasChanges, false)
})

test('applySiyuanToolDocs 检测确认期间工具文档被并发修改并中止', async () => {
  const mock = makeSiyuanMock()
  const dshHome = mkdtempSync(path.join(os.tmpdir(), 'hunyi-siyuan-tools-concurrent-'))
  const initialPlan = await planSiyuanToolDocs(mock.client, ENTRIES)
  await applySiyuanToolDocs(mock.client, initialPlan, { dshHome, now: new Date('2026-12-31T00:00:00.000Z') })
  const changedEntries = structuredClone(ENTRIES)
  changedEntries[0].fields['状态'] = '闲置'
  const plan = await planSiyuanToolDocs(mock.client, changedEntries)
  const target = mock.docs.get(`${SIYUAN_TOOLS_ROOT}/命令行/工具A`)
  assert.ok(target)
  target.kramdown = `${target.kramdown}\n并发修改\n`
  await assert.rejects(
    () => applySiyuanToolDocs(mock.client, plan, { dshHome, now: new Date('2026-12-31T01:00:00.000Z') }),
    /同步期间被其他进程修改/,
  )
  assert.ok(target.kramdown.includes('并发修改'))
})

test('思源工具根目录缺失时给出可读错误', async () => {
  const mock = makeSiyuanMock()
  mock.docs.clear()
  await assert.rejects(() => planSiyuanToolDocs(mock.client, ENTRIES), /思源工具根目录不存在/)
})
