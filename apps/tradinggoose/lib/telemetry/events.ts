import { z } from 'zod'

const metric = z.number().optional()
const clientEvent = z.discriminatedUnion('category', [
  z.object({
    category: z.literal('error'),
    action: z.enum(['unhandled_error', 'unhandled_rejection']),
    timestamp: metric,
  }),
  z.object({
    category: z.literal('performance'),
    action: z.literal('web_vital'),
    label: z.enum(['LCP', 'FID', 'CLS']),
    value: z.number(),
    timestamp: metric,
  }),
  z.object({
    category: z.literal('workflow'),
    action: z.enum([
      'workflow_execution_started',
      'workflow_execution_completed',
      'workflow_execution_cancelled',
      'workflow_execution_failed',
      'block_execution_start',
      'block_execution',
      'block_execution_error',
    ]),
    blockCount: metric,
    connectionCount: metric,
    executedBlockCount: metric,
    blockLogs: metric,
    duration: metric,
    durationMs: metric,
    iterationIndex: metric,
    inputSize: metric,
    success: z.boolean().optional(),
    timestamp: metric,
  }),
])

const clientPayload = z.discriminatedUnion('category', [
  z.object({
    category: z.literal('batch'),
    action: z.literal('client_events'),
    events: z.array(clientEvent),
    timestamp: metric,
  }),
  z.object({
    category: z.literal('consent'),
    action: z.literal('enable_from_settings'),
    timestamp: z.iso.datetime().optional(),
  }),
])

export const telemetrySchema = z.union([clientPayload, clientEvent])
export type ClientTelemetryEvent = z.infer<typeof clientEvent>
export type ClientTelemetryPayload = z.infer<typeof clientPayload>
