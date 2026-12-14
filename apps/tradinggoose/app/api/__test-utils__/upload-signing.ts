import { afterAll, vi } from 'vitest'

vi.stubEnv('INTERNAL_API_SECRET', 'test-only-upload-signing-secret-123456')
afterAll(() => vi.unstubAllEnvs())
