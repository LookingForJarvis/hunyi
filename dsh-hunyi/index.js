/**
 * dsh-hunyi 插件入口。
 * host-only bundle：package.json 声明 dsh.bundle.patch，cordis.patch.yml 装配本插件与 MCP 客户端。
 */
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_CONFIG } from './src/config.js'
import { applyHunyiPlugin } from './src/plugin.js'

export const name = 'hunyi'
export const inject = ['systemPrompt', 'tools']

export const Config = Schema.object({
  enabled: Schema.boolean().default(DEFAULT_CONFIG.enabled),
  pointer: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.pointer.enabled),
    name: Schema.string().default(DEFAULT_CONFIG.pointer.name),
    order: Schema.number().default(DEFAULT_CONFIG.pointer.order),
  }),
  hub: Schema.object({
    mcpUrl: Schema.string().default(DEFAULT_CONFIG.hub.mcpUrl),
    healthUrl: Schema.string().default(DEFAULT_CONFIG.hub.healthUrl),
    timeoutMs: Schema.number().min(100).max(60000).default(DEFAULT_CONFIG.hub.timeoutMs),
    whitelistTtlMs: Schema.number().min(0).max(3600000).default(DEFAULT_CONFIG.hub.whitelistTtlMs),
    whitelistRetryMs: Schema.number().min(0).max(600000).default(DEFAULT_CONFIG.hub.whitelistRetryMs),
    allowRemote: Schema.boolean().default(DEFAULT_CONFIG.hub.allowRemote),
    token: Schema.string().default(DEFAULT_CONFIG.hub.token),
  }),
  gate: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.gate.enabled),
    targetPrefix: Schema.string().default(DEFAULT_CONFIG.gate.targetPrefix),
  }),
  audit: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_CONFIG.audit.enabled),
    dir: Schema.string().default(DEFAULT_CONFIG.audit.dir),
  }),
})

export function apply(ctx, config = {}) {
  // Schemastery 已校验；applyHunyiPlugin 内部的 normalizeConfig 会补齐默认值并生成独立对象。
  applyHunyiPlugin(ctx, config)
}

export default { name, inject, Config, apply }
