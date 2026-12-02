import path from 'path'
import type { StorageContext } from '@/lib/uploads/core/config-resolver'

export const MAX_FILE_SIZE = 100 * 1024 * 1024 // 100MB
export const MAX_PROFILE_PICTURE_SIZE = 5 * 1024 * 1024
export const INLINE_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
])

export const SUPPORTED_DOCUMENT_EXTENSIONS = [
  'pdf',
  'csv',
  'doc',
  'docx',
  'txt',
  'md',
  'xlsx',
  'xls',
  'ppt',
  'pptx',
  'html',
  'htm',
  'json',
  'yaml',
  'yml',
] as const

export type SupportedDocumentExtension = (typeof SUPPORTED_DOCUMENT_EXTENSIONS)[number]

export const SUPPORTED_MIME_TYPES: Record<SupportedDocumentExtension, string[]> = {
  pdf: ['application/pdf', 'application/x-pdf'],
  csv: ['text/csv', 'application/csv', 'text/comma-separated-values'],
  doc: ['application/msword', 'application/doc', 'application/vnd.ms-word'],
  docx: [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/octet-stream',
  ],
  txt: ['text/plain', 'text/x-plain', 'application/txt'],
  md: ['text/markdown', 'text/x-markdown', 'text/plain', 'application/markdown'],
  xlsx: [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/octet-stream',
  ],
  xls: [
    'application/vnd.ms-excel',
    'application/excel',
    'application/x-excel',
    'application/x-msexcel',
  ],
  ppt: ['application/vnd.ms-powerpoint', 'application/powerpoint', 'application/x-mspowerpoint'],
  pptx: [
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/octet-stream',
  ],
  html: ['text/html', 'application/xhtml+xml'],
  htm: ['text/html', 'application/xhtml+xml'],
  json: ['application/json', 'text/json', 'application/x-json'],
  yaml: ['text/yaml', 'text/x-yaml', 'application/yaml', 'application/x-yaml'],
  yml: ['text/yaml', 'text/x-yaml', 'application/yaml', 'application/x-yaml'],
}

export const ACCEPTED_FILE_TYPES = Object.values(SUPPORTED_MIME_TYPES).flat()

export const ACCEPTED_FILE_EXTENSIONS = SUPPORTED_DOCUMENT_EXTENSIONS.map((ext) => `.${ext}`)

export const ACCEPT_ATTRIBUTE = [...ACCEPTED_FILE_TYPES, ...ACCEPTED_FILE_EXTENSIONS].join(',')

export interface FileValidationError {
  code: 'UNSUPPORTED_FILE_TYPE' | 'MIME_TYPE_MISMATCH'
  message: string
  supportedTypes: string[]
}

export interface UploadValidationError {
  code: FileValidationError['code'] | 'VALIDATION_ERROR'
  message: string
  supportedTypes?: string[]
}

export function resolveUploadContext(typeParam: string | null | undefined): StorageContext {
  switch (typeParam) {
    case 'knowledge-base':
      return 'knowledge-base'
    case 'chat':
      return 'chat'
    case 'profile-pictures':
      return 'profile-pictures'
    default:
      return 'general'
  }
}

export function validateUploadRequest(options: {
  fileName: string
  contentType: string
  fileSize: number
  context: StorageContext
}): UploadValidationError | null {
  const { fileName, contentType, fileSize, context } = options

  if (!fileName?.trim()) {
    return {
      code: 'VALIDATION_ERROR',
      message: 'fileName is required and cannot be empty',
    }
  }

  if (!contentType?.trim()) {
    return {
      code: 'VALIDATION_ERROR',
      message: 'contentType is required and cannot be empty',
    }
  }

  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    return {
      code: 'VALIDATION_ERROR',
      message: 'fileSize must be a positive number',
    }
  }

  const maxSize = context === 'profile-pictures' ? MAX_PROFILE_PICTURE_SIZE : MAX_FILE_SIZE
  if (fileSize > maxSize) {
    return {
      code: 'VALIDATION_ERROR',
      message: `File size (${fileSize} bytes) exceeds maximum allowed size (${maxSize} bytes)`,
    }
  }

  if (context === 'knowledge-base') {
    const fileValidationError = validateFileType(fileName, contentType)
    if (fileValidationError) {
      return fileValidationError
    }
  }

  if (context === 'profile-pictures' && !INLINE_IMAGE_TYPES.has(contentType.toLowerCase())) {
    return {
      code: 'VALIDATION_ERROR',
      message: 'Only JPEG, PNG, GIF and WebP images are allowed for profile picture uploads',
    }
  }

  return null
}

/**
 * Validate if a file type is supported for document processing
 */
export function validateFileType(fileName: string, mimeType: string): FileValidationError | null {
  const extension = path.extname(fileName).toLowerCase().substring(1) as SupportedDocumentExtension

  if (!SUPPORTED_DOCUMENT_EXTENSIONS.includes(extension)) {
    return {
      code: 'UNSUPPORTED_FILE_TYPE',
      message: `Unsupported file type: ${extension}. Supported types are: ${SUPPORTED_DOCUMENT_EXTENSIONS.join(', ')}`,
      supportedTypes: [...SUPPORTED_DOCUMENT_EXTENSIONS],
    }
  }

  const allowedMimeTypes = SUPPORTED_MIME_TYPES[extension]
  if (!allowedMimeTypes.includes(mimeType)) {
    return {
      code: 'MIME_TYPE_MISMATCH',
      message: `MIME type ${mimeType} does not match file extension ${extension}. Expected: ${allowedMimeTypes.join(', ')}`,
      supportedTypes: allowedMimeTypes,
    }
  }

  return null
}
