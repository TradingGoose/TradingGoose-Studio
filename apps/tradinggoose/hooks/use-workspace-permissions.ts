'use client'

import { useCallback, useEffect, useState } from 'react'
import type { permissionTypeEnum } from '@tradinggoose/db/schema'
import { createWithEqualityFn as create } from 'zustand/traditional'
import { isSessionRecoveryAuthError } from '@/lib/auth/auth-error-copy'
import { handleAuthError, isAuthErrorStatus } from '@/lib/auth/auth-error-handler'
import { createLogger } from '@/lib/logs/console/logger'
import type { WorkspacePermissionSource } from '@/lib/permissions/utils'
import { usePathname } from '@/i18n/navigation'
import { API_ENDPOINTS } from '@/stores/constants'

const logger = createLogger('useWorkspacePermissions')

export type PermissionType = (typeof permissionTypeEnum.enumValues)[number]

export interface WorkspaceUser {
  userId: string
  email: string
  name: string | null
  image: string | null
  permissionType: PermissionType
  explicitPermissionType: PermissionType | null
  permissionSource: WorkspacePermissionSource
}

export interface WorkspacePermissions {
  users: WorkspaceUser[]
  total: number
  currentUserPermission: PermissionType
}

interface UseWorkspacePermissionsReturn {
  permissions: WorkspacePermissions | null
  loading: boolean
  error: string | null
  updatePermissions: (newPermissions: WorkspacePermissions) => void
  refetch: () => Promise<void>
}

/**
 * Custom hook to fetch and manage workspace permissions
 *
 * @param workspaceId - The workspace ID to fetch permissions for
 * @returns Object containing permissions data, loading state, error state, and refetch function
 */
type WorkspacePermissionsRecord = {
  permissions: WorkspacePermissions | null
  loading: boolean
  error: string | null
}

interface WorkspacePermissionsStoreState {
  records: Record<string, WorkspacePermissionsRecord>
  inFlight: Partial<Record<string, Promise<void>>>
  setRecord: (recordKey: string, partial: Partial<WorkspacePermissionsRecord>) => void
  fetchPermissions: (
    recordKey: string,
    workspaceId: string,
    options: { callbackPathname: string; force?: boolean }
  ) => Promise<void>
}

const createDefaultRecord = (): WorkspacePermissionsRecord => ({
  permissions: null,
  loading: false,
  error: null,
})

const useWorkspacePermissionsStore = create<WorkspacePermissionsStoreState>((set, get) => ({
  records: {},
  inFlight: {},
  setRecord: (recordKey, partial) =>
    set((state) => {
      const prev = state.records[recordKey] ?? createDefaultRecord()
      return {
        records: {
          ...state.records,
          [recordKey]: {
            ...prev,
            ...partial,
          },
        },
      }
    }),
  fetchPermissions: async (recordKey, workspaceId, options) => {
    const { callbackPathname, force = false } = options
    if (force) {
      // A forced read follows every earlier request for this same canonical record.
      // Recheck after each await so simultaneous forced readers cannot overlap.
      while (get().inFlight[recordKey]) await get().inFlight[recordKey]
    }
    const { records, inFlight, setRecord } = get()

    if (!force) {
      if (inFlight[recordKey]) return inFlight[recordKey]

      const existing = records[recordKey]
      if (isSessionRecoveryAuthError(existing?.error)) {
        return
      }
      if (existing?.permissions && !existing?.error) {
        return
      }
    }

    const isCurrent = () => get().inFlight[recordKey] === fetchPromise
    // Register before starting even a synchronously failing transport.
    const fetchPromise = Promise.resolve().then(async () => {
      try {
        if (!isCurrent()) return
        setRecord(recordKey, { loading: true })

        const response = await fetch(API_ENDPOINTS.WORKSPACE_PERMISSIONS(workspaceId))
        if (!isCurrent()) return

        if (!response.ok) {
          if (response.status === 404) {
            throw new Error('Workspace not found or access denied')
          }
          if (isAuthErrorStatus(response.status)) {
            await handleAuthError('workspace-permissions', callbackPathname)
            if (!isCurrent()) return
            setRecord(recordKey, {
              permissions: null,
              loading: false,
              error: 'SESSION_EXPIRED',
            })
            return
          }
          throw new Error(`Failed to fetch permissions: ${response.statusText}`)
        }

        const data: WorkspacePermissions = await response.json()
        if (!isCurrent()) return

        logger.info('Workspace permissions loaded', {
          workspaceId,
          userCount: data.total,
          users: data.users.map((u) => ({ email: u.email, permissions: u.permissionType })),
        })

        setRecord(recordKey, {
          permissions: data,
          loading: false,
          error: null,
        })
      } catch (err) {
        if (!isCurrent()) return
        const permissionLoadFailure = err instanceof Error ? err.message : 'Unknown error occurred'
        logger.error('Failed to fetch workspace permissions', {
          workspaceId,
          error: permissionLoadFailure,
        })
        setRecord(recordKey, {
          loading: false,
          error: permissionLoadFailure,
        })
      } finally {
        set((state) => {
          if (!isCurrent()) return state
          const next = { ...state.inFlight }
          delete next[recordKey]
          return { inFlight: next }
        })
      }
    })

    set((state) => ({
      inFlight: {
        ...state.inFlight,
        [recordKey]: fetchPromise,
      },
    }))

    await fetchPromise
  },
}))

