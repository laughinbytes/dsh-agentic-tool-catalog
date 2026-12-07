/**
 * generation-owner.js —— 目录生成子代理的 owner agent（插件自持生命周期 + 观测）。
 *
 * 背景（2026-12-07）：
 *   `lib/generation.js` 原来用**触发重建的那个用户会话**当 `parent` 起 `startActivation`，
 *   于是每个「agentic-tool-catalog generation」子会话都挂在用户会话的 subagent 树里。
 *   `catalogArchiveChildSessions` 只把子会话归档（会话列表看不见），**不会**把它们从
 *   subagent 后代树里移除：`list_agents` 仍能看到，一个长期存活的会话 4 天累计了 18 个。
 *   目录生成是全局后台工作，不该属于恰好活跃的某个用户会话。
 *
 * 方案（宿主约束决定的唯一可行形态）：
 *   DSH 0.2.2-rc.5 的 `subagents.startActivation()` 要求 `spec.parent` 是一个**声明登记过的
 *   活 Agent**（内部 `rootOf()` 检查 `ctx.agents.get(parent.id) === parent`，并用
 *   `parent.session`/`parent.ctx` 决定子会话的 cwd、preset、审批策略），无法用「父地址」
 *   或裸 id 代替。所以插件自己 `ctx.agents.create()` 一个**空白根 agent** 当 owner：
 *     - 它是真正的根（`origin` 不是 `subagent`，`delegationDepth` 0），`rootOf(owner)===owner`；
 *     - 每次生成以它当 `parent`，生成的 child 只出现在 **owner 的 subagent 树**里，
 *       任何用户会话的 `list_agents` 都不会多出 catalog 子会话；
 *     - owner 会话是「空白」会话（从未有 `turn/start`）：DSH Web 的会话列表过滤
 *       `sessionVisible()` 对 `session.blank && id !== current` 的会话不显示，所以它
 *       天然不可见；使用中**不能**归档（原因见下），卸载时尽力归档。
 *
 * 归档策略（实测 0.2.2-rc.5 语义）：
 *   `ArchivedSessionGate` / `installSubagentArchiveAdmission` 会在每次 `agent/pre-step`
 *   检查祖先链：**任何祖先被归档，子孙的模型步骤都会被拒绝**。owner 是 child 的
 *   `parentSession`，所以**使用中绝不能归档**（否则生成子代理的第一次模型请求就被
 *   `{kind:'reject'}` 挡掉）。使用中它靠「空白会话」隐藏（DSH Web 会话列表不显示 blank）。
 *   - 正常运行时：owner 保持 unarchived（空白 → 列表不可见），每次生成的 child 照旧归档
 *     （`catalogArchiveChildSessions`，行为不变）；
 *   - 插件卸载（effect dispose）：drain owner 树 → 释放 owner agent → **尽力**归档 owner 会话
 *     （workspaceRegistry 仍挂载时才会成功；进程关闭时它可能已经先卸载，见下）。下一实例
 *     resume 时会先 unarchive 再生成。
 *   - 可见性保证不依赖归档：owner 是空白根会话，DSH Web 会话列表本来就过滤 blank 会话；
 *     归档只是卸载后的语义标记（隔离实例实测：SIGTERM 关闭时 workspaceRegistry 已不可用，
 *     归档是 no-op，owner 仍不可见）。
 *
 * 生命周期：
 *   - **懒创建**：第一次真正需要生成时才创建，一次插件实例内复用同一个 agent；
 *   - **进程内复用**：owner 的 session id 记在进程级 shared 状态里；插件 HMR 重载后旧
 *     agent 已被 Cordis 释放，新实例用 `agents.resume()` 复用同一个会话（不再每次重载
 *     新建一个空白会话）。resume 失败（无 sessionPersistence / 会话不存在）才新建；
 *   - **插件 effect 里收尾**：`dispose()` 先 `drainDescendants([owner])` 停掉还在跑的
 *     生成子代理（它们归 owner 这棵树），再 `handle.dispose()` 释放 agent，最后归档 owner
 *     会话；每一步都有超时上限，卸载不会被卡住。归档只在卸载时做（使用中归档会触发
 *     archived-ancestor 闸门，见上），下一实例 resume 后会自动 unarchive。
 *
 * 失败回退：
 *   owner 不可用（宿主没有 `agents.create`、创建/恢复失败）时**不回落**到用户会话当
 *   parent——那会重新引入本模块要修的泄漏。生成直接以 `OWNER_UNAVAILABLE` 失败：
 *   目录继续用 last-known-good，`index.js` 的指数退避会延后重试；状态在
 *   `catalog_status.generation.owner.lastError` 里可见。要退回旧的「用户会话当 parent」
 *   行为，显式配置 `catalogOwner: session`。
 *
 * @module @local/dsh-agentic-tool-catalog/generation-owner
 */
