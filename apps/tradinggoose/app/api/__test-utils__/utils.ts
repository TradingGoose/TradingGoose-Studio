import { NextRequest } from 'next/server'
import { expect, vi } from 'vitest'

export interface MockUser {
  id: string
  email: string
  name?: string
}

export interface CapturedFolderValues {
  name?: string
  color?: string
  parentId?: string | null
  isExpanded?: boolean
  sortOrder?: number
  updatedAt?: Date
}

export const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}

export function createMockRequest(
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {}
): NextRequest {
  const url = 'http://localhost:3000/api/test'

  return new NextRequest(new URL(url), {
    method,
    headers: new Headers(headers),
    body: body ? JSON.stringify(body) : undefined,
  })
}

export function jsonRoute<M extends string, P>(
  handlers: Record<M, (req: NextRequest, ctx: { params: Promise<P> }) => Promise<Response>>,
  params: P
) {
  return async (method: M, status: number, body?: unknown) => {
    const response = await handlers[method](createMockRequest(method, body), {
      params: Promise.resolve(params),
    })
    expect(response.status).toBe(status)
    return response.json()
  }
}

export function mockAuth(user: MockUser = { id: 'user-123', email: 'test@example.com' }) {
  const getSession = vi.fn()
  vi.doMock('@/lib/auth', () => ({ getSession }))
  return {
    mockAuthenticatedUser: (current = user) => getSession.mockResolvedValue({ user: current }),
    mockUnauthenticated: () => getSession.mockResolvedValue(null),
  }
}

export function mockConsoleLogger() {
  vi.doMock('@/lib/logs/console/logger', () => ({
    createLogger: vi.fn().mockReturnValue(mockLogger),
  }))
}

export function setupAuthApiMocks({
  operations = {},
}: {
  operations?: Partial<
    Record<'requestPasswordReset' | 'resetPassword', { success: boolean; error?: string }>
  >
} = {}) {
  mockConsoleLogger()
  const method = (name: keyof typeof operations) =>
    vi.fn(async () => {
      if (operations[name]?.success === false) throw new Error(operations[name].error)
    })
  vi.doMock('@/lib/auth', () => ({
    auth: {
      api: {
        requestPasswordReset: method('requestPasswordReset'),
        resetPassword: method('resetPassword'),
      },
    },
  }))
}

export function setupFileApiMocks({
  storageProvider = 'local',
  cloudEnabled = false,
}: {
  storageProvider?: 's3' | 'azure' | 'vercel' | 'local'
  cloudEnabled?: boolean
} = {}) {
  const auth = mockAuth()
  auth.mockAuthenticatedUser()
  mockConsoleLogger()
  vi.doMock('fs/promises', () => ({
    writeFile: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue('test content'),
    stat: vi.fn().mockResolvedValue({ size: 100, isFile: () => true }),
    access: vi.fn().mockResolvedValue(undefined),
    mkdir: vi.fn().mockResolvedValue(undefined),
  }))
  const url = 'https://example.com/presigned-url'
  const getStorageProvider = () => storageProvider
  const getStorageConfig = () =>
    storageProvider === 'vercel' ? { token: 'vercel-token', access: 'private' } : {}
  const storage = {
    hasCloudStorage: vi.fn(() => cloudEnabled),
    uploadFile: vi.fn().mockResolvedValue({
      path: '/api/files/serve/test-key.txt',
      key: 'test-key.txt',
      name: 'test.txt',
      size: 100,
      type: 'text/plain',
    }),
    downloadFile: vi.fn().mockResolvedValue(Buffer.from('test content')),
    generatePresignedDownloadUrl: vi.fn().mockResolvedValue(url),
    generatePresignedUploadUrl: vi.fn(async ({ fileName, context, userId, contentType }) => ({
      url: storageProvider === 'vercel' ? '' : url,
      key:
        context === 'profile-pictures'
          ? (await import('@/lib/uploads/contexts/profile-pictures')).buildProfilePictureKey(
              userId,
              contentType
            )
          : `${context === 'chat' ? 'chat/' : ''}test-${fileName}`,
      uploadHeaders: {},
    })),
  }
  vi.doMock('@/lib/uploads', () => ({
    getStorageProvider,
    getStorageConfig,
    StorageService: storage,
    isUsingCloudStorage: storage.hasCloudStorage,
  }))
  vi.doMock('@/lib/uploads/core/storage-service', () => storage)
  vi.doMock('@/lib/uploads/core/setup', () => ({
    UPLOAD_DIR: '/test/uploads',
    USE_S3_STORAGE: storageProvider === 's3',
    USE_AZURE_STORAGE: storageProvider === 'azure',
    USE_VERCEL_STORAGE: storageProvider === 'vercel',
    USE_LOCAL_STORAGE: storageProvider === 'local',
    getStorageProvider,
  }))
  vi.doMock('@/lib/uploads/core/config-resolver', () => ({ getStorageConfig }))
  if (storageProvider === 'vercel')
    vi.doMock('@vercel/blob/client', () => ({ handleUpload: vi.fn() }))
  return { auth }
}
