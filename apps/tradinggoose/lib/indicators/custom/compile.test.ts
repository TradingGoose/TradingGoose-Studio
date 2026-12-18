import { beforeEach, describe, expect, it, vi } from 'vitest'
import { executeInE2B } from '@/lib/execution/e2b'
import { compileIndicator } from '@/lib/indicators/custom/compile'
import { executeIndicatorInLocalVm } from '@/lib/indicators/execution/local-executor'
import type { BarMs, NormalizedPineSignal } from '@/lib/indicators/types'

vi.mock('@/lib/execution/e2b', () => ({
  executeInE2B: vi.fn(),
  isE2BWarmSandboxLimitError: vi.fn((error: unknown) => {
    const maybeError = error as { code?: string; name?: string } | undefined
    return (
      maybeError?.code === 'E2B_WARM_SANDBOX_LIMIT_REACHED' ||
      maybeError?.name === 'E2BWarmSandboxLimitError'
    )
  }),
}))
vi.mock('@/lib/execution/local-saturation-limit', () => ({
  isLocalVmSaturationLimitError: vi.fn(() => false),
  withLocalVmSaturationLimit: vi.fn(
    async ({ task }: { task: () => Promise<unknown> }) => await task()
  ),
}))
vi.mock('@/lib/indicators/execution/local-executor', () => ({
  executeIndicatorInLocalVm: vi.fn(),
}))

const mockExecuteInE2B = vi.mocked(executeInE2B)
const mockExecuteIndicatorInLocalVm = vi.mocked(executeIndicatorInLocalVm)

const testBars: BarMs[] = [
  {
    openTime: 1_000,
    closeTime: 2_000,
    open: 1,
    high: 2,
    low: 1,
    close: 2,
    volume: 100,
  },
  {
    openTime: 2_000,
    closeTime: 3_000,
    open: 2,
    high: 3,
    low: 2,
    close: 3,
    volume: 120,
  },
]

describe('compileIndicator E2B runtime', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockExecuteIndicatorInLocalVm.mockResolvedValue({
      context: {
        indicator: { overlay: true },
        plots: {
          MA: {
            title: 'MA',
            options: { style: 'style_line', overlay: true, color: '#ff0000' },
            data: [{ time: 2_000, value: 3 }],
          },
        },
      },
      transpiledCode: 'local transpiled',
      triggerSignals: [],
      triggerWarnings: [],
    } as any)
  })

  it('uses E2B execution when requested', async () => {
    mockExecuteInE2B.mockResolvedValue({
      completedAt: Date.now(),
      result: {
        context: {
          indicator: { overlay: true },
          plots: {
            MA: {
              title: 'MA',
              options: { style: 'style_line', overlay: true, color: '#ff0000' },
              data: [{ time: 2_000, value: 3 }],
            },
          },
        },
        transpiledCode: 'transpiled',
      },
      stdout: '',
    })

    const result = await compileIndicator({
      pineCode: `
indicator('Test', { overlay: true });
plot(close, 'MA');
`,
      barsMs: testBars,
      useE2B: true,
      executionTimeoutMs: 9_999,
      e2bTemplate: 'tpl_indicator',
      e2bKeepWarmMs: 300_000,
    })

    expect(mockExecuteInE2B).toHaveBeenCalledWith(
      expect.objectContaining({
        timeoutMs: 9_999,
        template: 'tpl_indicator',
        keepWarmMs: 300_000,
      })
    )
    const e2bCode = mockExecuteInE2B.mock.calls[0]?.[0]?.code as string
    expect(e2bCode).toContain("import('pinets')")
    expect(result.output).not.toBeNull()
    expect(result.output?.series).toHaveLength(1)
    expect(result.executionError).toBeUndefined()
    expect(result.transpiledCode).toBe('transpiled')
  })

  it('surfaces E2B execution errors', async () => {
    mockExecuteInE2B.mockResolvedValue({
      completedAt: Date.now(),
      result: null,
      stdout: 'Traceback details',
      error: 'RuntimeError: boom',
    })

    const result = await compileIndicator({
      pineCode: `
indicator('Test', { overlay: true });
plot(close, 'MA');
`,
      barsMs: testBars,
      useE2B: true,
      executionTimeoutMs: 5_000,
    })

    expect(result.output).toBeNull()
    expect(result.executionError?.message).toContain('RuntimeError: boom')
    expect(result.executionError?.message).toContain('Traceback details')
  })

  it.each([false, true])(
    'uses E2B trigger results without repeating evaluation (trigger: %s)',
    async (triggered) => {
      const signals: NormalizedPineSignal[] = triggered
        ? [
            {
              event: 'cross',
              input: 'Crossed',
              signal: 'long',
              position: 'aboveBar',
              time: 2,
              barIndex: 1,
            },
          ]
        : []
      const warnings = [{ code: 'indicator_trigger_invalid_input', message: 'Input required' }]
      mockExecuteInE2B.mockResolvedValue({
        completedAt: Date.now(),
        result: { context: { plots: {} }, triggerSignals: signals, triggerWarnings: warnings },
        stdout: '',
      })

      const result = await compileIndicator({
        pineCode:
          "trigger('cross', { condition: close > open, input: 'Crossed', signal: 'long' });",
        barsMs: testBars,
        useE2B: true,
      })

      expect(result.output?.triggers).toEqual(signals)
      expect(result.warnings).toEqual(expect.arrayContaining(warnings))
      expect(mockExecuteInE2B).toHaveBeenCalledTimes(1)
      expect(mockExecuteIndicatorInLocalVm).not.toHaveBeenCalled()
    }
  )

  it('falls back to local VM when E2B warm pool limit is reached', async () => {
    mockExecuteInE2B.mockRejectedValue({
      name: 'E2BWarmSandboxLimitError',
      code: 'E2B_WARM_SANDBOX_LIMIT_REACHED',
      details: {
        activeWarmSandboxes: 2,
        pendingWarmSandboxes: 1,
        maxConcurrentWarmSandboxes: 3,
      },
    })

    const result = await compileIndicator({
      pineCode: `
indicator('Test', { overlay: true });
plot(close, 'MA');
`,
      barsMs: testBars,
      useE2B: true,
      executionTimeoutMs: 5_000,
    })

    expect(mockExecuteInE2B).toHaveBeenCalled()
    expect(mockExecuteIndicatorInLocalVm).toHaveBeenCalled()
    expect(result.output).not.toBeNull()
    expect(result.executionError).toBeUndefined()
  })
})
