import type { Execution, Sandbox } from '@e2b/code-interpreter'
import { createLogger } from '@/lib/logs/console/logger'
import { resolveE2BServiceConfig } from '@/lib/system-services/runtime'

export interface E2BExecutionRequest {
  beforeRun?: () => Promise<void>
  code: string
  timeoutMs: number
  template?: string
  keepWarmMs?: number
  userScope?: string
}

export interface E2BExecutionResult {
  completedAt?: number
  result: unknown
  stdout: string
  sandboxId?: string
  error?: string
}

const logger = createLogger('E2BExecution')
const DEFAULT_E2B_KEEP_WARM_CAP_MS = 60 * 60 * 1000
const WARM_SANDBOX_TIMEOUT_BUFFER_MS = 5_000
export const E2B_WARM_SANDBOX_LIMIT_ERROR_CODE = 'E2B_WARM_SANDBOX_LIMIT_REACHED'

type WarmSandboxEntry = {
  cacheKey: string
  sandbox: Sandbox
  queue: Promise<void>
  pendingRuns: number
  pendingRunsByScope: Map<string, number>
  killTimer?: ReturnType<typeof setTimeout>
}

const warmEntries = new Set<WarmSandboxEntry>()
const creations = new Set<{
  cacheKey: string
  scope?: string
  promise: Promise<WarmSandboxEntry>
}>()
let shutdownHooksRegistered = false

export const getWarmSandboxPoolState = (maxConcurrentWarmSandboxes?: number) => {
  const active = warmEntries.size
  const inUse = [...warmEntries].filter((entry) => entry.pendingRuns > 0).length
  const pending = creations.size
  return {
    active,
    inUse,
    idle: active - inUse,
    pending,
    total: active + pending,
    maxConcurrent: maxConcurrentWarmSandboxes,
  }
}

class E2BWarmSandboxLimitError extends Error {
  readonly name = 'E2BWarmSandboxLimitError'
  readonly code = E2B_WARM_SANDBOX_LIMIT_ERROR_CODE
  constructor(
    readonly details: {
      cacheKey: string
      activeWarmSandboxes: number
      pendingWarmSandboxes: number
      maxConcurrentWarmSandboxes: number
    }
  ) {
    super('E2B warm sandbox pool at capacity')
  }
}

export const isE2BWarmSandboxLimitError = (error: unknown): error is E2BWarmSandboxLimitError =>
  error instanceof E2BWarmSandboxLimitError

const normalizeKeepWarmMs = (keepWarmMs: number | undefined, keepWarmCapMs: number) => {
  if (!Number.isFinite(keepWarmMs)) return 0
  const normalizedKeepWarmMs = Math.max(0, Math.floor(keepWarmMs ?? 0))
  return Math.min(normalizedKeepWarmMs, keepWarmCapMs)
}

const createSandbox = async (template: string | undefined, apiKey: string) => {
  const { Sandbox } = await import('@e2b/code-interpreter')
  return template ? Sandbox.create(template, { apiKey }) : Sandbox.create({ apiKey })
}

async function dispose(entry: WarmSandboxEntry, reason: string) {
  if (!warmEntries.delete(entry)) return
  clearTimeout(entry.killTimer)
  await entry.queue
  try {
    await entry.sandbox.kill()
  } catch {}
  logger.debug('Disposed warm E2B sandbox', {
    cacheKey: entry.cacheKey,
    sandboxId: entry.sandbox.sandboxId,
    reason,
  })
}

function registerShutdownHooks() {
  if (shutdownHooksRegistered) return
  shutdownHooksRegistered = true
  for (const event of ['beforeExit', 'SIGINT', 'SIGTERM'] as const)
    process.once(event, () => {
      for (const entry of warmEntries) void dispose(entry, event)
    })
}

async function getWarmSandbox(
  template: string | undefined,
  apiKey: string,
  scope: string | undefined,
  max: number | undefined
): Promise<WarmSandboxEntry> {
  const cacheKey = `${template ?? '__default_template__'}::pool`
  const entries = [...warmEntries].filter((entry) => entry.cacheKey === cacheKey)
  const idle = entries.find((entry) => !entry.pendingRuns)
  if (idle) return idle
  const pool = getWarmSandboxPoolState(max)
  if (max && pool.total >= max) {
    if (scope) {
      const current = entries.filter((entry) => entry.pendingRunsByScope.has(scope))
      if (current.length) return current.reduce((a, b) => (a.pendingRuns <= b.pendingRuns ? a : b))
      const pending = [...creations].find((c) => c.cacheKey === cacheKey && c.scope === scope)
      if (pending) return pending.promise
    }
    logger.warn('Warm E2B sandbox pool at capacity', { cacheKey, ...pool })
    throw new E2BWarmSandboxLimitError({
      cacheKey,
      activeWarmSandboxes: pool.active,
      pendingWarmSandboxes: pool.pending,
      maxConcurrentWarmSandboxes: max,
    })
  }

  const promise = createSandbox(template, apiKey).then((sandbox) => {
    const entry = {
      cacheKey,
      sandbox,
      queue: Promise.resolve(),
      pendingRuns: 0,
      pendingRunsByScope: new Map<string, number>(),
    }
    warmEntries.add(entry)
    registerShutdownHooks()
    logger.debug('Created warm E2B sandbox', { cacheKey, sandboxId: sandbox.sandboxId, template })
    return entry
  })
  const creation = { cacheKey, scope, promise }
  creations.add(creation)
  try {
    return await promise
  } finally {
    creations.delete(creation)
  }
}

