import type { Execution, RunCodeOpts, Sandbox } from '@e2b/code-interpreter'
import { createLogger } from '@/lib/logs/console/logger'
import { resolveE2BServiceConfig } from '@/lib/system-services/runtime'

export interface E2BExecutionRequest {
  code: string
  timeoutMs: number
  template?: string
  keepWarmMs?: number
  userScope?: string
  beforeRun?: (sandboxId: string) => Promise<number>
  onUnconfirmedTermination?: () => void
}

export interface E2BExecutionResult {
  executionTime: number
  rawError?: unknown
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

async function killSandbox(sandbox: Sandbox, onFailure?: () => void) {
  try {
    await sandbox.kill()
  } catch (error) {
    onFailure?.()
    logger.warn('E2B sandbox termination failed', { sandboxId: sandbox.sandboxId, error })
  }
}

async function dispose(entry: WarmSandboxEntry, reason: string, onFailure?: () => void) {
  if (!warmEntries.delete(entry)) return onFailure?.()
  clearTimeout(entry.killTimer)
  await entry.queue
  await killSandbox(entry.sandbox, onFailure)
  logger.debug('Removed sandbox from warm pool', {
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

function parseExecution(
  sandboxId: string,
  execution: Execution,
  executionTime: number
): E2BExecutionResult {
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
      executionTime,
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

  return { executionTime, ...parseOutput(sandboxId, stdoutChunks) }
}

function parseOutput(sandboxId: string, stdoutChunks: string[]) {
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

export async function isE2BSandboxGone(sandboxId: string) {
  const { Sandbox, SandboxNotFoundError } = await import('@e2b/code-interpreter')
  const { apiKey } = await resolveE2BServiceConfig()
  if (!apiKey) return false
  try {
    await Sandbox.getInfo(sandboxId, { apiKey })
    return false
  } catch (error) {
    if (error instanceof SandboxNotFoundError) return true
    logger.warn('Could not verify E2B sandbox', { sandboxId, error })
    return false
  }
}

export async function executeInE2B(req: E2BExecutionRequest): Promise<E2BExecutionResult> {
  const startedAt = Date.now()
  let renewalMs = 0
  const elapsed = () => Date.now() - startedAt - renewalMs
  const { code, timeoutMs } = req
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

  // The SDK discards the partial Execution when its response stream breaks.
  const output: string[] = []
  const callbacks: RunCodeOpts = {
    onStdout: ({ line }) => output.push(line),
    onStderr: ({ line }) => output.push(line),
    onResult: ({ text }) => output.push(text ?? ''),
    onError: ({ name, value }) => output.push(`${name}: ${value}`),
  }
  const runOptions = async (sandbox: Sandbox) => ({
    ...callbacks,
    language: 'javascript' as const,
    timeoutMs: req.beforeRun ? await req.beforeRun(sandbox.sandboxId) : timeoutMs,
  })
  const { NotFoundError, TimeoutError } = await import('@e2b/code-interpreter')
  let onKillFailure: (() => void) | undefined
  const runFailure = (sandbox: Sandbox, error: unknown): E2BExecutionResult => {
    // Only a missing sandbox without output rules out a live execution after dispatch.
    if (output.length || !(error instanceof NotFoundError))
      onKillFailure = req.onUnconfirmedTermination
    const executionTimedOut =
      error instanceof TimeoutError &&
      error.message ===
        "Execution timed out — the 'timeoutMs' option can be used to increase this timeout"
    if (!executionTimedOut && !output.length) throw error
    return {
      executionTime: elapsed(),
      sandboxId: sandbox.sandboxId,
      result: null,
      stdout: parseOutput(sandbox.sandboxId, output).stdout,
      error: error instanceof Error ? error.message : String(error),
      rawError: output.length ? error : undefined,
    }
  }
  if (keepWarmMs <= 0) {
    const sandbox = await createSandbox(template, apiKey)
    try {
      return await sandbox.runCode(code, await runOptions(sandbox)).then(
        (execution) => parseExecution(sandbox.sandboxId, execution, elapsed()),
        (error) => runFailure(sandbox, error)
      )
    } finally {
      await killSandbox(sandbox, onKillFailure)
    }
  }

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
      const options = await runOptions(sandbox)
      let execution: Execution
      let dispatched = false
      try {
        // The idle deadline belongs to the previous call. Renew from this turn's limit.
        if (options.timeoutMs > 0) {
          const renewalStart = Date.now()
          try {
            await sandbox.setTimeout(options.timeoutMs + WARM_SANDBOX_TIMEOUT_BUFFER_MS)
          } finally {
            renewalMs += Date.now() - renewalStart
          }
        }
        dispatched = true
        execution = await sandbox.runCode(code, options)
      } catch (error) {
        disposeReason = 'execution_failed'
        if (!replaced && !output.length && error instanceof NotFoundError) {
          replaced = true
          continue
        }
        if (!dispatched) throw error
        return runFailure(sandbox, error)
      }
      const result = parseExecution(sandbox.sandboxId, execution, elapsed())
      try {
        await sandbox.setTimeout(Math.min(cap, keepWarmMs + WARM_SANDBOX_TIMEOUT_BUFFER_MS))
      } catch {
        disposeReason = 'keep_warm_failed'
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
      if (disposeReason) await dispose(entry, disposeReason, onKillFailure)
      else if (!entry.pendingRuns && warmEntries.has(entry)) {
        entry.killTimer = setTimeout(() => void dispose(entry, 'keep_warm_expired'), keepWarmMs)
        entry.killTimer.unref?.()
      }
    }
  }
}
