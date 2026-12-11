'use client'

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

export function isHlsUrl(u: string | null | undefined): boolean {
  if (!u) return false
  try {
    return new URL(u, 'https://x.invalid').pathname.toLowerCase().endsWith('.m3u8')
  } catch {
    return false
  }
}

type Level = { index: number; height: number; bitrate: number }
type Audio = { index: number; name: string }

// Plays .m3u8 (HLS) streams with hls.js where the browser cannot do it itself, and offers quality and audio choices.
export function useHls(videoRef: RefObject<HTMLVideoElement | null>, src: string | null | undefined, force = false) {
  const hlsRef = useRef<import('hls.js').default | null>(null)
  const [levels, setLevels] = useState<Level[]>([])
  const [audio, setAudio] = useState<Audio[]>([])
  const [error, setError] = useState('')

  useEffect(() => {
    setLevels([])
    setAudio([])
    setError('')
    const video = videoRef.current
    if (!video || !src || !(force || isHlsUrl(src))) return
    let gone = false
    let retries = 0
    ;(async () => {
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = src // Safari and iPhones play HLS by themselves
        return
      }
      const Hls = (await import('hls.js')).default
      if (gone) return
      if (!Hls.isSupported()) return setError('This browser cannot play HLS streams.')
      const hls = new Hls({ capLevelToPlayerSize: true })
      hlsRef.current = hls
      hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) =>
        setLevels(data.levels.map((l, i) => ({ index: i, height: l.height, bitrate: l.bitrate })).filter((l) => l.height > 0))
      )
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_e, data) =>
        setAudio(data.audioTracks.map((t, i) => ({ index: i, name: t.name || t.lang || `Track ${i + 1}` })))
      )
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && retries < 3) {
          retries++
          hls.startLoad()
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && retries < 3) {
          retries++
          hls.recoverMediaError()
        } else {
          hls.destroy()
          setError('This stream could not be played. The host may block other websites, or the stream is down.')
        }
      })
      hls.loadSource(src)
      hls.attachMedia(video)
    })()
    return () => {
      gone = true
      hlsRef.current?.destroy()
      hlsRef.current = null
    }
  }, [videoRef, src, force])

  const setQuality = useCallback((index: number) => {
    if (hlsRef.current) hlsRef.current.currentLevel = index // -1 means automatic
  }, [])
  const setAudioTrack = useCallback((index: number) => {
    if (hlsRef.current) hlsRef.current.audioTrack = index
  }, [])

  return { levels, audio, error, setQuality, setAudioTrack }
}
