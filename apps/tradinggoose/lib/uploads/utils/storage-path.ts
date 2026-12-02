import type { StorageContext } from '@/lib/uploads/core/config-resolver'

export function withStorageContext(filePath: string, context: StorageContext) {
  const [path, ...query] = filePath.split('?')
  const params = new URLSearchParams(query.join('?'))
  if (params.get('context') === context) return filePath
  params.set('context', context)
  return `${path}?${params}`
}
