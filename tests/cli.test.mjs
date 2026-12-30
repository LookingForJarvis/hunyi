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
  assert.match(examples.stdout, /doctor --profile desktop --apply --dry-run/)
  assert.match(examples.stdout, /tools check/)
  assert.match(examples.stdout, /projects check/)
  assert.match(examples.stdout, /principles check --checkpoint 周回顾/)
  assert.match(examples.stdout, /--allow-shrink/)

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

test('参数错误退出码为 2（checkpoint / category / status / days / setup）', () => {
  const cases = [
    [['principles', 'check'], /需要 --checkpoint/],
    [['principles', 'check', '--checkpoint', '给建议'], /只支持 新建项目/],
    [['principles', 'list', '--checkpoint', '乱写'], /只支持 新建项目/],
    [['tools', 'list', '--category', '乱写'], /未知工具类别/],
    [['tools', 'list', '--status', '乱写'], /未知工具状态/],
    [['projects', 'list', '--status', '乱写'], /未知项目状态/],
    [['review', '--days', '0'], /--days/],
    [['schedule', 'install', '--hour', '24'], /--hour/],
    [['setup'], /需要指定适配器/],
  ]
  for (const [args, pattern] of cases) {
    const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 2, `${args.join(' ')} => ${result.stdout}${result.stderr}`)
    assert.match(result.stderr, pattern)
  }
})
