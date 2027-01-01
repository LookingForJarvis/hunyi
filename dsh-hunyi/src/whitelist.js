/**
 * 动态只读白名单缓存。
 * 从 hub 的 tools/list 生成；刷新失败时保留上一份可用缓存，没有缓存则 fail-closed。
 */
import { buildWhitelist } from './hub.js'
import { isCriticalWriteTool } from './hub-policy.js'

export class WhitelistProvider {
  /**
   * @param {object} options
   * @param {{ listTools: () => Promise<unknown[]> }} options.client
   * @param {string} [options.prefix]
   * @param {number} [options.ttlMs]
   * @param {number} [options.retryMs]
   * @param {() => number} [options.now]
   * @param {(entry: object) => void} [options.onUpdate]
   * @param {(error: Error) => void} [options.onError]
   */
  constructor(options) {
    if (!options || !options.client || typeof options.client.listTools !== 'function') {
      throw new TypeError('WhitelistProvider 需要带 listTools() 的 client')
    }
    this.client = options.client
    this.prefix = options.prefix || 'mcp__mempalace__'
    this.ttlMs = options.ttlMs ?? 300000
    this.maxStaleMs = options.maxStaleMs ?? this.ttlMs * 10
    this.retryMs = options.retryMs ?? 5000
    this.now = options.now || (() => Date.now())
    this.onUpdate = options.onUpdate || null
    this.onError = options.onError || null
    this.current = null
    this.lastError = null
    this.lastAttemptAt = null
    this.inflight = null
  }

  async refresh() {
    if (this.inflight) return this.inflight
    this.lastAttemptAt = this.now()
    const run = (async () => {
      const tools = await this.client.listTools()
      const entry = buildWhitelist(tools, {
        prefix: this.prefix,
        fetchedAt: new Date(this.now()).toISOString(),
      })
      this.current = entry
      this.lastError = null
      if (this.onUpdate) {
        try {
          this.onUpdate(entry)
        } catch {
          // 缓存文件写入失败不应破坏门禁；调用方自行处理告警。
        }
      }
      return entry
    })()
      .catch((error) => {
        this.lastError = error instanceof Error ? error : new Error(String(error))
        if (this.onError) {
          try {
            this.onError(this.lastError)
          } catch {
            // 不改写原始错误。
          }
        }
        throw error
      })
      .finally(() => {
        this.inflight = null
      })
    this.inflight = run
    return run
  }

  usableCurrent(now = this.now()) {
    if (!this.current) return null
    const fetched = Date.parse(this.current.fetchedAt)
    if (!Number.isFinite(fetched)) return null
    return now - fetched <= this.maxStaleMs ? this.current : null
  }

  async ensureFresh() {
    const now = this.now()
    if (this.current && now - Date.parse(this.current.fetchedAt) < this.ttlMs) {
      return this.current
    }
    if (this.inflight) {
      try {
        await this.inflight
      } catch {
        // 下面返回 last-known-good 或 null。
      }
      return this.usableCurrent(this.now())
    }
    if (
      this.lastAttemptAt !== null &&
      now - this.lastAttemptAt < this.retryMs
    ) {
      return this.usableCurrent(now)
    }
    try {
      return await this.refresh()
    } catch {
      return this.usableCurrent(this.now())
    }
  }

  /**
   * 判断工具是否只读。
   * - load_tools 是 dsh 的按需加载器，永远只读；
   * - 白名单可用时按 readOnlyHint 结果分类；
   * - 白名单不可用时返回 fail-closed（调用方按未知写入处理）。
   */
  async classify(toolName) {
    const loaderTool = `${this.prefix}load_tools`
    if (toolName === loaderTool) {
      return {
        readOnly: true,
        policy: 'readonly',
        version: this.current?.version ?? null,
      }
    }
    const whitelist = await this.ensureFresh()
    if (!whitelist) {
      return {
        readOnly: false,
        policy: 'fail-closed',
        version: null,
      }
    }

    // 静态关键写工具兜底：即使 hub 的 readOnlyHint 声明只读或白名单被污染，也必须走写入确认。
    const rawName = typeof toolName === 'string' && toolName.startsWith(this.prefix)
      ? toolName.slice(this.prefix.length)
      : toolName
    if (isCriticalWriteTool(rawName)) {
      return {
        readOnly: false,
        policy: 'write',
        version: whitelist.version,
      }
    }

    // 写入集合优先：绝不允许只读集合覆盖写入集合。
    if (whitelist.write.includes(toolName)) {
      return { readOnly: false, policy: 'write', version: whitelist.version }
    }
    if (whitelist.readOnly.includes(toolName)) {
      return { readOnly: true, policy: 'readonly', version: whitelist.version }
    }
    return { readOnly: false, policy: 'write', version: whitelist.version }
  }
}
