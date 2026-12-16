'use client'

import { useState } from 'react'
import { dangerBtn, outlineBtn, primaryBtn } from '../../lib/ui'

export const card = 'rounded-2xl border border-line bg-card p-6'

export function Banner({ text, kind = 'ok', onClose }: { text: string; kind?: 'ok' | 'error'; onClose?: () => void }) {
  if (!text) return null
  const tone = kind === 'ok' ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200' : 'border-red-500/40 bg-red-500/10 text-red-300'
  return (
    <p role={kind === 'ok' ? 'status' : 'alert'} className={`mt-4 flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${tone}`}>
      <span>{text}</span>
      {onClose && <button type="button" onClick={onClose} className="shrink-0 underline underline-offset-2" aria-label="Dismiss message">Dismiss</button>}
    </p>
  )
}

export function Progress({ value, max, label }: { value: number; max: number; label: string }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0
  return (
    <div className="h-2.5 w-full overflow-hidden rounded-full bg-surface" role="progressbar" aria-label={label} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className="h-full rounded-full bg-brand-gradient" style={{ width: `${pct}%` }} />
    </div>
  )
}

export function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className={card}>
      <p className="text-xs uppercase tracking-wide text-muted">{label}</p>
      <p className="mt-1 text-2xl font-extrabold">{value}</p>
      {hint && <p className="mt-1 text-xs text-muted">{hint}</p>}
    </div>
  )
}

// Asks "are you sure?" before anything that spends coins.
export function ConfirmButton({ label, message, onConfirm, danger, disabled, small }: { label: string; message: string; onConfirm: () => Promise<void> | void; danger?: boolean; disabled?: boolean; small?: boolean }) {
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const size = small ? '!px-3 !py-1.5 !text-xs' : ''
  if (!asking) {
    return <button type="button" disabled={disabled} onClick={() => setAsking(true)} className={`${danger ? dangerBtn : primaryBtn} ${size}`}>{label}</button>
  }
  return (
    <span role="alertdialog" aria-label="Please confirm" className="inline-flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-xs">
      <span>{message}</span>
      <button type="button" disabled={busy} onClick={async () => { setBusy(true); try { await onConfirm() } finally { setBusy(false); setAsking(false) } }} className={`${primaryBtn} !px-3 !py-1.5 !text-xs`}>{busy ? 'Working...' : 'Yes, confirm'}</button>
      <button type="button" disabled={busy} onClick={() => setAsking(false)} className={`${outlineBtn} !px-3 !py-1.5 !text-xs`}>Cancel</button>
    </span>
  )
}
