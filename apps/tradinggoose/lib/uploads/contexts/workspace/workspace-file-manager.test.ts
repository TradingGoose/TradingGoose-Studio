/** @vitest-environment node */
import { beforeEach, expect, it, vi } from 'vitest'
import { checkStorageQuota } from '@/lib/billing/storage'
import { firefliesUploadAudioTool } from '@/tools/fireflies/upload_audio'
import { formatRequestParams } from '@/tools/utils'
import {
  deleteWorkspaceFile,
  resolveAuthorizedWorkspaceFileReference,
  uploadWorkspaceFile,
} from './workspace-file-manager'

const state = vi.hoisted(() => ({
  row: null as any,
  access: vi.fn(),
  read: vi.fn(),
  upload: vi.fn(),
  sign: vi.fn(),
  deleted: vi.fn(),
  events: [] as string[],
  locked: false,
  rejectCommit: false,
  bytes: 10,
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => {
      state.read()
      return {
        from: () => ({ where: () => ({ limit: async () => (state.row ? [state.row] : []) }) }),
      }
    },
    delete: () => ({
      where: () => ({
        returning: async () => {
          expect(state.locked).toBe(true)
          state.events.push('delete-row')
          const rows = state.row ? [state.row] : []
          state.row = null
          return rows
        },
      }),
    }),
    insert: () => ({
      values: async (row: unknown) => {
        state.row = row
      },
    }),
  },
}))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: state.access }))
vi.mock('@/lib/billing/storage', () => ({
  checkStorageQuota: vi.fn(),
  withWorkspaceStorage: async (_ids: string[], mutate: (tx: unknown) => unknown) => {
    const original = state.row
    state.locked = true
    try {
      const result = await mutate((await import('@tradinggoose/db')).db)
      if (state.rejectCommit) throw new Error('Transaction failed')
      if (original && !state.row) state.bytes -= 10
      state.events.push('commit')
      return result
    } catch (error) {
      state.row = original
      state.events.push('rollback')
      throw error
    } finally {
      state.locked = false
    }
  },
}))
vi.mock('@/lib/uploads/core/storage-service', () => ({
  uploadFile: state.upload,
  generatePresignedDownloadUrl: state.sign,
  downloadFile: vi.fn(),
  deleteFile: state.deleted,
}))
vi.mock('@/lib/uploads', () => ({ getServePathPrefix: () => '/api/files/serve/s3/' }))
beforeEach(() => {
  vi.clearAllMocks()
  state.events = []
  state.locked = false
  state.rejectCommit = false
  state.bytes = 10
  state.deleted.mockImplementation(async () => {
    expect(state.locked).toBe(false)
    state.events.push('delete-object')
  })
  state.row = {
    id: 'file',
    key: 'workspace/document.txt',
    workspaceId: 'workspace',
    name: 'document.txt',
    type: 'text/plain',
  }
  state.access.mockResolvedValue({ hasAccess: true, canWrite: true })
  state.sign.mockReset().mockResolvedValue('https://storage.example/audio.mp3?signed=now')
  state.upload.mockResolvedValue({ key: 'workspace/audio.mp3' })
  vi.mocked(checkStorageQuota).mockResolvedValue({ allowed: true } as any)
})
it('uses the actual stored workspace row even when the request labels it general', async () => {
  const file = await resolveAuthorizedWorkspaceFileReference(
    '/api/files/serve/s3/workspace/document.txt?context=general',
    'actor'
  )
  expect(file?.workspaceId).toBe('workspace')
  expect(state.access).toHaveBeenCalledWith('workspace', 'actor')
})
it('rejects missing permission and inconsistent URL locators', async () => {
  state.access.mockResolvedValueOnce({ hasAccess: false })
  await expect(
    resolveAuthorizedWorkspaceFileReference('workspace/document.txt', 'actor')
  ).rejects.toThrow('denied')
  await expect(
    resolveAuthorizedWorkspaceFileReference(
      '/api/files/serve/workspace/document.txt?fileId=other',
      'actor'
    )
  ).rejects.toThrow('denied')
})
it('returns no workspace owner for ordinary files and rejects a missing declared workspace file', async () => {
  state.row = null
  expect(await resolveAuthorizedWorkspaceFileReference('general.txt', 'actor')).toBeNull()
  await expect(
    resolveAuthorizedWorkspaceFileReference('/api/files/serve/missing?context=workspace', 'actor')
  ).rejects.toThrow('denied')
})

