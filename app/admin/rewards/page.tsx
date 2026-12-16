'use client'

import { FormEvent, useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import AppShell from '../../../components/AppShell'
import { Banner, card, ConfirmButton } from '../../../components/rewards/Bits'
import { getSupabase } from '../../../lib/supabase'
import { CATEGORY_LABEL, fmt, rpc, type Tx } from '../../../lib/rewards'
import { inputClass, outlineBtn, primaryBtn } from '../../../lib/ui'

type Cfg = {
  enabled: boolean; transfers_enabled: boolean; mystery_enabled: boolean; max_daily_sfc: number; levels: number[]
  streak_bonus: Record<string, number>; referral_window_days: number; box: { price: number }
  transfer: { min: number; max: number; daily_limit: number; min_account_age_hours: number; per_hour: number }
  earn: Record<string, { enabled: boolean; sfc: number; xp: number; max_per_day?: number; min_days?: number }>
}
type Item = { id: string; slug: string; name: string; description: string; category: string; price: number; accent: string | null; is_active: boolean; is_unique: boolean }
type Mission = { id: string; title: string; description: string; metric: string; target: number; reward_sfc: number; reward_xp: number; is_active: boolean }
type Ach = { id: string; name: string; description: string; metric: string; required: number; reward_sfc: number; reward_xp: number; is_active: boolean }
type Mys = { id: number; label: string; kind: string; sfc_amount: number; weight: number; is_active: boolean }
type Catalog = { items: Item[]; missions: Mission[]; achievements: Ach[]; mystery: Mys[] }
type Member = { user_id: string; username: string; sfc_balance: number; total_xp: number; current_level: number }
type Audit = { id: number; kind: string; detail: unknown; created_at: string }

const EARN_NAMES: Record<string, string> = { daily_login: 'Daily login', profile_complete: 'Complete profile', first_review: 'First review', review: 'Each rated title (XP)', weekly_bonus: 'Weekly bonus', referral: 'Referral' }
const num = (v: string) => (v.trim() === '' ? 0 : Math.max(0, Math.floor(Number(v)) || 0))
const small = 'w-24 rounded-lg border border-line bg-surface px-2 py-1.5 text-sm'

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4" checked={checked} onChange={(e) => onChange(e.target.checked)} />{label}</label>
}

