import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const bin = fileURLToPath(new URL('../bin/hunyi', import.meta.url))

test('help 与 version 可用', () => {
  const version = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' })
  assert.equal(version.status, 0)
  assert.match(version.stdout, /^hunyi \d+\.\d+\.\d+/)

  const help = spawnSync(process.execPath, [bin, 'help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /hunyi install/)
  assert.match(help.stdout, /hunyi init/)
  assert.match(help.stdout, /hunyi setup opencode/)
  assert.match(help.stdout, /hunyi setup siyuan/)
  assert.match(help.stdout, /hunyi sync siyuan/)
  assert.match(help.stdout, /hunyi review/)
  assert.match(help.stdout, /hunyi upgrade/)
  assert.match(help.stdout, /hunyi dashboard/)
  assert.match(help.stdout, /hunyi audit import/)
  assert.match(help.stdout, /hunyi schedule/)
  assert.match(help.stdout, /hunyi doctor/)
  assert.match(help.stdout, /新建项目/)
  assert.match(help.stdout, /hunyi help examples/)

  const reviewHelp = spawnSync(process.execPath, [bin, 'help', 'review'], { encoding: 'utf8' })
  assert.equal(reviewHelp.status, 0)
  assert.match(reviewHelp.stdout, /用法：hunyi review/)

  const examples = spawnSync(process.execPath, [bin, 'help', 'examples'], { encoding: 'utf8' })
  assert.equal(examples.status, 0)
  assert.match(examples.stdout, /浑仪使用示例/)
  assert.match(examples.stdout, /新建项目/)
  assert.match(examples.stdout, /周回顾/)
  assert.match(examples.stdout, /upgrade apply/)
  assert.match(examples.stdout, /dashboard/)

  const probe = spawnSync(process.execPath, [bin, 'doctor', '--probe'], { encoding: 'utf8' })
  assert.equal(probe.status, 0)
  assert.match(probe.stdout, /浑仪验证用例/)
  assert.match(probe.stdout, /hunyi\/core/)

  const unknownHelp = spawnSync(process.execPath, [bin, 'help', 'nope'], { encoding: 'utf8' })
  assert.equal(unknownHelp.status, 2)
})

test('未知命令返回 2 且给出提示', () => {
  const result = spawnSync(process.execPath, [bin, 'unknown-command'], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /未知命令/)
})
