'use client'

import { useCallback, useEffect, useState } from 'react'
import { notifyRewardsChanged, REWARDS_EVENT, rpc, type Summary } from '../../lib/rewards'

// Loads the wallet summary (the server also pays one-time rewards that are really earned while doing so).
export function useSummary() {
  const [summary, setSummary] = useState<Summary | null>(null)
  const [error, setError] = useState('')
  const [banner, setBanner] = useState('')

  const reload = useCallback(async () => {
    try {
      const s = await rpc<Summary>('rewards_summary')
      setSummary(s)
      setError('')
      const parts: string[] = []
      for (const a of s.new_achievements ?? []) parts.push(`Achievement unlocked: ${a.name} (+${a.sfc} SFC, +${a.xp} XP)`)
      try {
        const seen = Number(localStorage.getItem('syncflix_level'))
        if (seen && s.level > seen) parts.push(`Level up! You are now level ${s.level}.`)
        localStorage.setItem('syncflix_level', String(s.level))
      } catch {}
      if (parts.length) {
        setBanner(parts.join(' '))
        notifyRewardsChanged()
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load Rewards.')
    }
  }, [])

  useEffect(() => {
    void reload()
    const on = () => void reload()
    window.addEventListener(REWARDS_EVENT, on)
    return () => window.removeEventListener(REWARDS_EVENT, on)
  }, [reload])

  return { summary, error, banner, clearBanner: () => setBanner(''), reload }
}
