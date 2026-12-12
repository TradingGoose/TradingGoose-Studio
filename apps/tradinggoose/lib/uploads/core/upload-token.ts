import { errors, jwtVerify, SignJWT } from 'jose'
import { env } from '@/lib/env'
import type { StorageContext } from '@/lib/uploads/core/config-resolver'
import type { StorageProvider } from '@/lib/uploads/core/setup'

const UPLOAD_AUDIENCE = 'tradinggoose-file-upload'
const UPLOAD_ISSUER = 'tradinggoose-internal'
interface UploadClaims {
  contentType: string
  context: StorageContext
  pathname: string
  size: number
  userId: string
  provider: StorageProvider
}

export async function createUploadToken(claims: UploadClaims, expiresIn: number): Promise<string> {
  return new SignJWT({ ...claims, type: 'file-upload' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + Math.max(1, expiresIn))
    .setIssuer(UPLOAD_ISSUER)
    .setAudience(UPLOAD_AUDIENCE)
    .sign(new TextEncoder().encode(env.INTERNAL_API_SECRET))
}

export async function verifyUploadToken(
  token: string,
  { allowExpired = false }: { allowExpired?: boolean } = {}
): Promise<(UploadClaims & { exp: number }) | null> {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(env.INTERNAL_API_SECRET), {
      algorithms: ['HS256'],
      issuer: UPLOAD_ISSUER,
      audience: UPLOAD_AUDIENCE,
    }).catch((error) => {
      if (!allowExpired || !(error instanceof errors.JWTExpired) || error.claim !== 'exp')
        throw error
      // jwtVerify authenticates the signature before reporting expiration.
      return { payload: error.payload }
    })
    if (
      payload.type !== 'file-upload' ||
      typeof payload.provider !== 'string' ||
      !['local', 's3', 'azure', 'vercel'].includes(payload.provider) ||
      typeof payload.pathname !== 'string' ||
      typeof payload.contentType !== 'string' ||
      typeof payload.size !== 'number' ||
      typeof payload.userId !== 'string' ||
      typeof payload.context !== 'string' ||
      typeof payload.exp !== 'number'
    ) {
      return null
    }

    return {
      contentType: payload.contentType,
      context: payload.context as StorageContext,
      exp: payload.exp,
      pathname: payload.pathname,
      size: payload.size,
      userId: payload.userId,
      provider: payload.provider as StorageProvider,
    }
  } catch {
    return null
  }
}
