'use client'

import { useEffect, useState } from 'react'
import RewardsShell from '../../../components/rewards/RewardsShell'
import { Banner, card, Progress } from '../../../components/rewards/Bits'
import { useSummary } from '../../../components/rewards/useSummary'
import { rpc, type Achievement } from '../../../lib/rewards'

function Achievements() {
  const { summary, error, banner, clearBanner } = useSummary() // loading the summary also unlocks anything already earned
  const [list, setList] = useState<Achievement[] | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    if (!summary) return
    rpc<Achievement[]>('rewards_achievements').then(setList).catch((e) => setErr(e instanceof Error ? e.message : 'Could not load achievements.'))
  }, [summary])

  if (error || err) return <Banner kind="error" text={error || err} />
  if (!list) return <p className="text-sm text-muted" role="status">Loading...</p>
  const got = list.filter((a) => a.unlocked_at).length
  return (
    <>
      <Banner text={banner} onClose={clearBanner} />
      <p className="mt-2 text-sm text-muted">{got} of {list.length} unlocked. Achievements are counted from real activity and unlock once.</p>
      <ul className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {list.map((a) => {
          const on = Boolean(a.unlocked_at)
          return (
            <li key={a.id} className={`${card} ${on ? '' : 'opacity-80'}`}>
              <div className="flex items-center gap-3">
                <span className={`inline-flex h-10 w-10 items-center justify-center rounded-full text-sm font-extrabold ${on ? 'bg-brand-gradient text-white' : 'bg-surface text-muted'}`} aria-hidden="true">{a.icon}</span>
                <div><h3 className="font-bold">{a.name}</h3><p className="text-xs text-muted">{on ? `Unlocked ${new Date(a.unlocked_at!).toLocaleDateString()}` : 'Locked'}</p></div>
              </div>
              <p className="mt-3 text-sm text-muted">{a.description}</p>
              <div className="mt-3"><Progress value={a.progress} max={a.required} label={`${a.name} progress`} /></div>
              <p className="mt-2 text-xs text-muted">{Math.min(a.progress, a.required)} of {a.required} · reward {a.reward_sfc} SFC{a.reward_xp ? `, ${a.reward_xp} XP` : ''}</p>
            </li>
          )
        })}
      </ul>
    </>
  )
}

export default function AchievementsPage() {
  return <RewardsShell title="Achievements" intro="Milestones for taking part in the community."><Achievements /></RewardsShell>
}
