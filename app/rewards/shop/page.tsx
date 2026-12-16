'use client'

import { useCallback, useEffect, useState } from 'react'
import RewardsShell from '../../../components/rewards/RewardsShell'
import { Banner, card, ConfirmButton } from '../../../components/rewards/Bits'
import { useSummary } from '../../../components/rewards/useSummary'
import { CATEGORY_LABEL, fmt, notifyRewardsChanged, rpc, type ShopItem } from '../../../lib/rewards'

type Box = { enabled: boolean; price: number; rewards: { label: string; kind: string; sfc: number; chance: number }[] }

function Shop() {
  const { summary: s, error, reload } = useSummary()
  const [items, setItems] = useState<ShopItem[] | null>(null)
  const [box, setBox] = useState<Box | null>(null)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')

  const load = useCallback(async () => {
    try {
      setItems(await rpc<ShopItem[]>('rewards_items'))
      setBox(await rpc<Box>('rewards_box_info'))
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not load the shop.')
    }
  }, [])
  useEffect(() => { void load() }, [load])

  async function run(fn: () => Promise<string>) {
    setMsg(''); setErr('')
    try {
      setMsg(await fn())
      notifyRewardsChanged()
      await Promise.all([load(), reload()])
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'That did not work.')
    }
  }

  if (error) return <Banner kind="error" text={error} />
  const balance = s?.balance ?? 0
  const cats = Array.from(new Set((items ?? []).map((i) => i.category)))

  return (
    <>
      <p className="text-sm text-muted">Your balance: <strong className="text-foreground">{fmt(balance)} SFC</strong>. Everything here is cosmetic. Nothing in the shop is needed to watch.</p>
      <Banner text={msg} onClose={() => setMsg('')} />
      <Banner kind="error" text={err} onClose={() => setErr('')} />
      {items === null ? <p className="mt-4 text-sm text-muted" role="status">Loading...</p> : items.length === 0 ? <p className="mt-4 text-sm text-muted">The shop is empty right now.</p> : cats.map((c) => (
        <section key={c} className="mt-6" aria-labelledby={`cat-${c}`}>
          <h2 id={`cat-${c}`} className="text-lg font-bold">{CATEGORY_LABEL[c] ?? c}</h2>
          <ul className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {items.filter((i) => i.category === c).map((i) => {
              const owned = i.owned_quantity > 0
              const canBuy = !owned || !i.is_unique
              return (
                <li key={i.id} className={card}>
                  <div className="flex items-center gap-2">
                    <span className="inline-block h-4 w-4 rounded-full border border-line" style={{ backgroundColor: i.accent ?? '#333' }} aria-hidden="true" />
                    <h3 className="font-bold">{i.name}</h3>
                  </div>
                  <p className="mt-2 text-sm text-muted">{i.description}</p>
                  <p className="mt-3 text-sm font-semibold">{i.price === 0 ? 'Free' : `${fmt(i.price)} SFC`}{owned ? ` · you own ${i.owned_quantity}` : ''}</p>
                  <div className="mt-3">
                    {canBuy ? (
                      <ConfirmButton label={owned ? 'Buy another' : 'Buy'} disabled={balance < i.price} message={`Buy ${i.name} for ${i.price} SFC?`} onConfirm={() => run(async () => { const r = await rpc<{ balance: number }>('rewards_buy', { p_item: i.id }); return `You bought ${i.name}. Balance: ${fmt(r.balance)} SFC.` })} />
                    ) : <span className="text-sm text-emerald-300">Owned. Equip it in your inventory.</span>}
                    {canBuy && balance < i.price && <p className="mt-1 text-xs text-muted">You need {fmt(i.price - balance)} more SFC.</p>}
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      ))}

      <section className={`${card} mt-8`} aria-labelledby="box">
        <h2 id="box" className="text-lg font-bold">Mystery box</h2>
        {box && (
          <>
            <p className="mt-1 text-sm text-muted">Costs {fmt(box.price)} SFC. You always get one of the prizes below, chosen by the server with exactly these chances. On average a box returns less than it costs, so open it for fun.</p>
            <ul className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
              {box.rewards.map((r) => (
                <li key={r.label} className="flex justify-between rounded-lg bg-surface px-3 py-2"><span>{r.label}{r.kind === 'item' ? ` (if you already own it: ${r.sfc} SFC)` : ''}</span><span className="text-muted">{r.chance}%</span></li>
              ))}
            </ul>
            <div className="mt-4">
              {box.enabled ? (
                <ConfirmButton label={`Open a box (${box.price} SFC)`} disabled={balance < box.price} message={`Spend ${box.price} SFC to open a mystery box?`} onConfirm={() => run(async () => {
                  const r = await rpc<{ label: string; sfc: number; item: boolean; duplicate: boolean }>('rewards_open_box')
                  return r.item ? `You won ${r.label}! Find it in your inventory.` : r.duplicate ? `You won ${r.label}, which you already own, so you got ${r.sfc} SFC instead.` : `You won ${r.label}.`
                })} />
              ) : <p className="text-sm text-muted">Mystery boxes are switched off right now.</p>}
            </div>
          </>
        )}
      </section>
    </>
  )
}

export default function ShopPage() {
  return <RewardsShell title="Rewards shop" intro="Spend your free coins on badges, frames and name colours."><Shop /></RewardsShell>
}
