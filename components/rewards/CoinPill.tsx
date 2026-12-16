'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useAuth } from '../AuthProvider'
import { getSupabase } from '../../lib/supabase'
import { fmt, REWARDS_EVENT, rpc } from '../../lib/rewards'

// Small coin balance in the top bar. Also applies a referral code saved when the person signed up with a friend's link.
export default function CoinPill() {
  const { user } = useAuth()
  const [balance, setBalance] = useState<number | null>(null)

  useEffect(() => {
    if (!user) return
    let gone = false
    const load = async () => {
      const { data } = await getSupabase()!.from('user_wallets').select('sfc_balance').maybeSingle()
      if (!gone && data) setBalance((data as { sfc_balance: number }).sfc_balance)
    }
    void load()
    try {
      const ref = localStorage.getItem('syncflix_ref')
      if (ref) {
        localStorage.removeItem('syncflix_ref')
        rpc('rewards_apply_referral', { p_code: ref }).catch(() => {}) // a wrong or late code is simply ignored
      }
    } catch {}
    window.addEventListener(REWARDS_EVENT, load)
    return () => {
      gone = true
      window.removeEventListener(REWARDS_EVENT, load)
    }
  }, [user])

  if (balance === null) return null
  return (
    <Link href="/rewards" className="rounded-full border border-line bg-card px-3 py-1.5 text-xs font-semibold text-foreground hover:bg-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-primary" aria-label={`${fmt(balance)} SyncFlix Coins. Open Rewards.`}>
      <span aria-hidden="true" className="mr-1 text-yellow-300">&#9679;</span>{fmt(balance)} SFC
    </Link>
  )
}