import { randomUUID } from 'node:crypto'

/** `catalogOwner` 的合法取值：`plugin` = 插件自持 owner（默认、新行为）；`session` = 旧行为。 */
export const OWNER_MODES = Object.freeze(['plugin', 'session'])
export const DEFAULT_OWNER_MODE = 'plugin'
/** owner 创建/恢复的超时：正常是几十毫秒级，超过说明宿主异常，不能拖住生成。 */
export const OWNER_CREATE_TIMEOUT_MS = 30000
/** 插件卸载时等待 owner 树收尾的上限（drain / handle.dispose 各自独立计时）。 */
export const OWNER_DISPOSE_TIMEOUT_MS = 5000
/** owner 创建失败后的重试冷却：期间生成直接失败（保留 last-known-good），避免每次事件都重新创建。 */
export const OWNER_RETRY_COOLDOWN_MS = 60000

/** 归一化配置值：只认 `session` 这一种回退值，其余（含空/未知）都走新行为。 */
export function normalizeOwnerMode(value) {
  return value === 'session' ? 'session' : DEFAULT_OWNER_MODE
}

/** 截断错误信息，避免把超长堆栈塞进 catalog_status。 */
const brief = (value, limit = 200) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)

/**
 * 等 `run()` 或超时，永不抛错。
 * @returns `{ ok: true, value }` / `{ ok: false, error }` / `{ ok: false, timedOut: true }`
 */
async function settleWithin(run, timeoutMs) {
  let timer
  try {
    return await Promise.race([
      Promise.resolve().then(run).then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error }),
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, timedOut: true }), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** 会话是否「空白」（从未开始过 turn）——DSH Web 会话列表对空白会话不显示。 */
function isBlankSession(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.()
    if (!Array.isArray(events)) return undefined
    return !events.some((event) => event?.type === 'turn/start')
  } catch {
    return undefined
  }
}

/**
 * 创建插件自持的生成 owner 管理器。
 *
 * @param ctx - 插件 ctx（用可选 `ctx.get('agents'|'subagents'|'workspaceRegistry'|'agentDefaultModel')`）。
 * @param options - `{ config, logger, shared }`：
 *   `shared` 是进程级共享状态（HMR 后仍存在），只用来记住 owner 的 session id。
 * @returns `{ mode, enabled, acquire, isOwner, onAgentDisposed, status, dispose }`
 */
