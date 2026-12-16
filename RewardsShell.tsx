'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import AppShell from '../AppShell'

const tabs = [
  { href: '/rewards', label: 'Dashboard' },
  { href: '/rewards/earn', label: 'Earn coins' },
  { href: '/rewards/shop', label: 'Shop' },
  { href: '/rewards/inventory', label: 'Inventory' },
  { href: '/rewards/achievements', label: 'Achievements' },
  { href: '/rewards/leaderboard', label: 'Leaderboard' },
  { href: '/rewards/wallet', label: 'Wallet' },
  { href: '/rewards/history', label: 'History' },
]

export default function RewardsShell({ title, intro, children }: { title: string; intro?: string; children: React.ReactNode }) {
  const path = usePathname()
  return (
    <AppShell>
      <h1 className="text-3xl font-extrabold tracking-tight">{title}</h1>
      {intro && <p className="mt-2 max-w-2xl text-muted">{intro}</p>}
      <nav className="mt-6 flex gap-2 overflow-x-auto pb-1" aria-label="Rewards sections">
        {tabs.map((t) => {
          const on = path === t.href
          return (
            <Link key={t.href} href={t.href} aria-current={on ? 'page' : undefined} className={`whitespace-nowrap rounded-full border px-4 py-1.5 text-sm font-semibold ${on ? 'border-primary bg-primary text-white' : 'border-line bg-card text-muted hover:text-foreground'}`}>
              {t.label}
            </Link>
          )
        })}
      </nav>
      <div className="mt-6">{children}</div>
      <p className="mt-10 text-xs text-muted">SyncFlix Coins (SFC) and XP are free points with no money value. They cannot be bought, sold or cashed out, and watching on SyncFlix is always free.</p>
    </AppShell>
  )
}
