import { isRunFenceConflictError } from '@mastra/core/storage'
import type { ErrorResponse } from '@/lib/copilot/native/contract'
import { CopilotRunCancelled, NativeTargetError } from '@/lib/copilot/native/errors'
import { safeInferenceError } from '@/lib/mastra/errors'

export function copilotFailureStatus(error: unknown, fallback = 503) {
  if (isRunFenceConflictError(error)) return 409
  return error instanceof NativeTargetError ? error.status : fallback
}

export function copilotFailure(error: unknown, apiKey?: string): ErrorResponse {
  const status = copilotFailureStatus(error)
  return {
    status: status < 500 ? 'refused' : 'failed',
    error: {
      code:
        error instanceof CopilotRunCancelled
          ? 'RUN_CANCELLED'
          : status === 403
            ? 'FORBIDDEN'
            : status === 409
              ? 'STALE_TARGET'
              : status < 500
                ? 'INVALID_REQUEST'
                : 'GENERATION_FAILED',
      message: isRunFenceConflictError(error)
        ? 'This conversation changed before the request completed.'
        : safeInferenceError(error, apiKey),
    },
  }
}