export function createGenerationOwner(ctx, options = {}) {
  const mode = normalizeOwnerMode(options.config?.catalogOwner)
  const logger = options.logger
  const shared = options.shared

  /** 当前活的 owner；`handle` 是宿主返回的 AgentHandle（只有它能精确 dispose 这个 agent）。 */
  let owner
  let handle
  /** 正在创建/恢复时占住的 session id：`agent/created` 监听器靠它认出 owner 并跳过目录管理。 */
  let pendingSessionId
  /** 单飞：并发 acquire 共享同一次创建/恢复。 */
  let creating
  let disposed = false
  const state = {
    /** 本实例是否真正创建/恢复过 owner（决定卸载时是否要归档它）。 */
    owned: false,
    sessionId: undefined,
    /** 最近一次 owner 的 agent/handle：宿主可能按 effect 顺序先释放 agent，卸载时仍要归档会话。 */
    lastAgent: undefined,
    lastHandle: undefined,
    createdAt: null,
    acquiredAt: null,
    lastUsedAt: null,
    blank: undefined,
    archived: false,
    uses: 0,
    creations: 0,
    resumes: 0,
    resumeFailures: 0,
    recreations: 0,
    failures: 0,
    lastError: null,
  }

  const service = (name) => {
    try {
      return ctx.get?.(name)
    } catch {
      return undefined
    }
  }

  const workspaceRegistry = () => service('workspaceRegistry')
  const sharedSessionId = () => (typeof shared?.ownerSessionId === 'string' && shared.ownerSessionId !== ''
    ? shared.ownerSessionId
    : undefined)
  const rememberSessionId = (sessionId) => {
    if (shared !== undefined && shared !== null && typeof shared === 'object') shared.ownerSessionId = sessionId
  }

  /** owner 创建时带上宿主默认模型路由；生成 child 的路由仍优先用触发会话（generation.js）。 */
  const defaultAgentOptions = () => {
    const defaults = service('agentDefaultModel')
    try {
      const selection = typeof defaults?.currentSelection === 'function' ? defaults.currentSelection() : undefined
      if (selection === undefined || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return {}
      return {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
      }
    } catch {
      return {}
    }
  }

  /** 防御：owner 若被外部归档，子孙的 pre-step 会被 archived-ancestor 闸门拒绝；这里恢复它。 */
  async function ensureNotArchived(sessionId) {
    const registry = workspaceRegistry()
    try {
      const archived = registry?.archivedSessionIds
      state.archived = Array.isArray(archived) ? archived.includes(sessionId) : false
      if (state.archived && typeof registry?.unarchiveSession === 'function') {
        await registry.unarchiveSession(sessionId)
        state.archived = false
        logger?.warn?.('dsh-agentic-tool-catalog: owner session was archived externally; unarchived it '
          + '(an archived ancestor would reject every generation child step)')
      } else if (state.archived) {
        logger?.warn?.('dsh-agentic-tool-catalog: owner session is archived and workspaceRegistry.unarchiveSession '
          + 'is unavailable; generation children may be blocked by the archived-ancestor gate')
      }
    } catch (error) {
      logger?.warn?.('dsh-agentic-tool-catalog: could not verify/unarchive the owner session: '
        + brief(error?.message ?? error, 160))
    }
  }

  const recordFailure = (code, message) => {
    const error = { code, message: brief(message, 240) }
    state.failures += 1
    state.lastError = { ...error, at: Date.now() }
    logger?.warn?.(`dsh-agentic-tool-catalog generation owner: ${code}: ${error.message}`)
    return error
  }

  /** 把宿主返回的 AgentHandle 收为当前 owner（resume / create 共用）。 */
  async function adopt(candidate, how) {
    const agent = candidate?.agent
    const sessionId = agent?.id
    if (typeof sessionId !== 'string' || sessionId === '') {
      const error = recordFailure('OWNER_INVALID', `agents.${how}() returned no agent id`)
      try { await candidate?.dispose?.() } catch {}
      return { error }
    }
    if (agent?.session?.header?.origin === 'subagent') {
      // 决不允许 owner 变成别人的子代理：那会把生成重新绑进用户会话树。
      const error = recordFailure('OWNER_INVALID', `agents.${how}() produced a subagent-origin owner (${sessionId})`)
      try { await candidate?.dispose?.() } catch {}
      return { error }
    }
    owner = agent
    handle = candidate
    state.owned = true
    state.lastAgent = agent
    state.lastHandle = candidate
    state.sessionId = sessionId
    state.createdAt = Number(agent?.session?.header?.createdAt) || null
    state.acquiredAt = Date.now()
    state.blank = isBlankSession(agent)
    state.lastError = null
    if (how === 'resume') state.resumes += 1
    else state.creations += 1
    rememberSessionId(sessionId)
    await ensureNotArchived(sessionId)
    if (state.archived) {
      // 已归档且无法恢复：子代理的每个模型步骤都会被 archived-ancestor 闸门拒绝，别浪费一次生成。
      const error = recordFailure('OWNER_ARCHIVED', `owner session ${sessionId} is archived and could not be unarchived`)
      try { await candidate?.dispose?.() } catch {}
      owner = undefined
      handle = undefined
      return { error }
    }
    return { parent: agent, kind: 'plugin', sessionId, reused: how === 'resume' }
  }

  /**
   * 创建或恢复 owner（单飞；并发调用共享一次）。永不 reject，失败返回 `{ error }`。
   * 尝试顺序：resume 进程内记住的旧会话 → create 新会话。
   */
  function create() {
    if (creating !== undefined) return creating
    /**
     * 超时竞速后宿主仍可能迟到一个 handle：把它 dispose 掉，避免"超时失败但 agent 已创建"的泄漏。
     * （正常情况下超时是 30s 级、不会命中；这里是兜底，永不抛错。）
     */
    const releaseLateHandle = (pending, label) => {
      pending.then(
        (late) => {
          if (late === undefined || late === null) return
          try {
            Promise.resolve(late.dispose?.()).catch(() => {})
          } catch {}
          logger?.warn?.(`dsh-agentic-tool-catalog generation owner: released a late ${label} handle after its timeout`)
        },
        () => {},
      ).catch(() => {})
    }
    creating = (async () => {
      const agents = service('agents')
      if (agents === undefined || typeof agents.create !== 'function') {
        return { error: recordFailure('OWNER_UNAVAILABLE', 'agents.create is unavailable in this host composition') }
      }
      // 1) 复用上一次插件实例（或同进程更早实例）的 owner 会话：先 resume，不行再新建。
      const remembered = sharedSessionId()
      if (remembered !== undefined && typeof agents.resume === 'function') {
        let live
        try { live = typeof agents.get === 'function' ? agents.get(remembered) : undefined } catch { live = undefined }
        // 有活 agent 占着这个 id 说明不是我们这一代的 owner（可能上一实例还没收干净），不抢。
        if (live === undefined) {
          const resuming = Promise.resolve().then(() => agents.resume({
            resumeSessionId: remembered,
            signal: AbortSignal.timeout(OWNER_CREATE_TIMEOUT_MS),
          }))
          const resumed = await settleWithin(() => resuming, OWNER_CREATE_TIMEOUT_MS + 1000)
          if (resumed.ok) {
            const adopted = await adopt(resumed.value, 'resume')
            if (adopted.error === undefined) return adopted
          } else {
            releaseLateHandle(resuming, 'resume')
            state.resumeFailures += 1
            const detail = resumed.timedOut ? `resume timed out after ${OWNER_CREATE_TIMEOUT_MS}ms` : brief(resumed.error?.message ?? resumed.error)
            logger?.warn?.(`dsh-agentic-tool-catalog generation owner: could not resume session ${remembered} (${detail}); creating a new owner session`)
          }
        }
      }
      // 2) 新建一个空白根 agent 当 owner（插件生命周期持有）。
      const sessionId = randomUUID()
      pendingSessionId = sessionId
      rememberSessionId(sessionId)
      try {
        const creatingHandle = Promise.resolve().then(() => agents.create({
          sessionId,
          meta: {},
          agentOptions: defaultAgentOptions(),
          signal: AbortSignal.timeout(OWNER_CREATE_TIMEOUT_MS),
        }))
        const created = await settleWithin(() => creatingHandle, OWNER_CREATE_TIMEOUT_MS + 1000)
        if (!created.ok) {
          releaseLateHandle(creatingHandle, 'create')
          const error = created.timedOut
            ? recordFailure('OWNER_CREATE_TIMEOUT', `agents.create() did not finish within ${OWNER_CREATE_TIMEOUT_MS}ms`)
            : recordFailure('OWNER_CREATE_FAILED', created.error?.message ?? created.error)
          return { error }
        }
        return await adopt(created.value, 'create')
      } finally {
        pendingSessionId = undefined
      }
    })().finally(() => { creating = undefined })
    return creating
  }

  /**
   * 取得本次生成使用的 `parent`。
   * @param args - `{ trigger }`：触发重建的 Agent（仅在 `catalogOwner: session` 回退模式下使用）。
   * @returns `{ parent, kind, sessionId, reused? }` 或 `{ error: { code, message } }`。
   */
  async function acquire(args = {}) {
    if (mode === 'session') return { parent: args.trigger, kind: 'session' }
    if (disposed) return { error: { code: 'OWNER_DISPOSED', message: 'catalog generation owner manager is disposed' } }
    if (owner !== undefined) {
      const agents = service('agents')
      let live = false
      try {
        live = agents !== undefined && (typeof agents.get !== 'function' || agents.get(owner.id) === owner)
      } catch {
        live = false
      }
      if (live) {
        state.uses += 1
        state.lastUsedAt = Date.now()
        return { parent: owner, kind: 'plugin', sessionId: owner.id }
      }
      // 被外部释放（宿主卸载 / 用户归档等）：下一代会重新创建。
      owner = undefined
      handle = undefined
      state.recreations += 1
    }
    if (state.lastError !== null && Date.now() < state.lastError.at + OWNER_RETRY_COOLDOWN_MS) {
      return { error: state.lastError }
    }
    const acquired = await create()
    if (acquired.error === undefined) {
      state.uses += 1
      state.lastUsedAt = Date.now()
    }
    return acquired
  }

  /** 这个 agent 是不是 owner（index.js 用它把 owner 排除出目录管理）。 */
  function isOwner(agent) {
    if (mode !== 'plugin') return false
    const id = agent?.id
    if (typeof id !== 'string' || id === '') return false
    return id === state.sessionId || id === pendingSessionId || id === sharedSessionId()
  }

  /** 宿主释放了 owner（例如插件重载 / Cordis 按 effect 顺序先释放 agent）：清掉引用，下次 acquire 重建。 */
  function onAgentDisposed(agent) {
    if (owner === undefined || agent?.id !== owner.id) return
    owner = undefined
    handle = undefined
    state.recreations += 1
  }

  /** `catalog_status.generation.owner`：这次到底是谁当爹、现在什么状态。 */
  function status() {
    const sessionId = mode === 'plugin' ? state.sessionId ?? sharedSessionId() ?? null : null
    let archived = state.archived
    if (mode === 'plugin' && sessionId !== null) {
      try {
        const ids = workspaceRegistry()?.archivedSessionIds
        if (Array.isArray(ids)) archived = ids.includes(sessionId)
      } catch {}
    }
    return {
      kind: mode === 'session' ? 'session' : 'plugin',
      state: mode === 'session'
        ? 'disabled'
        : disposed ? 'disposed'
          : creating !== undefined ? 'creating'
            : owner !== undefined ? 'ready'
              : state.lastError !== null ? 'unavailable' : 'idle',
      sessionId,
      blank: mode === 'plugin' ? isBlankSession(owner) ?? state.blank ?? null : null,
      archived: mode === 'plugin' ? archived : null,
      createdAt: state.createdAt,
      acquiredAt: state.acquiredAt,
      lastUsedAt: state.lastUsedAt,
      uses: state.uses,
      creations: state.creations,
      resumes: state.resumes,
      resumeFailures: state.resumeFailures,
      recreations: state.recreations,
      failures: state.failures,
      lastError: state.lastError,
    }
  }

  /**
   * 插件 effect 的收尾：停掉 owner 树里还在跑的生成子代理 → 释放 owner agent → 尽力归档 owner 会话。
   * 永不抛错；每步有上限（各自 OWNER_DISPOSE_TIMEOUT_MS）。
   * 归档放在**使用结束之后**：使用中归档会让 archived-ancestor 闸门拒绝子孙的模型步骤（见文件头）；
   * 下一实例 acquire 会先 unarchive 再生成。进程关闭时 workspaceRegistry 可能已被 Cordis 先卸载，
   * 此时归档是 best-effort no-op —— 可见性由「空白会话」保证，不依赖归档。
   */
  async function dispose() {
    if (mode !== 'plugin' || disposed) return
    disposed = true
    const pending = creating
    // 关键：Cordis 对同一 fiber 的 effect 逆序释放，宿主会先 dispose owner agent、再跑本 disposer。
    // 所以这里用 state.lastAgent/lastHandle 兜底（handle.dispose() 是幂等的），
    // 否则「卸载时归档 owner 会话」会被跳过（2026-12-07 隔离实例实测）。
    const agent = owner ?? state.lastAgent
    const released = handle ?? state.lastHandle
    const sessionId = state.sessionId
    owner = undefined
    handle = undefined
    if (pending !== undefined) {
      try { await pending } catch {}
    }
    // 关键顺序：先通过 subagent 运行时停 owner 这棵树（正在跑的生成子代理），
    // 再释放 owner 本身的 agent；两者都限时，插件卸载不能被卡住。
    if (agent !== undefined) {
      const subagents = service('subagents')
      if (typeof subagents?.drainDescendants === 'function') {
        const drained = await settleWithin(() => subagents.drainDescendants([agent]), OWNER_DISPOSE_TIMEOUT_MS)
        if (!drained.ok) {
          logger?.warn?.('dsh-agentic-tool-catalog: owner subagent tree did not drain within '
            + `${OWNER_DISPOSE_TIMEOUT_MS}ms (${drained.timedOut ? 'timeout' : brief(drained.error?.message ?? drained.error)}); disposing the owner agent anyway`)
        }
      }
    }
    if (released !== undefined && typeof released.dispose === 'function') {
      const disposedHandle = await settleWithin(() => released.dispose(), OWNER_DISPOSE_TIMEOUT_MS)
      if (!disposedHandle.ok) {
        logger?.warn?.('dsh-agentic-tool-catalog: owner agent disposal did not finish within '
          + `${OWNER_DISPOSE_TIMEOUT_MS}ms (${disposedHandle.timedOut ? 'timeout' : brief(disposedHandle.error?.message ?? disposedHandle.error)})`)
      }
    }
    // 卸载收尾：尽力把 owner 会话归档（workspaceRegistry 在进程关闭时可能已卸载，此时 no-op）。
    // 下一实例 resume 时会先 unarchive（见 ensureNotArchived），否则 archived-ancestor 闸门会拒绝生成。
    // 可见性不依赖这里：owner 是空白会话，本身不在会话列表里。
    if (sessionId !== undefined && state.owned) {
      const registry = workspaceRegistry()
      if (typeof registry?.archiveSession === 'function') {
        const archived = await settleWithin(
          () => registry.archiveSession(sessionId, { stopActivity: true }),
          OWNER_DISPOSE_TIMEOUT_MS,
        )
        if (archived.ok) state.archived = true
        else if (!archived.timedOut) {
          logger?.warn?.('dsh-agentic-tool-catalog: could not archive the owner session on unload: '
            + brief(archived.error?.message ?? archived.error, 160))
        }
      }
    }
  }

  return {
    mode,
    enabled: () => mode === 'plugin' && !disposed,
    acquire,
    isOwner,
    onAgentDisposed,
    status,
    dispose,
  }
}
