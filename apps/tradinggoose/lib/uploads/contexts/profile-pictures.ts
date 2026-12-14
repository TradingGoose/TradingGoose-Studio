import type { StorageContext } from '@/lib/uploads/core/config-resolver'
import { assertStorageReferenceAccess, extractStorageKey } from '@/lib/uploads/utils/file-utils'

export function getUploadStorageContext(purpose: StorageContext) {
  return purpose === 'profile-pictures' ? 'general' : purpose
}

export function buildProfilePictureKey(userId: string, contentType: string) {
  const extension = contentType.toLowerCase().split('/')[1].split('+')[0]
  return `profile-pictures/${userId}/${crypto.randomUUID()}.${extension.replace(/[^a-z0-9]/g, '')}`
}

export function profilePictureOwner(key: string) {
  const [purpose, owner, filename, ...rest] = key.split('/')
  return purpose === 'profile-pictures' && owner && filename && !rest.length ? owner : null
}

export function getOwnedProfilePictureKey(userId: string, image: string | null) {
  if (!image?.startsWith('/api/files/serve/')) return null
  assertStorageReferenceAccess(image)
  const key = extractStorageKey(image)
  return profilePictureOwner(key) === userId ? key : null
}
