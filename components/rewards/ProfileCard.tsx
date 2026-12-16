'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useAuth } from '../AuthProvider'
import { FramedAvatar, EquippedTag } from './Cosmetics'
import { Progress } from './Bits'
import { fmt, rpc, type Summary } from '../../lib/rewards'

// Level and equipped cosmetics, shown on the member's own profile. Hidden if Rewards is not set up yet.
export default function ProfileCard() {
  const { profile } = useAuth()
  const [s, setS] = useState<Summary | null>(null)
  useEffect(() => {
    rpc<Summary>('rewards_summary').then(setS).catch(() => setS(null))
  }, [])
  if (!s || !profile) return null
  return (
    <section className="mx-auto mt-8 max-w-md rounded-2xl border border-line bg-card p-6" aria-labelledby="pr">
      <h2 id="pr" className="text-lg font-bold">Your Rewards</h2>
      <div className="mt-3 flex items-center gap-4">
        <FramedAvatar name={profile.username} color={profile.avatar_color} frame={s.equipped.frame?.accent} />
        <div>
          <EquippedTag name={profile.username} equipped={s.equipped} />
          <p className="text-sm text-muted">Level {s.level} · {fmt(s.xp)} XP · {fmt(s.balance)} SFC</p>
        </div>
      </div>
      <div className="mt-3"><Progress value={s.next_level_xp ? s.xp - s.level_xp : 1} max={s.next_level_xp ? s.next_level_xp - s.level_xp : 1} label="Progress to the next level" /></div>
      <Link href="/rewards/inventory" className="mt-3 inline-block text-sm text-muted underline underline-offset-2 hover:text-foreground">Change what you show</Link>
    </section>
  )
}
