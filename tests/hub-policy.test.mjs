import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeConfig } from '../dsh-hunyi/src/config.js'
import {
  enforceHubUrlPolicy,
  hubPolicyFromEnv,
  isCriticalWriteTool,
  isLoopbackHostname,
  serviceNameMatches,
} from '../dsh-hunyi/src/hub-policy.js'
import { parseLocalHubUrl } from '../dsh-hunyi/src/install.js'
import { hubUrls } from '../dsh-hunyi/src/paths.js'

const REMOTE_MCP = 'https://hub.example.com/mcp'
const REMOTE_HEALTH = 'https://hub.example.com/healthz'

test('H-02 hub URL 策略默认仅 loopback，远程需显式开启 + HTTPS + 令牌', () => {
  const loopback = enforceHubUrlPolicy('http://127.0.0.1:8765/mcp', {}, 'hub.mcpUrl')
  assert.equal(loopback.remote, false)
  assert.equal(enforceHubUrlPolicy('http://localhost:8765/mcp', {}, 'hub.mcpUrl').remote, false)
  assert.equal(enforceHubUrlPolicy('http://[::1]:8765/mcp', {}, 'hub.mcpUrl').remote, false)

  assert.throws(
    () => enforceHubUrlPolicy('http://example.com/mcp', {}, 'hub.mcpUrl'),
    (error) => error.code === 'HUB_URL_FORBIDDEN' && /默认只允许本机 loopback/.test(error.message),
  )
  assert.throws(
    () => enforceHubUrlPolicy('http://example.com/mcp', { allowRemote: true, token: 't' }, 'hub.mcpUrl'),
    (error) => error.code === 'HUB_URL_INSECURE',
  )
  assert.throws(
    () => enforceHubUrlPolicy(REMOTE_MCP, { allowRemote: true }, 'hub.mcpUrl'),
    (error) => error.code === 'HUB_AUTH_REQUIRED',
  )
  const remote = enforceHubUrlPolicy(REMOTE_MCP, { allowRemote: true, token: 'token' }, 'hub.mcpUrl')
  assert.equal(remote.remote, true)
  // Authorization 头同样可作为远程凭据。
  assert.equal(
    enforceHubUrlPolicy(REMOTE_MCP, { allowRemote: true, headers: { authorization: 'Bearer x' } }, 'hub.mcpUrl').remote,
    true,
  )
  assert.throws(
    () => enforceHubUrlPolicy(['https://', 'user', ':', 'pass', '@', 'example.com/mcp'].join(''), { allowRemote: true, token: 't' }, 'hub.mcpUrl'),
    (error) => error.code === 'HUB_URL_INVALID' && /不能内嵌凭据/.test(error.message),
  )
})

test('H-02 normalizeConfig 与 hubUrls 应用远程连接策略', () => {
  assert.throws(
    () => normalizeConfig({ hub: { mcpUrl: REMOTE_MCP, healthUrl: REMOTE_HEALTH } }, { env: {} }),
    (error) => error.code === 'HUB_URL_FORBIDDEN',
  )
  const remote = normalizeConfig({
    hub: { mcpUrl: REMOTE_MCP, healthUrl: REMOTE_HEALTH, allowRemote: true, token: 'config-token' },
  }, { env: {} })
  assert.equal(remote.hub.allowRemote, true)
  assert.equal(remote.hub.token, 'config-token')

  const envRemote = normalizeConfig({
    hub: { mcpUrl: REMOTE_MCP, healthUrl: REMOTE_HEALTH },
  }, { env: { HUNYI_ALLOW_REMOTE_HUB: '1', HUNYI_HUB_TOKEN: 'env-token' } })
  assert.equal(envRemote.hub.allowRemote, true)
  assert.equal(envRemote.hub.token, 'env-token')

  assert.throws(
    () => normalizeConfig({ hub: { mcpUrl: 'http://example.com/mcp', healthUrl: 'http://example.com/healthz' } }, {
      env: { HUNYI_ALLOW_REMOTE_HUB: '1', HUNYI_HUB_TOKEN: 't' },
    }),
    (error) => error.code === 'HUB_URL_INSECURE',
  )

  assert.throws(() => hubUrls({ HUNYI_HUB_URL: 'http://example.com:8765' }), /默认只允许本机 loopback/)
  const local = hubUrls({ HUNYI_HUB_URL: 'http://127.0.0.1:9999', HUNYI_HUB_TOKEN: 'tok' })
  assert.equal(local.mcpUrl, 'http://127.0.0.1:9999/mcp')
  assert.equal(local.remote, false)
  assert.equal(local.authHeaders.Authorization, 'Bearer tok')
  const remoteUrls = hubUrls({
    HUNYI_HUB_URL: 'https://hub.example.com',
    HUNYI_ALLOW_REMOTE_HUB: '1',
    HUNYI_HUB_TOKEN: 'tok',
  })
  assert.equal(remoteUrls.mcpUrl, 'https://hub.example.com/mcp')
  assert.equal(remoteUrls.remote, true)
  assert.equal(remoteUrls.authHeaders.Authorization, 'Bearer tok')

  assert.deepEqual(hubPolicyFromEnv({}), { allowRemote: false, token: '' })
  assert.deepEqual(hubPolicyFromEnv({ HUNYI_ALLOW_REMOTE_HUB: 'yes', HUNYI_HUB_TOKEN: 'x' }), {
    allowRemote: true,
    token: 'x',
  })
})

test('H-02 install 入口拒绝非 loopback 与内嵌凭据的 hub 地址', () => {
  assert.throws(() => parseLocalHubUrl('http://example.com:8765'), /只支持本机 loopback/)
  assert.throws(
    () => parseLocalHubUrl(['http://', 'user', ':', 'pass', '@', '127.0.0.1:8765'].join('')),
    /不能内嵌凭据/,
  )
  assert.equal(parseLocalHubUrl('http://127.0.0.1:8765').port, 8765)
})

test('H-02 服务名匹配与关键写工具静态分类', () => {
  assert.equal(isLoopbackHostname('127.0.0.1'), true)
  assert.equal(isLoopbackHostname('127.0.0.2'), true)
  assert.equal(isLoopbackHostname('localhost'), true)
  assert.equal(isLoopbackHostname('::1'), true)
  assert.equal(isLoopbackHostname('example.com'), false)
  assert.equal(isLoopbackHostname('127.0.0.1.evil.com'), false)

  assert.equal(serviceNameMatches('mempalace'), true)
  assert.equal(serviceNameMatches('mempalace-hub'), true)
  assert.equal(serviceNameMatches('mempalace_local'), true)
  assert.equal(serviceNameMatches('mempalace.prod'), true)
  assert.equal(serviceNameMatches('not-mempalace'), false)
  assert.equal(serviceNameMatches('mempalaceevil'), false)
  assert.equal(serviceNameMatches(''), false)
  assert.equal(serviceNameMatches(undefined), false)

  assert.equal(isCriticalWriteTool('mempalace_update_drawer'), true)
  assert.equal(isCriticalWriteTool('mcp__mempalace__mempalace_add_drawer'), true)
  assert.equal(isCriticalWriteTool('mempalace_delete_drawer'), true)
  assert.equal(isCriticalWriteTool('mempalace_search_replace'), true)
  assert.equal(isCriticalWriteTool('mempalace_search'), false)
  assert.equal(isCriticalWriteTool('mempalace_status'), false)
  assert.equal(isCriticalWriteTool('mempalace_list_drawers'), false)
  assert.equal(isCriticalWriteTool('mempalace_kg_query'), false)
  assert.equal(isCriticalWriteTool(''), false)
})
