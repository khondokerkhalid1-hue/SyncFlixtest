'use client'

import { FormEvent, useCallback, useEffect, useState } from 'react'
import RewardsShell from '../../../components/rewards/RewardsShell'
import { Banner, card, ConfirmButton, Stat } from '../../../components/rewards/Bits'
import { useSummary } from '../../../components/rewards/useSummary'
import { getSupabase } from '../../../lib/supabase'
import { fmt, notifyRewardsChanged, rpc } from '../../../lib/rewards'
import { inputClass, outlineBtn, primaryBtn } from '../../../lib/ui'

function Wallet() {
  const { summary: s, error, reload } = useSummary()
  const [username, setUsername] = useState('')
  const [amount, setAmount] = useState('')
  const [code, setCode] = useState('')
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [copied, setCopied] = useState(false)
  const [referrals, setReferrals] = useState<{ total: number; paid: number } | null>(null)
  const [used, setUsed] = useState<boolean | null>(null)

  const loadRefs = useCallback(async () => {
    const { data } = await getSupabase()!.from('referrals').select('referrer_id, referred_id, status')
    const { data: me } = await getSupabase()!.auth.getUser()
    const mine = ((data ?? []) as { referrer_id: string; referred_id: string; status: string }[])
    const id = me.user?.id
    const given = mine.filter((r) => r.referrer_id === id)
    setReferrals({ total: given.length, paid: given.filter((r) => r.status === 'paid').length })
    setUsed(mine.some((r) => r.referred_id === id))
  }, [])
  useEffect(() => { void loadRefs() }, [loadRefs])

  const amt = Math.floor(Number(amount))
  const link = s && typeof window !== 'undefined' ? `${window.location.origin}/signup?ref=${s.referral_code}` : ''

  async function send() {
    setMsg(''); setErr('')
    try {
      const r = await rpc<{ ok: boolean; error?: string; to?: string; amount?: number; balance?: number }>('rewards_transfer', { p_username: username.trim(), p_amount: amt })
      if (!r.ok) return setErr(r.error ?? 'Could not send coins.')
      setMsg(`Sent ${r.amount} SFC to ${r.to}. Balance: ${fmt(r.balance ?? 0)} SFC.`)
      setAmount(''); setUsername('')
      notifyRewardsChanged(); await reload()
    } catch (e) { setErr(e instanceof Error ? e.message : 'Could not send coins.') }
  }

  async function apply(e: FormEvent) {
    e.preventDefault(); setMsg(''); setErr('')
    try {
      await rpc('rewards_apply_referral', { p_code: code })
      setMsg('Code accepted. Your friend is rewarded after you give your first review.')
      setCode(''); await loadRefs()
    } catch (er) { setErr(er instanceof Error ? er.message : 'That code did not work.') }
  }

  async function visibility(show: boolean) {
    setErr('')
    try { await rpc('rewards_set_visibility', { p_show: show }); await reload() } catch (er) { setErr(er instanceof Error ? er.message : 'Could not change that.') }
  }

  if (error) return <Banner kind="error" text={error} />
  if (!s) return <p className="text-sm text-muted" role="status">Loading...</p>
  return (
    <>
      <Banner text={msg} onClose={() => setMsg('')} />
      <Banner kind="error" text={err} onClose={() => setErr('')} />
      <div className="grid gap-4 sm:grid-cols-3">
        <Stat label="Balance" value={`${fmt(s.balance)} SFC`} />
        <Stat label="Total earned" value={`${fmt(s.total_earned)} SFC`} />
        <Stat label="Total spent" value={`${fmt(s.total_spent)} SFC`} />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <section className={card} aria-labelledby="send">
          <h2 id="send" className="text-lg font-bold">Send coins to a friend</h2>
          {!s.transfers_enabled || !s.enabled ? <p className="mt-2 text-sm text-muted">Sending coins is switched off right now.</p> : (
            <>
              <p className="mt-1 text-sm text-muted">{s.transfer.min} to {s.transfer.max} SFC at a time, up to {s.transfer.daily_limit} SFC a day. New accounts can send after {s.transfer.min_account_age_hours} hours. Gifts cannot be undone.</p>
              <div className="mt-4 space-y-3">
                <div><label htmlFor="to" className="text-sm font-medium">Their username</label><input id="to" className={inputClass} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" /></div>
                <div><label htmlFor="amt" className="text-sm font-medium">Amount (SFC)</label><input id="amt" className={inputClass} value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="numeric" /></div>
                <ConfirmButton label="Send coins" disabled={!username.trim() || !(amt >= 1)} message={`Send ${amt} SFC to ${username.trim()}?`} onConfirm={send} />
              </div>
            </>
          )}
        </section>

        <section className={card} aria-labelledby="ref">
          <h2 id="ref" className="text-lg font-bold">Invite friends</h2>
          <p className="mt-1 text-sm text-muted">You get {s.earn.referral?.sfc ?? 30} SFC when a friend joins with your code and gives their first review.</p>
          <p className="mt-3 text-sm">Your code: <strong className="rounded bg-surface px-2 py-1 font-mono">{s.referral_code}</strong></p>
          <div className="mt-2 flex gap-2">
            <input readOnly aria-label="Your invite link" className={`${inputClass} !mt-0`} value={link} onFocus={(e) => e.currentTarget.select()} />
            <button type="button" className={outlineBtn} onClick={async () => { try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch {} }}>{copied ? 'Copied' : 'Copy'}</button>
          </div>
          {referrals && <p className="mt-3 text-sm text-muted">Friends invited: {referrals.total}. Rewarded so far: {referrals.paid}.</p>}
          {used === false && (
            <form onSubmit={apply} className="mt-4 border-t border-line pt-4">
              <label htmlFor="code" className="text-sm font-medium">Did a friend invite you? Enter their code</label>
              <div className="mt-1 flex gap-2"><input id="code" className={`${inputClass} !mt-0`} value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} maxLength={12} /><button className={primaryBtn} disabled={!code.trim()}>Apply</button></div>
              <p className="mt-1 text-xs text-muted">Only works in your first days and before your first review.</p>
            </form>
          )}
        </section>
      </div>

      <section className={`${card} mt-4`} aria-labelledby="priv">
        <h2 id="priv" className="text-lg font-bold">Leaderboard privacy</h2>
        <label className="mt-2 flex items-center gap-3 text-sm">
          <input type="checkbox" checked={s.show_on_leaderboard} onChange={(e) => visibility(e.target.checked)} className="h-4 w-4" />
          Show my username, level and score on public leaderboards
        </label>
      </section>
    </>
  )
}

export default function WalletPage() {
  return <RewardsShell title="Wallet" intro="Your balance, gifts to friends, and invites."><Wallet /></RewardsShell>
}
