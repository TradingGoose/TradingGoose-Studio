import { describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'

vi.mock('@tradinggoose/db/schema', () => ({
  apiKey: {},
  permissions: {},
  workflow: {},
  workspace: {},
}))

vi.mock('@/lib/auth', () => ({
  getSession: vi.fn(),
}))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: vi.fn(() => ({
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  })),
}))

vi.mock('@/lib/urls/utils', () => ({
  getBaseUrl: vi.fn(() => 'http://localhost'),
}))

import { hasWorkflowChanged, workflowHasResponseBlock } from '@/lib/workflows/utils'
import {
  createWorkflowSnapshot,
  readWorkflowSnapshot,
  setWorkflowState,
} from '@/lib/yjs/workflow-session'

const baseState = {
  blocks: {},
  edges: [],
  loops: {},
  parallels: {},
}

describe('hasWorkflowChanged', () => {
  it('ignores block identity after reverting deployed content', () => {
    const doc = new Y.Doc()
    setWorkflowState(
      doc,
      createWorkflowSnapshot({
        blocks: {
          block: {
            id: 'block',
            type: 'function',
            name: 'Function',
            enabled: true,
            position: { x: 0, y: 0 },
            outputs: {},
            subBlocks: {},
          },
        },
      })
    )
    const deployed = readWorkflowSnapshot(doc)
    setWorkflowState(doc, createWorkflowSnapshot())
    expect(hasWorkflowChanged(readWorkflowSnapshot(doc), deployed)).toBe(true)
    setWorkflowState(doc, deployed)
    const reverted = readWorkflowSnapshot(doc)
    expect(reverted.blocks.block.data?.instanceId).not.toBe(deployed.blocks.block.data?.instanceId)
    expect(hasWorkflowChanged(reverted, deployed)).toBe(false)
    expect(hasWorkflowChanged(deployed, reverted)).toBe(false)
    const withoutIdentity = structuredClone(deployed)
    withoutIdentity.blocks.block.data = undefined
    expect(hasWorkflowChanged(reverted, withoutIdentity)).toBe(false)
    expect(hasWorkflowChanged(withoutIdentity, reverted)).toBe(false)
    const reparented = structuredClone(reverted)
    reparented.blocks.block.data!.parentId = 'container'
    expect(hasWorkflowChanged(reparented, deployed)).toBe(true)
    doc.destroy()
  })

  it.each([
    ['agent', 'tools'],
    ['human_in_the_loop', 'notification'],
  ])('compares executable %s tools independently of their editor fields', (type, fieldId) => {
    const stateWithTool = (tool: Record<string, unknown>, fields = {}) => ({
      ...baseState,
      blocks: {
        block: {
          type,
          subBlocks: { [fieldId]: { type: 'tool-input', value: [tool] }, ...fields },
        } as any,
      },
    })
    const tool = { toolId: 'serper_search', isExpanded: false, params: { query: 'before' } }
    const deployed = stateWithTool(tool)
    const initialized = { ...tool, instanceId: 'editor-row' }
    const parameterField = `${fieldId}-tool-editor-row-query`
    const editorFields = { [parameterField]: { value: 'before' } }
    const inspected = stateWithTool(initialized, editorFields)
    expect(hasWorkflowChanged(inspected, deployed)).toBe(false)
    expect(hasWorkflowChanged(deployed, inspected)).toBe(false)
    expect(
      hasWorkflowChanged(
        stateWithTool(initialized, { [parameterField]: { value: 'stale' } }),
        inspected
      )
    ).toBe(false)
    expect(
      hasWorkflowChanged(stateWithTool(tool, { 'other-tool-row-query': { value: '' } }), deployed)
    ).toBe(true)
    expect(
      hasWorkflowChanged(
        stateWithTool({ ...initialized, params: { query: 'after' } }, editorFields),
        inspected
      )
    ).toBe(true)
  })

  it('detects variable-only workflow changes', () => {
    const deployedState = {
      ...baseState,
      variables: {
        first: {
          id: 'var-1',
          name: 'region',
          type: 'plain',
          value: 'us-east-1',
        },
      },
    }

    const currentState = {
      ...baseState,
      variables: {
        first: {
          id: 'var-1',
          name: 'region',
          type: 'plain',
          value: 'us-west-2',
        },
      },
    }

    expect(hasWorkflowChanged(currentState as any, deployedState as any)).toBe(true)
  })

  it('ignores equivalent variable payloads', () => {
    const deployedState = {
      ...baseState,
      variables: {
        first: {
          id: 'var-1',
          name: 'region',
          config: {
            default: 'us-east-1',
            editable: true,
          },
        },
      },
    }

    const currentState = {
      ...baseState,
      variables: {
        first: {
          config: {
            editable: true,
            default: 'us-east-1',
          },
          name: 'region',
          id: 'var-1',
        },
      },
    }

    expect(hasWorkflowChanged(currentState as any, deployedState as any)).toBe(false)
  })
})

describe('workflowHasResponseBlock', () => {
  it('requires a completed response block instead of only output.response', () => {
    const output = { response: { data: { ok: true }, status: 200, headers: {} } }

    expect(
      workflowHasResponseBlock({
        success: true,
        output,
        logs: [],
      })
    ).toBe(false)

    expect(
      workflowHasResponseBlock({
        success: true,
        output,
        logs: [
          {
            id: 'utils.test.ts:saved-occurrence:1',
            blockId: 'response-1',
            blockType: 'response',
            success: true,
          } as any,
        ],
      })
    ).toBe(true)

    expect(
      workflowHasResponseBlock({
        success: true,
        output,
        logs: [],
        metadata: { duration: 1, hasResponseBlock: true },
      })
    ).toBe(true)
  })
})