function SettingsTab({ say, fail }: { say: (s: string) => void; fail: (s: string) => void }) {
  const [c, setC] = useState<Cfg | null>(null)
  const [levels, setLevels] = useState('')
  useEffect(() => {
    rpc<Cfg>('admin_rewards_get').then((x) => { setC(x); setLevels(x.levels.join(', ')) }).catch((e) => fail(e.message))
  }, [fail])
  if (!c) return <p className="text-sm text-muted">Loading...</p>
  const set = (patch: Partial<Cfg>) => setC({ ...c, ...patch })
  async function save(e: FormEvent) {
    e.preventDefault()
    try {
      const lv = levels.split(',').map((x) => Math.floor(Number(x.trim())))
      if (lv.some((x) => !Number.isFinite(x))) return fail('Levels must be numbers separated by commas.')
      await rpc('admin_rewards_set', { p: { ...c, levels: lv } })
      say('Settings saved. They apply immediately.')
    } catch (er) { fail(er instanceof Error ? er.message : 'Could not save.') }
  }
  return (
    <form onSubmit={save} className="space-y-6">
      <section className={card}>
        <h2 className="text-lg font-bold">System switches</h2>
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          <Check label="Rewards enabled" checked={c.enabled} onChange={(v) => set({ enabled: v })} />
          <Check label="Coin transfers enabled" checked={c.transfers_enabled} onChange={(v) => set({ transfers_enabled: v })} />
          <Check label="Mystery boxes enabled" checked={c.mystery_enabled} onChange={(v) => set({ mystery_enabled: v })} />
        </div>
        <div className="mt-4 flex flex-wrap gap-4 text-sm">
          <label className="flex items-center gap-2">Max coins from activities per day <input className={small} value={c.max_daily_sfc} onChange={(e) => set({ max_daily_sfc: num(e.target.value) })} inputMode="numeric" /></label>
          <label className="flex items-center gap-2">Mystery box price <input className={small} value={c.box.price} onChange={(e) => set({ box: { price: Math.max(1, num(e.target.value)) } })} inputMode="numeric" /></label>
          <label className="flex items-center gap-2">Referral window (days) <input className={small} value={c.referral_window_days} onChange={(e) => set({ referral_window_days: num(e.target.value) })} inputMode="numeric" /></label>
        </div>
      </section>

      <section className={card}>
        <h2 className="text-lg font-bold">Earning values</h2>
        <div className="mt-3 overflow-x-auto"><table className="w-full min-w-[32rem] text-left text-sm">
          <caption className="sr-only">Earning rules</caption>
          <thead className="text-xs uppercase text-muted"><tr><th scope="col" className="py-2">Activity</th><th scope="col">On</th><th scope="col">SFC</th><th scope="col">XP</th><th scope="col">Extra</th></tr></thead>
          <tbody>
            {Object.entries(c.earn).map(([k, r]) => (
              <tr key={k} className="border-t border-line">
                <th scope="row" className="py-2 pr-2 font-medium">{EARN_NAMES[k] ?? k}</th>
                <td><input type="checkbox" className="h-4 w-4" aria-label={`${EARN_NAMES[k] ?? k} enabled`} checked={r.enabled} onChange={(e) => set({ earn: { ...c.earn, [k]: { ...r, enabled: e.target.checked } } })} /></td>
                <td><input aria-label={`${EARN_NAMES[k] ?? k} coins`} className={small} value={r.sfc} onChange={(e) => set({ earn: { ...c.earn, [k]: { ...r, sfc: num(e.target.value) } } })} inputMode="numeric" /></td>
                <td><input aria-label={`${EARN_NAMES[k] ?? k} XP`} className={small} value={r.xp} onChange={(e) => set({ earn: { ...c.earn, [k]: { ...r, xp: num(e.target.value) } } })} inputMode="numeric" /></td>
                <td>{r.max_per_day !== undefined && <label className="text-xs">max/day <input className="w-16 rounded border border-line bg-surface px-1 py-1" value={r.max_per_day} onChange={(e) => set({ earn: { ...c.earn, [k]: { ...r, max_per_day: num(e.target.value) } } })} /></label>}
                  {r.min_days !== undefined && <label className="text-xs">min days <input className="w-16 rounded border border-line bg-surface px-1 py-1" value={r.min_days} onChange={(e) => set({ earn: { ...c.earn, [k]: { ...r, min_days: num(e.target.value) } } })} /></label>}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </section>

      <section className={card}>
        <h2 className="text-lg font-bold">Streak bonuses and levels</h2>
        <p className="mt-1 text-xs text-muted">Streak bonus: extra coins on that exact streak day. Levels: total XP needed for level 1, 2, 3... (starts at 0, always rising).</p>
        <div className="mt-3 flex flex-wrap gap-3">
          {Object.entries(c.streak_bonus).sort((a, b) => Number(a[0]) - Number(b[0])).map(([d, b]) => (
            <label key={d} className="text-sm">Day {d} <input className={small} value={b} onChange={(e) => set({ streak_bonus: { ...c.streak_bonus, [d]: num(e.target.value) } })} inputMode="numeric" /></label>
          ))}
        </div>
        <label className="mt-4 block text-sm font-medium" htmlFor="lv">XP needed per level (comma separated)</label>
        <input id="lv" className={inputClass} value={levels} onChange={(e) => setLevels(e.target.value)} />
      </section>

      <section className={card}>
        <h2 className="text-lg font-bold">Transfer limits</h2>
        <div className="mt-3 flex flex-wrap gap-4 text-sm">
          {([['min', 'Minimum'], ['max', 'Maximum per transfer'], ['daily_limit', 'Daily limit per person'], ['per_hour', 'Transfers per hour'], ['min_account_age_hours', 'Account age needed (hours)']] as const).map(([k, l]) => (
            <label key={k} className="flex items-center gap-2">{l} <input className={small} value={c.transfer[k]} onChange={(e) => set({ transfer: { ...c.transfer, [k]: num(e.target.value) } })} inputMode="numeric" /></label>
          ))}
        </div>
      </section>
      <button className={primaryBtn}>Save settings</button>
    </form>
  )
}

function WalletsTab({ say, fail }: { say: (s: string) => void; fail: (s: string) => void }) {
  const [q, setQ] = useState('')
  const [list, setList] = useState<Member[]>([])
  const [pick, setPick] = useState<Member | null>(null)
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [hist, setHist] = useState<Tx[]>([])
  async function search(e?: FormEvent) {
    e?.preventDefault()
    try { setList(await rpc<Member[]>('admin_wallet_search', { p_q: q })) } catch (er) { fail(er instanceof Error ? er.message : 'Search failed.') }
  }
  const history = useCallback(async (m: Member) => {
    try { setHist(await rpc<Tx[]>('admin_wallet_history', { p_user: m.user_id, p_limit: 30, p_offset: 0 })) } catch (er) { fail(er instanceof Error ? er.message : 'Could not load history.') }
  }, [fail])
  async function adjust() {
    if (!pick) return
    try {
      await rpc('admin_wallet_adjust', { p_user: pick.user_id, p_amount: Math.trunc(Number(amount)), p_reason: reason })
      say(`Updated ${pick.username}'s wallet. The change is in the ledger with your name and reason.`)
      setAmount(''); setReason(''); await search(); await history(pick)
    } catch (er) { fail(er instanceof Error ? er.message : 'Could not adjust.') }
  }
  return (
    <div className="space-y-4">
      <form onSubmit={search} className={`${card} flex flex-wrap items-end gap-3`}>
        <div className="grow"><label htmlFor="mq" className="text-sm font-medium">Find a member by username</label><input id="mq" className={inputClass} value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <button className={primaryBtn}>Search</button>
      </form>
      {list.length > 0 && (
        <ul className="grid gap-2 sm:grid-cols-2">
          {list.map((m) => (
            <li key={m.user_id}><button onClick={() => { setPick(m); void history(m) }} className={`w-full rounded-xl border px-4 py-3 text-left text-sm ${pick?.user_id === m.user_id ? 'border-primary bg-primary/10' : 'border-line bg-card'}`}>
              <strong>{m.username}</strong><br /><span className="text-muted">{fmt(m.sfc_balance)} SFC · {fmt(m.total_xp)} XP · level {m.current_level}</span></button></li>
          ))}
        </ul>
      )}
      {pick && (
        <section className={card}>
          <h2 className="text-lg font-bold">Adjust {pick.username}</h2>
          <p className="text-sm text-muted">Positive adds coins, negative removes them. A reason is required and is saved with your name.</p>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <div><label htmlFor="aa" className="text-sm font-medium">Amount</label><input id="aa" className={`${inputClass} w-32`} value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="numeric" /></div>
            <div className="grow"><label htmlFor="ar" className="text-sm font-medium">Reason</label><input id="ar" className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
            <ConfirmButton label="Apply" disabled={!Number(amount) || reason.trim().length < 3} message={`Change ${pick.username} by ${amount} SFC?`} onConfirm={adjust} />
          </div>
          <div className="mt-4 overflow-x-auto"><table className="w-full min-w-[30rem] text-left text-xs"><caption className="sr-only">Recent ledger entries</caption>
            <thead className="text-muted"><tr><th scope="col" className="py-1">When</th><th scope="col">What</th><th scope="col" className="text-right">Amount</th></tr></thead>
            <tbody>{hist.map((t) => <tr key={t.id} className="border-t border-line"><td className="py-1 text-muted">{new Date(t.created_at).toLocaleString()}</td><td>{t.kind}: {t.reason}</td><td className="text-right">{t.amount > 0 ? '+' : ''}{fmt(t.amount)} {t.currency}</td></tr>)}</tbody></table></div>
        </section>
      )}
    </div>
  )
}

function CatalogTab({ say, fail }: { say: (s: string) => void; fail: (s: string) => void }) {
  const [cat, setCat] = useState<Catalog | null>(null)
  const [nu, setNu] = useState({ name: '', category: 'badge', price: '100', accent: '#7C3AED', description: '' })
  const load = useCallback(() => { rpc<Catalog>('admin_rewards_catalog').then(setCat).catch((e) => fail(e.message)) }, [fail])
  useEffect(() => { load() }, [load])
  const run = async (name: string, args: Record<string, unknown>, ok: string) => { try { await rpc(name, args); say(ok); load() } catch (e) { fail(e instanceof Error ? e.message : 'That did not work.') } }
  if (!cat) return <p className="text-sm text-muted">Loading...</p>
  return (
    <div className="space-y-6">
      <section className={card}>
        <h2 className="text-lg font-bold">Shop items</h2>
        <ul className="mt-3 space-y-3">
          {cat.items.map((i) => <ItemRow key={i.id} item={i} onSave={(p) => run('admin_item_save', { p }, `Saved ${i.name}.`)} onDelete={() => run('admin_item_delete', { p_id: i.id }, `Deleted ${i.name}.`)} />)}
        </ul>
        <form className="mt-5 grid gap-3 border-t border-line pt-4 sm:grid-cols-5" onSubmit={(e) => { e.preventDefault(); void run('admin_item_save', { p: { name: nu.name, category: nu.category, price: num(nu.price), accent: nu.accent || null, description: nu.description } }, `Added ${nu.name}.`) }}>
          <div className="sm:col-span-2"><label htmlFor="nn" className="text-sm font-medium">New item name</label><input id="nn" className={inputClass} value={nu.name} onChange={(e) => setNu({ ...nu, name: e.target.value })} /></div>
          <div><label htmlFor="nc" className="text-sm font-medium">Type</label><select id="nc" className={inputClass} value={nu.category} onChange={(e) => setNu({ ...nu, category: e.target.value })}>{Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
          <div><label htmlFor="np" className="text-sm font-medium">Price</label><input id="np" className={inputClass} value={nu.price} onChange={(e) => setNu({ ...nu, price: e.target.value })} inputMode="numeric" /></div>
          <div><label htmlFor="na" className="text-sm font-medium">Colour</label><input id="na" type="color" className={`${inputClass} h-[46px] p-1`} value={nu.accent} onChange={(e) => setNu({ ...nu, accent: e.target.value })} /></div>
          <div className="sm:col-span-4"><label htmlFor="nd" className="text-sm font-medium">Description</label><input id="nd" className={inputClass} value={nu.description} onChange={(e) => setNu({ ...nu, description: e.target.value })} /></div>
          <div className="flex items-end"><button className={primaryBtn} disabled={nu.name.trim().length < 3}>Add item</button></div>
        </form>
      </section>

      <section className={card}>
        <h2 className="text-lg font-bold">Daily missions</h2>
        <ul className="mt-3 space-y-2">
          {cat.missions.map((m) => <Row key={m.id} title={m.title} sub={`counts: ${m.metric}`} fields={[['Target', m.target, 'target'], ['SFC', m.reward_sfc, 'reward_sfc'], ['XP', m.reward_xp, 'reward_xp']]} active={m.is_active} onSave={(patch) => run('admin_mission_save', { p: { id: m.id, ...patch } }, `Saved ${m.title}.`)} />)}
        </ul>
      </section>

      <section className={card}>
        <h2 className="text-lg font-bold">Achievements</h2>
        <ul className="mt-3 space-y-2">
          {cat.achievements.map((a) => <Row key={a.id} title={a.name} sub={`counts: ${a.metric}`} fields={[['Needed', a.required, 'required'], ['SFC', a.reward_sfc, 'reward_sfc'], ['XP', a.reward_xp, 'reward_xp']]} active={a.is_active} onSave={(patch) => run('admin_achievement_save', { p: { id: a.id, ...patch } }, `Saved ${a.name}.`)} />)}
        </ul>
      </section>

      <section className={card}>
        <h2 className="text-lg font-bold">Mystery box prizes</h2>
        <p className="text-xs text-muted">Chances are each prize's weight divided by the total of active weights. Members see the percentages.</p>
        <ul className="mt-3 space-y-2">
          {cat.mystery.map((m) => <Row key={m.id} title={m.label} sub={m.kind === 'item' ? 'item (coins if already owned)' : 'coins'} fields={[['Weight', m.weight, 'weight'], ['SFC', m.sfc_amount, 'sfc_amount']]} active={m.is_active} onSave={(patch) => run('admin_mystery_save', { p: { id: m.id, ...patch } }, `Saved ${m.label}.`)} />)}
        </ul>
      </section>
    </div>
  )
}

function Row({ title, sub, fields, active, onSave }: { title: string; sub: string; fields: [string, number, string][]; active: boolean; onSave: (patch: Record<string, number | boolean>) => void }) {
  const [vals, setVals] = useState<Record<string, string>>(Object.fromEntries(fields.map(([, v, k]) => [k, String(v)])))
  const [on, setOn] = useState(active)
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
      <div className="min-w-[9rem] grow"><p className="font-semibold">{title}</p><p className="text-xs text-muted">{sub}</p></div>
      {fields.map(([label, , k]) => <label key={k} className="text-xs">{label} <input className="w-20 rounded border border-line bg-card px-2 py-1" value={vals[k]} onChange={(e) => setVals({ ...vals, [k]: e.target.value })} inputMode="numeric" /></label>)}
      <Check label="Active" checked={on} onChange={setOn} />
      <button type="button" className={`${outlineBtn} !px-3 !py-1.5 !text-xs`} onClick={() => onSave({ ...Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, num(v)])), is_active: on })}>Save</button>
    </li>
  )
}

