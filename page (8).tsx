'use client'

import { useCallback, useEffect, useState } from 'react'
import RewardsShell from '../../components/rewards/RewardsShell'
import { Banner, card, Progress, Stat } from '../../components/rewards/Bits'
import { EquippedTag } from '../../components/rewards/Cosmetics'
import { useSummary } from '../../components/rewards/useSummary'
import { useAuth } from '../../components/AuthProvider'
import { getSupabase } from '../../lib/supabase'
import { fmt, notifyRewardsChanged, rpc, type Mission } from '../../lib/rewards'
import { outlineBtn, primaryBtn } from '../../lib/ui'

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

function Calendar({ done }: { done: Set<string> }) {
  const now = new Date()
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth()
  const first = new Date(Date.UTC(y, m, 1))
  const lead = (first.getUTCDay() + 6) % 7 // Monday first
  const total = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  const today = now.toISOString().slice(0, 10)
  const cells: (number | null)[] = [...Array(lead).fill(null), ...Array.from({ length: total }, (_, i) => i + 1)]
  const title = first.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
  return (
    <div>
      <p className="mb-2 text-sm font-semibold">{title}</p>
      <div className="grid grid-cols-7 gap-1 text-center text-xs" role="grid" aria-label={`Check-in calendar for ${title}`}>
        {DAYS.map((d) => <span key={d} className="py-1 text-muted" role="columnheader">{d}</span>)}
        {cells.map((d, i) => {
          if (d === null) return <span key={i} />
          const key = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
          const ok = done.has(key)
          return (
            <span key={i} role="gridcell" aria-label={`${d}${ok ? ', checked in' : ''}${key === today ? ', today' : ''}`} className={`rounded-lg py-2 ${ok ? 'bg-primary text-white' : 'bg-surface text-muted'} ${key === today ? 'ring-2 ring-secondary' : ''}`}>
              {ok ? '\u2713' : d}
            </span>
          )
        })}
      </div>
      <p className="mt-2 text-xs text-muted">Days follow UTC time, the same clock the server uses.</p>
    </div>
  )
}

