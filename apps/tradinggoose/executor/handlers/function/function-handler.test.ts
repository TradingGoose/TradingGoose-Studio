import { expect, it, vi } from 'vitest'
import { DEFAULT_EXECUTION_TIMEOUT_MS } from '@/lib/execution/constants'
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { BlockType } from '@/executor/consts'
import { FunctionBlockHandler } from '@/executor/handlers/function/function-handler'
import { executeTool } from '@/tools'

vi.mock('@/tools', () => ({ executeTool: vi.fn() }))

const handler = new FunctionBlockHandler()
const context = createMockContext()
const block = { ...context.workflow.blocks[1], metadata: { id: BlockType.FUNCTION } }

it('handles only Function blocks', () => {
  expect(handler.canHandle(block)).toBe(true)
  expect(handler.canHandle(context.workflow.blocks[0])).toBe(false)
})

it.each([
  { code: 'return 1', timeout: undefined, source: 'return 1' },
  {
    code: [{ content: 'const x = 5' }, { content: 'return x' }],
    timeout: 5000,
    source: 'const x = 5\nreturn x',
  },
])(
  'passes code with the block identity and excludes runtime flags',
  async ({ code, timeout, source }) => {
    const output = { result: 'Success' }
    vi.mocked(executeTool).mockResolvedValueOnce({ success: true, output })
    expect(
      await handler.execute(
        block,
        { code, timeout, language: 'python', remoteExecution: false },
        context
      )
    ).toEqual(output)
    expect(executeTool).toHaveBeenLastCalledWith(
      'function_execute',
      {
        _context: { toolExecutionId: block.id },
        code: source,
        timeout: timeout ?? DEFAULT_EXECUTION_TIMEOUT_MS,
        envVars: {},
        workflowVariables: {},
        blockData: {},
        blockNameMapping: {},
      },
      false,
      context
    )
  }
)

it.each(['Code failed', undefined])('propagates tool failure (%s)', async (error) => {
  vi.mocked(executeTool).mockResolvedValueOnce({ success: false, error, output: {} })
  await expect(handler.execute(block, { code: 'throw Error()' }, context)).rejects.toThrow(
    error ?? 'Function execution failed'
  )
})
