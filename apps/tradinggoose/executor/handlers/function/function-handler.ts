import { DEFAULT_EXECUTION_TIMEOUT_MS } from '@/lib/execution/constants'
import { BlockType } from '@/executor/consts'
import {
  collectBlockData,
  withBlockToolExecutionContext,
} from '@/executor/handlers/tool-execution-context'
import type { BlockHandler, ExecutionContext } from '@/executor/types'
import type { SerializedBlock } from '@/serializer/types'
import { executeTool } from '@/tools'

export class FunctionBlockHandler implements BlockHandler {
  canHandle(block: SerializedBlock): boolean {
    return block.metadata?.id === BlockType.FUNCTION
  }

  async execute(
    block: SerializedBlock,
    inputs: Record<string, any>,
    context: ExecutionContext
  ): Promise<any> {
    const codeContent = Array.isArray(inputs.code)
      ? inputs.code.map((c: { content: string }) => c.content).join('\n')
      : inputs.code

    const result = await executeTool(
      'function_execute',
      withBlockToolExecutionContext(
        {
          code: codeContent,
          timeout: inputs.timeout || DEFAULT_EXECUTION_TIMEOUT_MS,
          envVars: context.environmentVariables || {},
          workflowVariables: context.workflowVariables || {},
          ...collectBlockData(context),
        },
        block,
        context
      ),
      false,
      context
    )

    if (!result.success) {
      throw new Error(result.error || 'Function execution failed')
    }

    return result.output
  }
}
