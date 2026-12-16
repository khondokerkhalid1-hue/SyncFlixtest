'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import RewardsShell from '../../../components/rewards/RewardsShell'
import { Banner, card } from '../../../components/rewards/Bits'
import { CATEGORY_LABEL, notifyRewardsChanged, rpc, type ShopItem } from '../../../lib/rewards'
import { outlineBtn, primaryBtn } from '../../../lib/ui'

function Inventory() {
  const [items, setItems] = useState<ShopItem[] | null>(null)
  const [err, setErr] = useState('')
  const load = useCallback(async () => {
    try { setItems((await rpc<ShopItem[]>('rewards_items')).filter((i) => i.owned_quantity > 0)) } catch (e) { setErr(e instanceof Error ? e.message : 'Could not load your inventory.') }
  }, [])
  useEffect(() => { void load() }, [load])

  async function toggle(i: ShopItem) {
    setErr('')
    try {
      await rpc('rewards_equip', { p_item: i.id, p_equip: !i.is_equipped })
      notifyRewardsChanged()
      await load()
    } catch (e) { setErr(e instanceof Error ? e.message : 'That did not work.') }
  }

  if (items === null && !err) return <p className="text-sm text-muted" role="status">Loading...</p>
  return (
    <>
      <Banner kind="error" text={err} />
      {items && items.length === 0 ? (
        <div className={card}><p className="text-sm text-muted">You do not own any items yet.</p><Link href="/rewards/shop" className={`${primaryBtn} mt-4`}>Visit the shop</Link></div>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {(items ?? []).map((i) => (
            <li key={i.id} className={card}>
              <div className="flex items-center gap-2"><span className="inline-block h-4 w-4 rounded-full border border-line" style={{ backgroundColor: i.accent ?? '#333' }} aria-hidden="true" /><h3 className="font-bold">{i.name}</h3></div>
              <p className="mt-1 text-xs text-muted">{CATEGORY_LABEL[i.category] ?? i.category}{i.owned_quantity > 1 ? ` · x${i.owned_quantity}` : ''}</p>
              <p className="mt-2 text-sm text-muted">{i.description}</p>
              <button onClick={() => toggle(i)} className={`${i.is_equipped ? outlineBtn : primaryBtn} mt-3 !px-4 !py-2 !text-xs`} aria-pressed={i.is_equipped}>{i.is_equipped ? 'Equipped. Click to remove' : 'Equip'}</button>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-4 text-xs text-muted">One item per type can be equipped at a time. Equipped badges and name colours show on your Profile and on the leaderboard.</p>
    </>
  )
}

export default function InventoryPage() {
  return <RewardsShell title="My inventory" intro="Everything you own. Equip items to show them off."><Inventory /></RewardsShell>
}
