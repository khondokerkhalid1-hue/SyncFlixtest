'use client'

import { useEffect, useState } from 'react'
import RewardsShell from '../../../components/rewards/RewardsShell'
import { Banner, card } from '../../../components/rewards/Bits'
import { NameTag } from '../../../components/rewards/Cosmetics'
import Avatar from '../../../components/Avatar'
import { fmt, rpc, type LeaderRow } from '../../../lib/rewards'

const BOARDS = [
  { id: 'xp', label: 'Top XP', unit: 'XP' },
  { id: 'reviewers', label: 'Top reviewers', unit: 'titles rated' },
  { id: 'level', label: 'Highest level', unit: 'level' },
]
const PERIODS = [
  { id: 'week', label: 'This week' },
  { id: 'month', label: 'This month' },
  { id: 'all', label: 'All time' },
]

function Board() {
  const [board, setBoard] = useState('xp')
  const [period, setPeriod] = useState('week')
  const [rows, setRows] = useState<LeaderRow[] | null>(null)
  const [err, setErr] = useState('')
  const unit = BOARDS.find((b) => b.id === board)!.unit

  useEffect(() => {
    setRows(null)
    setErr('')
    rpc<LeaderRow[]>('rewards_leaderboard', { p_board: board, p_period: board === 'level' ? 'all' : period, p_limit: 25 })
      .then(setRows)
      .catch((e) => setErr(e instanceof Error ? e.message : 'Could not load the leaderboard.'))
  }, [board, period])

  return (
    <>
      <div className="flex flex-wrap gap-4">
        <div role="group" aria-label="Leaderboard type" className="flex gap-2">
          {BOARDS.map((b) => <button key={b.id} aria-pressed={board === b.id} onClick={() => setBoard(b.id)} className={`rounded-full border px-4 py-1.5 text-sm font-semibold ${board === b.id ? 'border-primary bg-primary text-white' : 'border-line bg-card text-muted'}`}>{b.label}</button>)}
        </div>
        {board !== 'level' && (
          <div role="group" aria-label="Time period" className="flex gap-2">
            {PERIODS.map((p) => <button key={p.id} aria-pressed={period === p.id} onClick={() => setPeriod(p.id)} className={`rounded-full border px-4 py-1.5 text-sm font-semibold ${period === p.id ? 'border-secondary bg-secondary text-white' : 'border-line bg-card text-muted'}`}>{p.label}</button>)}
          </div>
        )}
      </div>
      <Banner kind="error" text={err} />
      {rows === null && !err ? <p className="mt-4 text-sm text-muted" role="status">Loading...</p> : rows && rows.length === 0 ? (
        <div className={`${card} mt-4`}><p className="text-sm text-muted">Nobody is on this board yet. Be the first.</p></div>
      ) : rows && (
        <ol className="mt-4 space-y-2">
          {rows.map((r) => (
            <li key={`${r.pos}-${r.username}`} className={`flex items-center gap-3 rounded-xl border px-4 py-3 ${r.is_me ? 'border-primary bg-primary/10' : 'border-line bg-card'}`} aria-current={r.is_me ? 'true' : undefined}>
              <span className="w-8 text-center text-lg font-extrabold">{r.pos}</span>
              <Avatar name={r.username} color={r.avatar_color} />
              <div className="min-w-0 flex-1"><NameTag name={r.username} color={r.name_color} badge={r.badge} />{r.is_me && <span className="ml-2 text-xs text-muted">(you)</span>}<p className="text-xs text-muted">Level {r.level}</p></div>
              <span className="text-right text-sm font-bold">{fmt(r.score)} <span className="font-normal text-muted">{unit}</span></span>
            </li>
          ))}
        </ol>
      )}
      <p className="mt-4 text-xs text-muted">Weekly and monthly boards follow UTC time. You can hide yourself from the boards in Wallet settings.</p>
    </>
  )
}

export default function LeaderboardPage() {
  return <RewardsShell title="Leaderboard" intro="See who is most active in the SyncFlix community."><Board /></RewardsShell>
}
