'use client'

import { useEffect, useState } from 'react'
import { containerFromName, detectUrl, pickEngine, type Container, type LinkProblem } from '../../lib/player/detect'

// Decides which playback engine a web address needs. Looks at the real file contents (first 4 KB).
// Addresses that look like MP4 or WebM start playing at once and are checked in the background.
export function useContainer(url: string | null | undefined) {
  const guess = containerFromName(url)
  const [state, setState] = useState<{ url: string | null; container: Container; settled: boolean; problem?: LinkProblem }>({ url: null, container: 'unknown', settled: false })

  useEffect(() => {
    if (!url) return
    const controller = new AbortController()
    detectUrl(url, controller.signal)
      .then((d) => setState({ url, container: d.container, settled: true, problem: d.problem }))
      .catch(() => {})
    return () => controller.abort()
  }, [url])

  const settled = state.url === url && state.settled
  const container: Container = settled ? state.container : (guess ?? 'unknown')
  const engine = pickEngine(container)
  // Native playback may start before the check finishes only when the name already says MP4 or WebM.
  const problem = settled ? state.problem : undefined
  // When the type cannot be told (and the link is not known to be broken), try the browser's own player, as before.
  const tryNative = settled && engine === 'none' && container === 'unknown' && !problem
  const nativeSrc = url && !problem && ((engine === 'native' && (settled || guess === 'mp4' || guess === 'webm')) || tryNative) ? url : undefined
  return { container, settled, engine, nativeSrc, problem, tryNative }
}
