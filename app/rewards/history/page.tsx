'use client'

import { useEffect, useState } from 'react'
import RewardsShell from '../../../components/rewards/RewardsShell'
import { Banner, card } from '../../../components/rewards/Bits'
import { getSupabase } from '../../../lib/supabase'
import { fmt, KIND_LABEL, type Tx } from '../../../lib/rewards'
import { outlineBtn } from '../../../lib/ui'

const PAGE = 25

function History() {
  const [page, setPage] = useState(0)
  const [rows, setRows] = useState<Tx[] | null>(null)
  const [more, setMore] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    setRows(null)
    getSupabase()!.from('token_transactions').select('id, kind, currency, amount, balance_after, reason, created_at').order('id', { ascending: false }).range(page * PAGE, page * PAGE + PAGE)
      .then(({ data, error }) => {
        if (error) return setErr('Could not load your history. If this is new, the site owner needs to run the latest supabase/schema.sql.')
        const all = (data ?? []) as Tx[]
        setMore(all.length > PAGE)
        setRows(all.slice(0, PAGE))
      })
  }, [page])

  return (
    <>
      <Banner kind="error" text={err} />
      {rows === null && !err ? <p className="text-sm text-muted" role="status">Loading...</p> : rows && rows.length === 0 ? (
        <div className={card}><p className="text-sm text-muted">Nothing here yet. Claim your first daily check-in to get started.</p></div>
      ) : rows && (
        <div className="overflow-x-auto rounded-2xl border border-line">
          <table className="w-full min-w-[34rem] text-left text-sm">
            <caption className="sr-only">Your coin and XP history, newest first</caption>
            <thead className="bg-card text-xs uppercase tracking-wide text-muted"><tr><th scope="col" className="px-4 py-3">When</th><th scope="col" className="px-4 py-3">What</th><th scope="col" className="px-4 py-3 text-right">Amount</th><th scope="col" className="px-4 py-3 text-right">Balance after</th></tr></thead>
            <tbody>
              {rows.map((t) => (
                <tr key={t.id} className="border-t border-line">
                  <td className="whitespace-nowrap px-4 py-3 text-muted">{new Date(t.created_at).toLocaleString()}</td>
                  <td className="px-4 py-3">{t.reason || KIND_LABEL[t.kind] || t.kind}</td>
                  <td className={`whitespace-nowrap px-4 py-3 text-right font-semibold ${t.amount > 0 ? 'text-emerald-300' : 'text-red-300'}`}>{t.amount > 0 ? '+' : ''}{fmt(t.amount)} {t.currency}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-right text-muted">{fmt(t.balance_after)} {t.currency}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-4 flex gap-2">
        <button className={outlineBtn} disabled={page === 0} onClick={() => setPage(page - 1)}>Newer</button>
        <button className={outlineBtn} disabled={!more} onClick={() => setPage(page + 1)}>Older</button>
      </div>
    </>
  )
}

export default function HistoryPage() {
  return <RewardsShell title="Transaction history" intro="Every coin and XP change, newest first. This list is the official record."><History /></RewardsShell>
}
