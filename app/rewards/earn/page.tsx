'use client'

import Link from 'next/link'
import RewardsShell from '../../../components/rewards/RewardsShell'
import { Banner, card } from '../../../components/rewards/Bits'
import { useSummary } from '../../../components/rewards/useSummary'
import { outlineBtn } from '../../../lib/ui'

function Earn() {
  const { summary: s, error } = useSummary()
  if (error) return <Banner kind="error" text={error} />
  if (!s) return <p className="text-sm text-muted" role="status">Loading...</p>
  const e = s.earn
  const rows = [
    { name: 'Daily check-in', rule: e.daily_login, how: 'Once per day. Streak bonuses on longer streaks.', href: '/rewards', cta: 'Check in' },
    { name: 'Complete your profile', rule: e.profile_complete, how: 'Once per account: choose your own avatar colour.', href: '/profile', cta: 'Open profile' },
    { name: 'Your first review', rule: e.first_review, how: 'Once per account: give your verdict on a title.', href: '/reviews', cta: 'Browse reviews' },
    { name: 'Rate more titles', rule: e.review, how: `XP for each different title you rate, up to ${e.review?.max_per_day ?? 5} a day. Re-rating the same title pays nothing.`, href: '/reviews', cta: 'Rate a title' },
    { name: 'Weekly activity bonus', rule: e.weekly_bonus, how: `Check in on ${e.weekly_bonus?.min_days ?? 5} days in a week. Once per week.`, href: '/rewards', cta: 'See progress' },
    { name: 'Refer a friend', rule: e.referral, how: 'When a friend who used your code gives their first review.', href: '/rewards/wallet', cta: 'Get your code' },
  ]
  return (
    <>
      <div className="grid gap-4 md:grid-cols-2">
        {rows.map((r) => (
          <section key={r.name} className={card}>
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-lg font-bold">{r.name}</h2>
              <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${r.rule?.enabled ? 'border-emerald-500/40 text-emerald-300' : 'border-line text-muted'}`}>{r.rule?.enabled ? 'Active' : 'Off'}</span>
            </div>
            <p className="mt-2 text-sm"><strong>+{r.rule?.sfc ?? 0} SFC</strong>{r.rule?.xp ? <>, <strong>+{r.rule.xp} XP</strong></> : null}</p>
            <p className="mt-1 text-sm text-muted">{r.how}</p>
            <Link href={r.href} className={`${outlineBtn} mt-4 !px-4 !py-2 !text-xs`}>{r.cta}</Link>
          </section>
        ))}
      </div>
      <section className={`${card} mt-4`}>
        <h2 className="text-lg font-bold">Fair play</h2>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted">
          <li>One-time rewards are paid once, even if you repeat the action.</li>
          <li>At most {s.cap} SFC a day can come from daily activities, so there is nothing to gain from spamming.</li>
          <li>Achievements and missions are counted from real activity on the server.</li>
        </ul>
      </section>
    </>
  )
}

export default function EarnPage() {
  return <RewardsShell title="Earn coins" intro="Every way to earn free SyncFlix Coins (SFC) and XP, and the rules."><Earn /></RewardsShell>
}