function parseExecution(sandboxId: string, execution: Execution): E2BExecutionResult {
  const stdoutChunks: string[] = []
  if (execution.error) {
    const sandboxFailureDetail = `${execution.error.name}: ${execution.error.value}`
    logger.error(`E2B execution error`, {
      sandboxId,
      error: execution.error,
      sandboxFailureDetail,
    })

    const errorOutput = execution.error.traceback || sandboxFailureDetail
    return {
      result: null,
      stdout: errorOutput,
      error: sandboxFailureDetail,
      sandboxId,
    }
  }

  if (execution.text) {
    stdoutChunks.push(execution.text)
  }
  if (execution.logs?.stdout) {
    stdoutChunks.push(...execution.logs.stdout)
  }
  if (execution.logs?.stderr) {
    stdoutChunks.push(...execution.logs.stderr)
  }

  const stdout = stdoutChunks.join('\n')
  let result: unknown = null
  const prefix = '__TG_RESULT__='
  const lines = stdout.split('\n')
  const marker = lines.find((l) => l.startsWith(prefix))
  let cleanedStdout = stdout
  if (marker) {
    const jsonPart = marker.slice(prefix.length)
    try {
      result = JSON.parse(jsonPart)
    } catch {
      result = jsonPart
    }
    cleanedStdout = lines.filter((l) => !l.startsWith(prefix)).join('\n')
  }

  return { result, stdout: cleanedStdout, sandboxId }
}

export async function executeInE2B(req: E2BExecutionRequest): Promise<E2BExecutionResult> {
  const { code, timeoutMs, beforeRun } = req
  const template = req.template?.trim() || undefined
  const scope = req.userScope?.trim() || undefined
  const { apiKey, maxConcurrentWarmSandboxes, keepWarmCapMs } = await resolveE2BServiceConfig()
  const cap = keepWarmCapMs ?? DEFAULT_E2B_KEEP_WARM_CAP_MS
  const keepWarmMs = normalizeKeepWarmMs(req.keepWarmMs, cap)
  logger.info('Executing code in E2B', {
    timeoutMs,
    template,
    userScope: scope,
    warmReuseEnabled: keepWarmMs > 0,
    keepWarmMs,
    codeLength: code.length,
    codeLines: code ? code.split('\n').length : 0,
  })
  if (!apiKey) throw new Error('E2B service API key is required when E2B is enabled')

  const run = (sandbox: Sandbox) => sandbox.runCode(code, { language: 'javascript', timeoutMs })
  if (keepWarmMs <= 0) {
    const sandbox = await createSandbox(template, apiKey)
    try {
      await beforeRun?.()
      return parseExecution(sandbox.sandboxId, await run(sandbox))
    } finally {
      try {
        await sandbox.kill()
      } catch {}
    }
  }

  const warmTimeout = Math.min(
    cap,
    keepWarmMs + Math.max(0, timeoutMs) + WARM_SANDBOX_TIMEOUT_BUFFER_MS
  )
  let replaced = false
  while (true) {
    const entry = await getWarmSandbox(template, apiKey, scope, maxConcurrentWarmSandboxes)
    const { sandbox, pendingRunsByScope, queue } = entry
    entry.pendingRuns++
    if (scope) pendingRunsByScope.set(scope, (pendingRunsByScope.get(scope) ?? 0) + 1)
    let release!: () => void
    entry.queue = new Promise<void>((resolve) => {
      release = resolve
    })
    let disposeReason: string | undefined
    await queue
    try {
      if (!warmEntries.has(entry)) continue
      clearTimeout(entry.killTimer)
      await beforeRun?.()
      let execution: Execution
      try {
        execution = await run(sandbox)
      } catch (error) {
        disposeReason = 'execution_failed'
        // Only the interpreter's pre-execution 404 is safe to retry.
        const { NotFoundError } = await import('@e2b/code-interpreter')
        if (replaced || !(error instanceof NotFoundError)) throw error
        replaced = true
        continue
      }
      const result = parseExecution(sandbox.sandboxId, execution)
      const completedAt = Date.now()
      try {
        await sandbox.setTimeout(warmTimeout)
      } catch {
        disposeReason = 'keep_warm_failed'
        result.completedAt = completedAt
      }
      return result
    } finally {
      entry.pendingRuns--
      if (scope) {
        const count = pendingRunsByScope.get(scope)! - 1
        if (count) pendingRunsByScope.set(scope, count)
        else pendingRunsByScope.delete(scope)
      }
      // Disposal awaits the queue itself. Release this slot before waiting for peers.
      release()
      if (disposeReason) await dispose(entry, disposeReason)
      else if (!entry.pendingRuns && warmEntries.has(entry)) {
        entry.killTimer = setTimeout(() => void dispose(entry, 'keep_warm_expired'), keepWarmMs)
        entry.killTimer.unref?.()
      }
    }
  }
}
