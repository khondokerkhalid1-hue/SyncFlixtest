'use client'

import { useState } from 'react'
import { api, ApiFailure, formatBytes } from '../../lib/drive-client'
import { outlineBtn } from '../../lib/ui'

type Result = { kind: 'file' | 'hls' | 'mkv'; content_type: string; size_bytes: number | null; range_supported: boolean; note: string | null }

// "Is this a real, playable video link?" Checked by the server: public address only, real video bytes.
export default function LinkCheck({ url }: { url: string }) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const [error, setError] = useState('')

  async function run() {
    setBusy(true)
    setResult(null)
    setError('')
    try {
      setResult(await api<Result>('/api/media/check', { method: 'POST', body: { url: url.trim() } }))
    } catch (e) {
      setError(e instanceof ApiFailure ? e.message : 'The check did not work. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <button type="button" onClick={run} disabled={busy || !url.trim()} className={`${outlineBtn} !px-4 !py-2 !text-xs`}>{busy ? 'Checking...' : 'Check link'}</button>
      {result && (
        <p role="status" className="mt-2 text-xs text-emerald-300">
          Good: {result.kind === 'hls' ? 'a streaming (HLS) playlist' : result.kind === 'mkv' ? 'an MKV video' : `a ${result.content_type} video`}
          {result.size_bytes ? `, ${formatBytes(result.size_bytes)}` : ''}
          {result.kind !== 'hls' ? (result.range_supported ? ', seeking works' : ', seeking may not work') : ''}.
          {result.note && <span className="text-yellow-300"> {result.note}</span>}
        </p>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
    </div>
  )
}