function Dashboard() {
  const { profile } = useAuth()
  const { summary: s, error, banner, clearBanner, reload } = useSummary()
  const [missions, setMissions] = useState<Mission[] | null>(null)
  const [done, setDone] = useState<Set<string>>(new Set())
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState('')

  const loadExtras = useCallback(async () => {
    try {
      setMissions(await rpc<Mission[]>('rewards_missions_today'))
      const start = new Date()
      const from = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)).toISOString().slice(0, 10)
      const { data } = await getSupabase()!.from('daily_checkins').select('checkin_date').gte('checkin_date', from)
      setDone(new Set(((data ?? []) as { checkin_date: string }[]).map((r) => r.checkin_date)))
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not load missions.')
    }
  }, [])
  useEffect(() => { void loadExtras() }, [loadExtras])

  async function act(key: string, fn: () => Promise<string>) {
    setBusy(key); setMsg(''); setErr('')
    try {
      setMsg(await fn())
      notifyRewardsChanged()
      await Promise.all([reload(), loadExtras()])
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'That did not work.')
    } finally {
      setBusy('')
    }
  }

  if (error) return <Banner kind="error" text={error} />
  if (!s) return <p className="text-sm text-muted" role="status">Loading...</p>
  const span = s.next_level_xp ? s.next_level_xp - s.level_xp : 0
  const bonuses = Object.entries(s.streak_bonus).sort((a, b) => Number(a[0]) - Number(b[0]))

  return (
    <>
      {!s.enabled && <Banner kind="error" text="Rewards are switched off right now. You can still use everything else on SyncFlix." />}
      <Banner text={banner} onClose={clearBanner} />
      <Banner text={msg} onClose={() => setMsg('')} />
      <Banner kind="error" text={err} onClose={() => setErr('')} />

      <section className="mt-2 grid gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-label="Your wallet">
        <Stat label="SyncFlix Coins" value={`${fmt(s.balance)} SFC`} hint={`Earned ${fmt(s.total_earned)}, spent ${fmt(s.total_spent)}`} />
        <Stat label="Level" value={String(s.level)} hint={profile ? undefined : undefined} />
        <Stat label="Experience" value={`${fmt(s.xp)} XP`} />
        <Stat label="Check-in streak" value={`${s.streak} day${s.streak === 1 ? '' : 's'}`} hint={`Best: ${s.longest_streak}`} />
      </section>

      <section className={`${card} mt-4`} aria-labelledby="lvl">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="lvl" className="text-lg font-bold">{profile ? <EquippedTag name={profile.username} equipped={s.equipped} /> : 'Your level'}, level {s.level}</h2>
          <span className="text-sm text-muted">{s.next_level_xp ? `${fmt(s.next_level_xp - s.xp)} XP to level ${s.level + 1}` : 'Top level reached'}</span>
        </div>
        <div className="mt-3"><Progress value={s.next_level_xp ? s.xp - s.level_xp : 1} max={s.next_level_xp ? span : 1} label="Progress to the next level" /></div>
      </section>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <section className={card} aria-labelledby="chk">
          <h2 id="chk" className="text-lg font-bold">Daily check-in</h2>
          <p className="mt-1 text-sm text-muted">Claim {s.daily_reward} SFC once a day. {bonuses.length > 0 && <>Streak bonuses: {bonuses.map(([d, b]) => `day ${d} +${b}`).join(', ')}.</>}</p>
          <div className="mt-4"><Calendar done={done} /></div>
          <button disabled={s.checked_in_today || !s.enabled || busy === 'checkin'} onClick={() => act('checkin', async () => {
            const r = await rpc<{ claimed: boolean; sfc: number; xp: number; streak: number; bonus: number; message?: string }>('rewards_checkin')
            return r.claimed ? `Checked in! Day ${r.streak}: +${r.sfc} SFC${r.bonus ? ` (includes a ${r.bonus} SFC streak bonus)` : ''}, +${r.xp} XP.` : (r.message ?? 'Already claimed today.')
          })} className={`${primaryBtn} mt-4`}>{s.checked_in_today ? 'Claimed today' : busy === 'checkin' ? 'Claiming...' : `Claim today's reward (+${s.daily_reward} SFC)`}</button>
          <div className="mt-6 border-t border-line pt-4">
            <h3 className="text-sm font-semibold">Weekly activity bonus</h3>
            <p className="mt-1 text-sm text-muted">Check in on {s.weekly_min_days} days this week for +{s.weekly_reward} SFC. You have {s.week_checkins}.</p>
            <div className="mt-2"><Progress value={Math.min(s.week_checkins, s.weekly_min_days)} max={s.weekly_min_days} label="Check-ins this week" /></div>
            <button disabled={s.weekly_claimed || s.week_checkins < s.weekly_min_days || busy === 'weekly'} onClick={() => act('weekly', async () => {
              const r = await rpc<{ sfc: number; xp: number }>('rewards_claim_weekly'); return `Weekly bonus claimed: +${r.sfc} SFC, +${r.xp} XP.`
            })} className={`${outlineBtn} mt-3`}>{s.weekly_claimed ? 'Claimed this week' : 'Claim weekly bonus'}</button>
          </div>
        </section>

        <section className={card} aria-labelledby="mis">
          <h2 id="mis" className="text-lg font-bold">Daily missions</h2>
          <p className="mt-1 text-sm text-muted">Real activity only. Missions reset every day at midnight UTC. Today you earned {fmt(s.cap_used_today)} of {fmt(s.cap)} SFC possible from activities.</p>
          {missions === null ? <p className="mt-4 text-sm text-muted">Loading...</p> : missions.length === 0 ? <p className="mt-4 text-sm text-muted">No missions are active right now.</p> : (
            <ul className="mt-4 space-y-3">
              {missions.map((m) => (
                <li key={m.id} className="rounded-xl border border-line bg-surface p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-semibold">{m.title}</p>
                    <span className="text-xs text-muted">+{m.reward_sfc} SFC{m.reward_xp ? `, +${m.reward_xp} XP` : ''}</span>
                  </div>
                  <p className="mt-1 text-xs text-muted">{m.description}</p>
                  <div className="mt-2"><Progress value={m.progress} max={m.target} label={`${m.title} progress`} /></div>
                  <div className="mt-2 flex items-center justify-between text-xs text-muted">
                    <span>{m.progress} of {m.target}</span>
                    <button disabled={!m.completed || m.claimed || busy === m.id} onClick={() => act(m.id, async () => {
                      const r = await rpc<{ sfc: number; xp: number }>('rewards_claim_mission', { p_mission: m.id }); return `Mission done: +${r.sfc} SFC, +${r.xp} XP.`
                    })} className={`${m.claimed ? outlineBtn : primaryBtn} !px-3 !py-1.5 !text-xs`}>{m.claimed ? 'Claimed' : m.completed ? 'Claim reward' : 'In progress'}</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  )
}

export default function RewardsPage() {
  return (
    <RewardsShell title="Rewards" intro="Earn free SyncFlix Coins and XP for real activity, level up, and spend coins on cosmetic items.">
      <Dashboard />
    </RewardsShell>
  )
}
