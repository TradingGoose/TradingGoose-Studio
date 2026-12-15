import { executeInE2B, isE2BWarmSandboxLimitError } from '@/lib/execution/e2b'
import { resolveExecutionRuntimeConfig } from '@/lib/execution/runtime-config'
import { buildPineTSFunctionIndicatorRuntimePrologue } from '@/lib/indicators/execution/e2b-script-builder'
import { FUNCTION_INDICATOR_USAGE_HINT } from '@/lib/indicators/execution/function-indicator-runtime'
import { formatE2BError } from './error-formatting'
import { executeFunctionInLocalVm, type LocalExecutionArgs } from './local-execution'
import { extractJavaScriptImports } from './typescript-utils'

const E2B_JS_WRAPPER_LINES = 3

type FunctionExecutionArgs = LocalExecutionArgs & {
  resolvedCode: string
  e2bUserScope?: string
  onImportExtractionError?: (error: unknown) => void
  onSandboxResult?: (meta: { sandboxId?: string; stdoutPreview?: string; error?: string }) => void
}

async function executeFunctionInE2B(
  {
    transpiledCode,
    resolvedCode,
    executionParams,
    envVars,
    contextVariables,
    indicatorRuntimeManifest,
    isCustomTool,
    timeout,
    e2bUserScope,
    beforeRun,
    onImportExtractionError,
    onSandboxResult,
  }: FunctionExecutionArgs,
  config: Awaited<ReturnType<typeof resolveExecutionRuntimeConfig>>
) {
  let prologue = ''
  let prologueLineCount = 0

  const { imports, remainingCode, importLineCount } = await extractJavaScriptImports(
    transpiledCode,
    onImportExtractionError
  )
  const importSection = imports ? `${imports}\n` : ''
  const codeBody = remainingCode

  prologue += `const params = JSON.parse(${JSON.stringify(JSON.stringify(executionParams))});\n`
  prologueLineCount++
  if (isCustomTool) {
    Object.keys(executionParams).forEach((key) => {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return
      prologue += `const ${key} = params[${JSON.stringify(key)}];\n`
      prologueLineCount++
    })
  }
  prologue += `const environmentVariables = JSON.parse(${JSON.stringify(JSON.stringify(envVars))});\n`
  prologueLineCount++

  for (const [k, v] of Object.entries(contextVariables)) {
    prologue += `const ${k} = JSON.parse(${JSON.stringify(JSON.stringify(v))});\n`
    prologueLineCount++
  }

  const indicatorRuntimePrologue = buildPineTSFunctionIndicatorRuntimePrologue({
    manifest: indicatorRuntimeManifest,
    usageHint: FUNCTION_INDICATOR_USAGE_HINT,
  })
  prologue += `${indicatorRuntimePrologue}\n`
  prologueLineCount += indicatorRuntimePrologue.split('\n').length

  const wrapped = [
    ';(async () => {',
    '  try {',
    '    const __tg_result = await (async () => {',
    `      ${codeBody.split('\n').join('\n      ')}`,
    '    })();',
    "    console.log('__TG_RESULT__=' + JSON.stringify(__tg_result));",
    '  } catch (error) {',
    '    console.log(String((error && (error.stack || error.message)) || error));',
    '    throw error;',
    '  }',
    '})();',
  ].join('\n')

  const codeForE2B = importSection + prologue + wrapped
  const execStart = Date.now()

  const {
    result: e2bResult,
    stdout: e2bStdout,
    sandboxId,
    error: e2bError,
    completedAt,
  } = await executeInE2B({
    code: codeForE2B,
    timeoutMs: timeout,
    beforeRun,
    template: config.e2bTemplate ?? undefined,
    keepWarmMs: config.e2bKeepWarmMs,
    userScope: e2bUserScope,
  })

  const executionTime = (completedAt ?? Date.now()) - execStart
  onSandboxResult?.({
    sandboxId,
    stdoutPreview: e2bStdout?.slice(0, 200),
    error: e2bError,
  })

  if (e2bError) {
    const { formattedError, cleanedOutput } = formatE2BError(
      e2bError,
      resolvedCode,
      prologueLineCount + importLineCount,
      E2B_JS_WRAPPER_LINES
    )

    return {
      success: false as const,
      result: null,
      error: formattedError,
      stdout: cleanedOutput,
      executionTime,
    }
  }

  return {
    success: true as const,
    result: e2bResult ?? null,
    stdout: e2bStdout,
    executionTime,
  }
}

export async function executeFunctionWithRuntimeGate(args: FunctionExecutionArgs) {
  const { requestId, e2bUserScope, onWarn } = args
  const config = await resolveExecutionRuntimeConfig()
  let checksMs = 0
  async function beforeRun() {
    if (args.beforeRun) {
      const start = Date.now()
      await args.beforeRun()
      checksMs += Date.now() - start
    }
  }

  if (config.useE2B) {
    try {
      const result = await executeFunctionInE2B({ ...args, beforeRun }, config)
      return {
        ...result,
        engine: 'e2b' as const,
        userCodeStartLine: 3,
        executionTime: result.executionTime - checksMs,
      }
    } catch (error) {
      if (!isE2BWarmSandboxLimitError(error)) throw error
      onWarn(`[${requestId}] E2B warm sandbox limit reached, falling back to local VM`, {
        error: error.message,
        ...error.details,
      })
    }
  }

  let running = false
  checksMs = 0
  const start = Date.now()
  const local = () => ({
    engine: 'local_vm' as const,
    stdout: '',
    executionTime: Date.now() - start - checksMs,
  })
  try {
    const result = await executeFunctionInLocalVm({
      ...args,
      beforeRun: async () => {
        await beforeRun()
        running = true
      },
      ownerKey: e2bUserScope ? `scope:${e2bUserScope}` : undefined,
    })
    return { ...local(), ...result, success: true as const }
  } catch (error) {
    if (!running) throw error
    return {
      ...local(),
      success: false as const,
      result: null,
      userCodeStartLine:
        (error as { __userCodeStartLine?: number } | null)?.__userCodeStartLine ?? 3,
      error: error instanceof Error ? error.message : String(error),
      rawError: error,
    }
  }
}