function getRecordKey(workspaceId: string, userId: string) {
  return `${userId}:${workspaceId}`
}

export function resetWorkspacePermissionsStore() {
  useWorkspacePermissionsStore.setState({ records: {}, inFlight: {} })
}

export function refreshWorkspaceAccess(workspaceIds: string[], userId?: string) {
  if (!workspaceIds.length) return
  useWorkspacePermissionsStore.setState((state) => {
    const records = { ...state.records }
    const inFlight = { ...state.inFlight }
    for (const key of new Set([...Object.keys(records), ...Object.keys(inFlight)])) {
      if (
        workspaceIds.some((workspaceId) =>
          userId ? key === getRecordKey(workspaceId, userId) : key.endsWith(`:${workspaceId}`)
        )
      ) {
        delete records[key]
        delete inFlight[key]
      }
    }
    return { records, inFlight }
  })
  window.dispatchEvent(
    new CustomEvent('workspace-authority-changed', {
      detail: { workspaceIds, userId },
    })
  )
}

export function useWorkspacePermissions(
  workspaceId: string,
  userId: string,
  options: { requireFresh?: boolean } = {}
): UseWorkspacePermissionsReturn {
  const callbackPathname = usePathname()
  const requireFresh = options.requireFresh === true
  const [freshRecordKey, setFreshRecordKey] = useState<string | null>(null)
  const recordKey = getRecordKey(workspaceId, userId)
  const record = useWorkspacePermissionsStore((state) => state.records[recordKey])
  const fetchPermissions = useWorkspacePermissionsStore((state) => state.fetchPermissions)
  const setRecord = useWorkspacePermissionsStore((state) => state.setRecord)

  const refetch = useCallback(
    () => fetchPermissions(recordKey, workspaceId, { callbackPathname, force: true }),
    [workspaceId, recordKey, callbackPathname, fetchPermissions]
  )

  useEffect(() => {
    let active = true
    const load = async (request: Promise<void>) => {
      try {
        await request
        if (active && requireFresh) setFreshRecordKey(recordKey)
      } catch (error) {
        logger.error('Failed to load workspace permissions', { workspaceId, error })
      }
    }
    void load(fetchPermissions(recordKey, workspaceId, { callbackPathname, force: requireFresh }))
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceIds: string[]; userId?: string }>).detail
      if (!detail.workspaceIds.includes(workspaceId) || (detail.userId && detail.userId !== userId))
        return
      void load(useWorkspacePermissionsStore.getState().inFlight[recordKey] ?? refetch())
    }
    window.addEventListener('workspace-authority-changed', refresh)
    return () => {
      active = false
      window.removeEventListener('workspace-authority-changed', refresh)
    }
  }, [workspaceId, userId, recordKey, callbackPathname, fetchPermissions, requireFresh, refetch])

  const updatePermissions = useCallback(
    (newPermissions: WorkspacePermissions) => {
      setRecord(recordKey, {
        permissions: newPermissions,
        loading: false,
        error: null,
      })
    },
    [recordKey, setRecord]
  )

  return {
    permissions: record?.permissions ?? null,
    loading: (requireFresh && freshRecordKey !== recordKey) || (record?.loading ?? true),
    error: record?.error ?? null,
    updatePermissions,
    refetch,
  }
}
