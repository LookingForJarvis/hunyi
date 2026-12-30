import assert from 'node:assert/strict'
import { test } from 'node:test'
import { extractTarget } from '../dsh-hunyi/src/target.js'

const PREFIX = 'mcp__mempalace__'
const PRIVATE_LOOKING_PATH = ['', 'Users', 'someone', 'private', 'path.md'].join('/')

test('按 source_file / wing / room / drawer_id 提取安全目标', () => {
  assert.equal(
    extractTarget(`${PREFIX}mempalace_add_drawer`, {
      wing: 'wing_hunyi',
      room: 'technical',
      source_file: 'hunyi/projects',
      content: 'secret body',
    }, PREFIX),
    'key:hunyi/projects',
  )
  assert.equal(
    extractTarget(`${PREFIX}mempalace_add_drawer`, {
      wing: 'wing_hunyi',
      room: 'core',
      source_file: 'core',
      content: 'secret body',
    }, PREFIX),
    'key:core',
  )
  assert.equal(
    extractTarget(`${PREFIX}mempalace_add_drawer`, {
      wing: 'wing_hunyi',
      room: 'technical',
      source_file: PRIVATE_LOOKING_PATH,
      content: 'secret body',
    }, PREFIX),
    'wing:wing_hunyi/room:technical',
  )
  assert.equal(
    extractTarget(`${PREFIX}mempalace_update_drawer`, { drawer_id: 'drawer_abc', content: 'x' }, PREFIX),
    'drawer:drawer_abc',
  )
  assert.equal(
    extractTarget(`${PREFIX}mempalace_delete_drawers`, { drawer_ids: ['a', 'b', 'c'] }, PREFIX),
    'drawers:3',
  )
  assert.equal(
    extractTarget(`${PREFIX}mempalace_kg_add`, { subject: '私人实体', predicate: 'x', object: 'y' }, PREFIX),
    'knowledge-graph',
  )
})

test('不记录查询词、正文、实体内容或非法目标', () => {
  const target = extractTarget(`${PREFIX}mempalace_search`, {
    query: '很私人的查询词',
    drawer_id: 'bad id with spaces',
  }, PREFIX)
  assert.equal(target, undefined)
  assert.equal(extractTarget('bash', { wing: 'x' }, PREFIX), undefined)
  assert.equal(extractTarget(`${PREFIX}mempalace_get_drawer`, { drawer_id: 'bad id' }, PREFIX), undefined)
  const kg = extractTarget(`${PREFIX}mempalace_kg_add`, { subject: '张三', object: '李四' }, PREFIX)
  assert.ok(!String(kg).includes('张三'))
  assert.ok(!String(kg).includes('李四'))
})
