import { NativeTargetError } from '@/lib/copilot/native/errors'

// Instrumentation and route handlers can live in separate Next.js bundles in the same process.
const host = globalThis as typeof globalThis & {
  __TRADINGGOOSE_COPILOT__?: { draining: boolean; pending: Set<Promise<unknown>> }
}

function lifecycle() {
  return (host.__TRADINGGOOSE_COPILOT__ ??= { draining: false, pending: new Set() })
}

export function assertCopilotAcceptingWork() {
  if (lifecycle().draining) throw new NativeTargetError('Studio is shutting down', 503)
}

export function trackCopilotWork<T>(work: Promise<T>): Promise<T> {
  const { pending } = lifecycle()
  pending.add(work)
  const settled = () => pending.delete(work)
  void work.then(settled, settled)
  return work
}

export async function drainCopilotWork() {
  const state = lifecycle()
  state.draining = true
  while (state.pending.size) await Promise.allSettled(state.pending)
}
