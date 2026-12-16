'use client'

import { useCallback, useEffect, useState } from 'react'
import AppShell from '../../components/AppShell'
import { getSupabase } from '../../lib/supabase'
import { formatBytes } from '../../lib/drive-client'
import { dangerBtn, outlineBtn } from '../../lib/ui'

type Report = { id: string; link_id: string | null; link_title: string; owner_username: string | null; link_status: string | null; reason: string; description: string; status: string; created_at: string; reports_for_link: number }
type LinkRow = { id: string; owner_username: string; title: string; size_bytes: number; source: string; status: string; created_at: string; open_reports: number }

const REASON: Record<string, string> = { copyright: 'Copyright', illegal: 'Illegal content', broken: 'Not working', other: 'Other' }

function AdminView() {
  const [admin, setAdmin] = useState<boolean | null>(null)
  const [tab, setTab] = useState<'reports' | 'links'>('reports')
  const [reports, setReports] = useState<Report[] | null>(null)
  const [links, setLinks] = useState<LinkRow[] | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    const supabase = getSupabase()!
    setError('')
    const { data: isAdmin, error: e1 } = await supabase.rpc('is_admin')
    if (e1) {
      setAdmin(false)
      return setError('The admin tools are not set up yet. Run the latest supabase/schema.sql in Supabase.')
    }
    setAdmin(isAdmin === true)
    if (isAdmin !== true) return
    const [r, l] = await Promise.all([
      supabase.rpc('admin_list_reports', { p_status: 'open', p_limit: 50, p_offset: 0 }),
      supabase.rpc('admin_list_links', { p_limit: 50, p_offset: 0 }),
    ])
    if (r.error || l.error) return setError('Could not load the lists. Please refresh.')
    setReports((r.data ?? []) as Report[])
    setLinks((l.data ?? []) as LinkRow[])
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function act(fn: () => PromiseLike<{ error: { message: string } | null }>, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return
    const { error: err } = await fn()
    if (err) return setError('That action did not work. Please try again.')
    load()
  }

  const supabase = () => getSupabase()!

  if (admin === null) return <p className="text-sm text-muted" role="status">Loading...</p>
  if (!admin) {
    return (
      <div className="max-w-md">
        <h1 className="text-2xl font-extrabold">Admins only</h1>
        <p className="mt-2 text-sm text-muted">{error || 'This page is only for site admins.'}</p>
      </div>
    )
  }

  return (
    <>
      <h1 className="text-3xl font-extrabold tracking-tight">Admin</h1>
      <p className="mt-2 max-w-2xl text-muted">Review reports and remove video links. Removing a link stops it working at once; the original file in Google Drive is never touched.</p>
      {error && <p role="alert" className="mt-4 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-300">{error}</p>}

      <p className="mt-3 text-sm"><a href="/admin/rewards" className="underline underline-offset-2">Rewards admin (coins, shop, missions)</a></p>

      <div className="mt-6 flex gap-2" role="tablist" aria-label="Admin sections">
        {(['reports', 'links'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={`rounded-full border px-4 py-1.5 text-sm font-semibold ${tab === t ? 'border-primary bg-primary text-white' : 'border-line bg-card text-muted'}`}>
            {t === 'reports' ? `Open reports${reports ? ` (${reports.length})` : ''}` : 'All video links'}
          </button>
        ))}
      </div>

      {tab === 'reports' ? (
        reports === null ? <p className="mt-6 text-sm text-muted">Loading...</p> : reports.length === 0 ? (
          <p className="mt-6 text-sm text-muted">No open reports.</p>
        ) : (
          <ul className="mt-6 space-y-3">
            {reports.map((r) => (
              <li key={r.id} className="rounded-2xl border border-line bg-card p-4">
                <p className="font-semibold">{r.link_title || 'Untitled video'}</p>
                <p className="mt-1 text-xs text-muted">
                  {REASON[r.reason] ?? r.reason}, reported {new Date(r.created_at).toLocaleString()}, owner {r.owner_username ?? 'unknown'}, link is {r.link_status ?? 'deleted'}, {r.reports_for_link} open {r.reports_for_link === 1 ? 'report' : 'reports'} for this link
                </p>
                {r.description && <p className="mt-2 whitespace-pre-wrap break-words text-sm">{r.description}</p>}
                <div className="mt-3 flex flex-wrap gap-2">
                  <button className={`${dangerBtn} !px-3 !py-1.5 !text-xs`} onClick={() => act(() => supabase().rpc('admin_resolve_report', { p_report: r.id, p_action: 'remove' }), 'Remove this video link? It stops working immediately.')}>Remove link</button>
                  <button className={`${outlineBtn} !px-3 !py-1.5 !text-xs`} onClick={() => act(() => supabase().rpc('admin_resolve_report', { p_report: r.id, p_action: 'dismiss' }))}>Dismiss report</button>
                </div>
              </li>
            ))}
          </ul>
        )
      ) : links === null ? (
        <p className="mt-6 text-sm text-muted">Loading...</p>
      ) : links.length === 0 ? (
        <p className="mt-6 text-sm text-muted">No video links yet.</p>
      ) : (
        <ul className="mt-6 space-y-3">
          {links.map((l) => (
            <li key={l.id} className="rounded-2xl border border-line bg-card p-4">
              <p className="font-semibold">{l.title || 'Untitled video'}</p>
              <p className="mt-1 text-xs text-muted">{l.owner_username}, {formatBytes(l.size_bytes)}, {l.source === 'oauth' ? 'connected Drive' : 'pasted link'}, {new Date(l.created_at).toLocaleDateString()}, {l.status}{l.open_reports > 0 ? `, ${l.open_reports} open reports` : ''}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {l.status === 'active' ? (
                  <button className={`${outlineBtn} !px-3 !py-1.5 !text-xs`} onClick={() => act(() => supabase().rpc('admin_set_link_status', { p_link: l.id, p_status: 'revoked' }))}>Switch off</button>
                ) : (
                  <button className={`${outlineBtn} !px-3 !py-1.5 !text-xs`} onClick={() => act(() => supabase().rpc('admin_set_link_status', { p_link: l.id, p_status: 'active' }))}>Switch on</button>
                )}
                <button className={`${dangerBtn} !px-3 !py-1.5 !text-xs`} onClick={() => act(() => supabase().rpc('admin_delete_link', { p_link: l.id }), 'Delete this link completely?')}>Delete</button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

export default function AdminPage() {
  return (
    <AppShell>
      <AdminView />
    </AppShell>
  )
}