function ItemRow({ item, onSave, onDelete }: { item: Item; onSave: (p: Record<string, unknown>) => void; onDelete: () => void }) {
  const [price, setPrice] = useState(String(item.price))
  const [name, setName] = useState(item.name)
  const [on, setOn] = useState(item.is_active)
  const [uniq, setUniq] = useState(item.is_unique)
  const [accent, setAccent] = useState(item.accent ?? '#7C3AED')
  return (
    <li className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3 text-sm">
      <input aria-label="Item name" className="min-w-[10rem] grow rounded border border-line bg-card px-2 py-1.5" value={name} onChange={(e) => setName(e.target.value)} />
      <span className="text-xs text-muted">{CATEGORY_LABEL[item.category] ?? item.category}</span>
      <label className="text-xs">Price <input className="w-20 rounded border border-line bg-card px-2 py-1" value={price} onChange={(e) => setPrice(e.target.value)} inputMode="numeric" /></label>
      <input type="color" aria-label="Colour" value={accent} onChange={(e) => setAccent(e.target.value)} className="h-8 w-10 rounded border border-line bg-card" />
      <Check label="Active" checked={on} onChange={setOn} />
      <Check label="One per person" checked={uniq} onChange={setUniq} />
      <button type="button" className={`${outlineBtn} !px-3 !py-1.5 !text-xs`} onClick={() => onSave({ id: item.id, name, price: num(price), is_active: on, is_unique: uniq, accent })}>Save</button>
      <ConfirmButton small danger label="Delete" message={`Delete ${item.name}?`} onConfirm={onDelete} />
    </li>
  )
}