it('signs new workspace uploads at the actual Fireflies request boundary', async () => {
  state.row = null
  const file = await uploadWorkspaceFile(
    'workspace',
    'actor',
    Buffer.from('recording'),
    'audio.mp3',
    'audio/mpeg'
  )
  expect(file.url).toMatch(/^\/api\/files\/serve\/s3\//)
  expect(state.sign).not.toHaveBeenCalled()
  const request = await formatRequestParams(firefliesUploadAudioTool, {
    apiKey: 'service-key',
    audioFile: file,
    _context: { userId: 'actor' },
  })
  expect(JSON.parse(request.body as string).variables.input.url).toBe(
    'https://storage.example/audio.mp3?signed=now'
  )
  expect(state.sign).toHaveBeenCalledExactlyOnceWith(
    'workspace/audio.mp3',
    'workspace',
    86400,
    'actor'
  )
  expect(state.access).toHaveBeenCalledWith('workspace', 'actor')
})

it('resolves saved workspace picker paths and refuses revoked access or signing failures', async () => {
  const params = {
    apiKey: 'service-key',
    audioFile: { path: '/api/files/serve/s3/workspace%2Fdocument.txt?context=workspace' },
    _context: { userId: 'actor' },
  }
  expect((await formatRequestParams(firefliesUploadAudioTool, params)).body).toContain(
    'https://storage.example/audio.mp3?signed=now'
  )
  expect(state.sign).toHaveBeenCalledWith('workspace/document.txt', 'workspace', 86400, 'actor')
  state.sign.mockClear()
  state.access.mockResolvedValueOnce({ hasAccess: false })
  await expect(formatRequestParams(firefliesUploadAudioTool, params)).rejects.toThrow('denied')
  expect(state.sign).not.toHaveBeenCalled()
  await expect(
    formatRequestParams(firefliesUploadAudioTool, { ...params, _context: undefined })
  ).rejects.toThrow('denied')
  expect(state.sign).not.toHaveBeenCalled()
  state.sign.mockRejectedValueOnce(new Error('Signing unavailable'))
  await expect(formatRequestParams(firefliesUploadAudioTool, params)).rejects.toThrow(
    'Signing unavailable'
  )
  state.sign.mockResolvedValueOnce('/api/files/serve/workspace/document.txt')
  await expect(formatRequestParams(firefliesUploadAudioTool, params)).rejects.toThrow(
    'Audio URL must be a valid HTTPS URL'
  )
})

it('forwards ordinary HTTPS audio without accessing workspace storage', async () => {
  const request = await formatRequestParams(firefliesUploadAudioTool, {
    apiKey: 'service-key',
    audioUrl: 'https://example.com/recording.mp3',
  })
  expect(JSON.parse(request.body as string).variables.input.url).toBe(
    'https://example.com/recording.mp3'
  )
  expect(state.read).not.toHaveBeenCalled()
  expect(state.sign).not.toHaveBeenCalled()
})

it.each(['access loss', 'transaction failure'])(
  'L3 %s leaves the live file and billed bytes intact',
  async (failure) => {
    const original = state.row
    if (failure === 'access loss')
      state.access
        .mockResolvedValueOnce({ canWrite: true })
        .mockResolvedValueOnce({ canWrite: false })
    else state.rejectCommit = true
    await expect(deleteWorkspaceFile('workspace', 'file', 'actor')).rejects.toThrow()
    expect(state.row).toBe(original)
    expect(state.bytes).toBe(10)
    expect(state.deleted).not.toHaveBeenCalled()
    expect(state.events.at(-1)).toBe('rollback')
  }
)
it('L3 authorized deletion commits its record and bytes before physical cleanup outside locks', async () => {
  await deleteWorkspaceFile('workspace', 'file', 'actor')
  expect(state.row).toBeNull()
  expect(state.bytes).toBe(0)
  expect(state.events).toEqual(['delete-row', 'commit', 'delete-object'])
  expect(state.deleted).toHaveBeenCalledExactlyOnceWith({
    key: 'workspace/document.txt',
    context: 'workspace',
  })
})
