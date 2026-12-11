'use client'

import { useEffect, useRef, useState, type RefObject } from 'react'
import { getSupabase } from '../../lib/supabase'
import { resumePoint } from '../../lib/subtitles'

async function keyFor(id: string): Promise<string> {
  const bytes = new TextEncoder().encode(id)
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return 'v:' + Array.from(new Uint8Array(hash)).slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('')
}

// Remembers where this person stopped. Signed-in people: saved to their account (works on every device).
// Visitors: saved only on this device. The key is a one-way hash, so the secret link is never stored.
export function useResume(videoRef: RefObject<HTMLVideoElement | null>, id: string, opts: { signedIn: boolean; ready: boolean; enabled: boolean }) {
  const { signedIn, ready, enabled } = opts
  const [resumedAt, setResumedAt] = useState<number | null>(null)
  const keyRef = useRef('')
  const lastSaved = useRef(0)

  useEffect(() => {
    const video = videoRef.current
    if (!video || !ready || !enabled) return
    let cancelled = false
    let applied = false

    async function load(): Promise<number | null> {
      keyRef.current = await keyFor(id)
      const supabase = getSupabase()
      if (signedIn && supabase) {
        const { data } = await supabase.from('watch_progress').select('position_seconds').eq('source_key', keyRef.current).maybeSingle()
        return (data as { position_seconds: number } | null)?.position_seconds ?? null
      }
      try {
        const v = Number(localStorage.getItem('syncflix_progress:' + keyRef.current))
        return Number.isFinite(v) && v > 0 ? v : null
      } catch {
        return null
      }
    }

    async function save(position: number, duration: number | null) {
      if (!keyRef.current) return
      const supabase = getSupabase()
      if (signedIn && supabase) {
        await supabase.rpc('save_watch_progress', { p_key: keyRef.current, p_position: position, p_duration: duration })
      } else {
        try {
          localStorage.setItem('syncflix_progress:' + keyRef.current, String(position))
        } catch {}
      }
    }

    const onMeta = async () => {
      if (applied) return
      applied = true
      const saved = await load()
      if (cancelled || !video) return
      const point = resumePoint(saved, video.duration)
      if (point !== null) {
        video.currentTime = point
        setResumedAt(point)
      }
    }
    const tick = () => {
      const now = Date.now()
      if (now - lastSaved.current < 10000 || video.paused || video.currentTime < 1) return
      lastSaved.current = now
      void save(video.currentTime, Number.isFinite(video.duration) ? video.duration : null)
    }
    const flush = () => {
      if (video.currentTime >= 1) void save(video.ended ? 0 : video.currentTime, Number.isFinite(video.duration) ? video.duration : null)
    }
    if (video.readyState >= 1) void onMeta()
    video.addEventListener('loadedmetadata', onMeta)
    video.addEventListener('timeupdate', tick)
    video.addEventListener('pause', flush)
    video.addEventListener('ended', flush)
    return () => {
      cancelled = true
      video.removeEventListener('loadedmetadata', onMeta)
      video.removeEventListener('timeupdate', tick)
      video.removeEventListener('pause', flush)
      video.removeEventListener('ended', flush)
    }
  }, [videoRef, id, signedIn, ready, enabled])

  return { resumedAt, clearResume: () => setResumedAt(null) }
}