function AuditTab({ fail }: { fail: (s: string) => void }) {
  const [rows, setRows] = useState<Audit[] | null>(null)
  useEffect(() => { rpc<Audit[]>('admin_rewards_audit').then(setRows).catch((e) => fail(e.message)) }, [fail])
  if (!rows) return <p className="text-sm text-muted">Loading...</p>
  return (
    <div className={card}>
      <h2 className="text-lg font-bold">Audit log</h2>
      <p className="text-xs text-muted">Admin changes and flagged transfer attempts (new accounts, daily limits, sending too fast). Newest first.</p>
      {rows.length === 0 ? <p className="mt-3 text-sm text-muted">Nothing logged yet.</p> : (
        <ul className="mt-3 space-y-2 text-xs">{rows.map((r) => <li key={r.id} className="rounded-lg border border-line bg-surface px-3 py-2"><strong>{r.kind}</strong> · {new Date(r.created_at).toLocaleString()}<br /><span className="break-all text-muted">{JSON.stringify(r.detail)}</span></li>)}</ul>
      )}
    </div>
  )
}

function RewardsAdmin() {
  const [admin, setAdmin] = useState<boolean | null>(null)
  const [tab, setTab] = useState<'settings' | 'wallets' | 'catalog' | 'audit'>('settings')
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const say = useCallback((s: string) => { setErr(''); setMsg(s) }, [])
  const fail = useCallback((s: string) => { setMsg(''); setErr(s) }, [])
  useEffect(() => {
    getSupabase()!.rpc('is_admin').then(({ data, error }) => setAdmin(!error && data === true))
  }, [])
  if (admin === null) return <p className="text-sm text-muted" role="status">Loading...</p>
  if (!admin) return <div className="max-w-md"><h1 className="text-2xl font-extrabold">Admins only</h1><p className="mt-2 text-sm text-muted">This page is only for site admins.</p></div>
  const tabs = [['settings', 'Settings'], ['wallets', 'Wallets'], ['catalog', 'Shop, missions and prizes'], ['audit', 'Audit log']] as const
  return (
    <>
      <h1 className="text-3xl font-extrabold tracking-tight">Rewards admin</h1>
      <p className="mt-2 max-w-2xl text-muted">Control earning values, the shop, missions, achievements and wallets. Every balance change is written to the ledger with your name and a reason. <Link href="/admin" className="underline underline-offset-2">Back to video admin</Link></p>
      <Banner text={msg} onClose={() => setMsg('')} />
      <Banner kind="error" text={err} onClose={() => setErr('')} />
      <div className="mt-6 flex flex-wrap gap-2" role="tablist" aria-label="Rewards admin sections">
        {tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={`rounded-full border px-4 py-1.5 text-sm font-semibold ${tab === k ? 'border-primary bg-primary text-white' : 'border-line bg-card text-muted'}`}>{l}</button>)}
      </div>
      <div className="mt-6">
        {tab === 'settings' && <SettingsTab say={say} fail={fail} />}
        {tab === 'wallets' && <WalletsTab say={say} fail={fail} />}
        {tab === 'catalog' && <CatalogTab say={say} fail={fail} />}
        {tab === 'audit' && <AuditTab fail={fail} />}
      </div>
    </>
  )
}

export default function RewardsAdminPage() {
  return <AppShell><RewardsAdmin /></AppShell>
}
