'use client'

import { useEffect, useRef, useState } from 'react'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { getInitials } from '@/global-navbar/utils'

function ReplacementImage({ src, name }: { src: string; name: string }) {
  const [preview, setPreview] = useState<string>()
  useEffect(() => {
    const controller = new AbortController()
    let objectUrl: string | undefined
    // Browsers can reuse a decoded image in the same document even for a no-store URL.
    async function load() {
      try {
        const response = await fetch(src, { cache: 'no-store', signal: controller.signal })
        if (!response.ok) return
        const image = await response.blob()
        if (!controller.signal.aborted) {
          objectUrl = URL.createObjectURL(image)
          setPreview(objectUrl)
        }
      } catch {
        // The house Avatar displays its fallback when the image cannot be loaded.
      }
    }
    void load()
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [src])
  return preview && <AvatarImage src={src} srcSet={preview} alt={name} className='object-cover' />
}

export function ProfileAvatar({
  src,
  uploadId,
  name,
}: {
  src?: string
  uploadId?: string
  name: string
}) {
  const firstUpload = useRef(uploadId)
  return (
    <Avatar
      key={uploadId ?? src}
      className='aspect-square h-auto w-full rounded-md border bg-muted'
    >
      {src &&
        (uploadId && uploadId !== firstUpload.current ? (
          <ReplacementImage src={src} name={name} />
        ) : (
          <AvatarImage src={src} alt={name} className='object-cover' />
        ))}
      <AvatarFallback className='rounded-md text-5xl'>{getInitials(name)}</AvatarFallback>
    </Avatar>
  )
}
