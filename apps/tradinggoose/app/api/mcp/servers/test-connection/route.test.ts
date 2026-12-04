import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { getEffectiveDecryptedEnv } from '@/lib/environment/utils'
import { McpClient } from '@/lib/mcp/client'
import { POST } from './route'

vi.mock('@/lib/auth/hybrid', () => ({
  checkSessionOrInternalAuth: async () => ({ success: true, userId: 'user' }),
}))
vi.mock('@/lib/permissions/utils', () => ({ getUserEntityPermissions: async () => 'write' }))
vi.mock('@/lib/environment/utils', () => ({ getEffectiveDecryptedEnv: vi.fn() }))
vi.mock('@/lib/mcp/client')

beforeEach(() => {
  vi.clearAllMocks()
})

function testConnection(headers?: Record<string, string>) {
  return POST(
    new NextRequest('http://localhost/api/mcp/servers/test-connection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: 'workspace',
        name: 'Test',
        transport: 'http',
        url: '{{ENDPOINT}}',
        headers,
      }),
    })
  )
}

it('tests the effective endpoint and headers without changing variable values', async () => {
  vi.mocked(getEffectiveDecryptedEnv).mockResolvedValue({
    ENDPOINT: 'https://example.com/mcp',
    TOKEN: 'a$&b',
  })
  vi.mocked(McpClient.prototype.listTools).mockResolvedValue([])
  vi.mocked(McpClient.getVersionInfo).mockReturnValue({ preferred: 'test', supported: ['test'] })
  vi.mocked(McpClient.prototype.getNegotiatedVersion).mockReturnValue('test')

  const response = await testConnection({ Authorization: 'Bearer {{TOKEN}}' })
  expect(response.status).toBe(200)
  expect(getEffectiveDecryptedEnv).toHaveBeenCalledWith('user', 'workspace')
  expect(McpClient).toHaveBeenCalledWith(
    expect.objectContaining({
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer a$&b' },
    }),
    expect.anything()
  )
})

it.each([
  [undefined, 'Missing required environment variable'],
  ['ftp://example.com', 'Only HTTP and HTTPS'],
  ['http://localhost', 'not allowed'],
  ['http://[::1]', 'not allowed'],
  ['https://example.com:25', 'not allowed'],
])('rejects the invalid effective endpoint %s before connecting', async (endpoint, error) => {
  vi.mocked(getEffectiveDecryptedEnv).mockResolvedValue(endpoint ? { ENDPOINT: endpoint } : {})
  const response = await testConnection()
  expect(response.status).toBe(400)
  expect((await response.json()).error).toContain(error)
  expect(McpClient).not.toHaveBeenCalled()
})
