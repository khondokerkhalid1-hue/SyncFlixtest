'use client'

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { MkvPlaybackEngine, type AudioOption, type EngineError, type EngineSource } from '../../lib/player/mkv-playback-engine'
import type { Cue } from '../../lib/player/mkv/remux'

export type EmbeddedSubtitle = { id: string; label: string; cues: Cue[] }

// Connects the MKV engine to a <video> element. Does nothing unless `enabled` (the file really is MKV).
export function useMkv(videoRef: RefObject<HTMLVideoElement | null>, source: EngineSource | null, enabled: boolean) {
  const engineRef = useRef<MkvPlaybackEngine | null>(null)
  const [error, setError] = useState<EngineError | null>(null)
  const [audio, setAudio] = useState<AudioOption[]>([])
  const [selectedAudio, setSelectedAudio] = useState<number | null>(null)
  const [subtitles, setSubtitles] = useState<EmbeddedSubtitle[]>([])
  const [notice, setNotice] = useState('')
  const [ready, setReady] = useState(false)
  const labels = useRef(new Map<number, string>())
  const key = source ? (source.url ?? (source.file as File | undefined)?.name ?? 'file') : ''

  useEffect(() => {
    setError(null)
    setAudio([])
    setSelectedAudio(null)
    setSubtitles([])
    setNotice('')
    setReady(false)
    labels.current.clear()
    const video = videoRef.current
    if (!enabled || !source || !video) return
    const engine = new MkvPlaybackEngine(video, source, {
      onTracks: (t) => {
        setAudio(t.audio)
        setSelectedAudio(t.selectedAudio)
        setNotice(t.notice)
        for (const s of t.subtitles) labels.current.set(s.track, s.label)
      },
      onSubtitles: (track, cues) =>
        setSubtitles((prev) => {
          const id = `mkv:${track}`
          const existing = prev.find((p) => p.id === id)
          const seen = new Set((existing?.cues ?? []).map((c) => `${c.start}|${c.text}`))
          const merged = [...(existing?.cues ?? []), ...cues.filter((c) => !seen.has(`${c.start}|${c.text}`))].sort((a, b) => a.start - b.start)
          const next = { id, label: labels.current.get(track) ?? `Embedded ${track}`, cues: merged }
          return existing ? prev.map((p) => (p.id === id ? next : p)) : [...prev, next]
        }),
      onError: setError,
      onReady: () => setReady(true),
    })
    engineRef.current = engine
    void engine.start()
    return () => {
      engine.destroy()
      engineRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoRef, enabled, key])

  const chooseAudio = useCallback((track: number) => {
    setSelectedAudio(track)
    void engineRef.current?.setAudioTrack(track)
  }, [])

  return { error, audio, selectedAudio, setAudio: chooseAudio, subtitles, notice, ready }
}
