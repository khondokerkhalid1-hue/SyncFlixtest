import type { Equipped } from '../../lib/rewards'

// Badge and username colour that a member chose to equip. Purely cosmetic.
export function NameTag({ name, color, badge }: { name: string; color?: string | null; badge?: string | null }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className="font-semibold" style={color ? { color } : undefined}>{name}</span>
      {badge && <span className="rounded-full border border-line bg-surface px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted">{badge}</span>}
    </span>
  )
}

export function EquippedTag({ name, equipped }: { name: string; equipped: Equipped }) {
  return <NameTag name={name} color={equipped.username_color?.accent} badge={equipped.badge?.name} />
}

export function FramedAvatar({ name, color, frame, size = 56 }: { name: string; color: string; frame?: string | null; size?: number }) {
  return (
    <span className="inline-flex rounded-full p-1" style={frame ? { boxShadow: `0 0 0 3px ${frame}, 0 0 14px ${frame}99` } : undefined}>
      <span className="inline-flex shrink-0 items-center justify-center rounded-full font-bold text-white" style={{ width: size, height: size, backgroundColor: color, fontSize: size * 0.42 }} aria-hidden="true">
        {name.charAt(0).toUpperCase()}
      </span>
    </span>
  )
}
