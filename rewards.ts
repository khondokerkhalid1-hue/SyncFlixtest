import { getSupabase } from './supabase'

export type Equipped = Partial<Record<'badge' | 'frame' | 'username_color' | 'label' | 'watchlist_theme' | 'collection_cover', { id: string; name: string; accent: string | null }>>

export type EarnRule = { enabled: boolean; sfc: number; xp: number; max_per_day?: number; min_days?: number }

export type Summary = {
  enabled: boolean
  transfers_enabled: boolean
  mystery_enabled: boolean
  box_price: number
  balance: number
  total_earned: number
  total_spent: number
  xp: number
  level: number
  level_xp: number
  next_level_xp: number | null
  streak: number
  longest_streak: number
  checked_in_today: boolean
  week_checkins: number
  weekly_min_days: number
  weekly_reward: number
  weekly_claimed: boolean
  daily_reward: number
  streak_bonus: Record<string, number>
  cap: number
  cap_used_today: number
  earn: Record<string, EarnRule>
  show_on_leaderboard: boolean
  referral_code: string
  levels: number[]
  equipped: Equipped
  transfer: { min: number; max: number; daily_limit: number; min_account_age_hours: number; per_hour: number }
  new_achievements: { name: string; icon: string; sfc: number; xp: number }[]
  leveled_up: boolean
}

export type Mission = { id: string; title: string; description: string; reward_sfc: number; reward_xp: number; target: number; progress: number; completed: boolean; claimed: boolean; resets_at: string }
export type ShopItem = { id: string; slug: string; name: string; description: string; category: string; price: number; accent: string | null; is_unique: boolean; owned_quantity: number; is_equipped: boolean }
export type Achievement = { id: string; name: string; description: string; icon: string; required: number; progress: number; reward_sfc: number; reward_xp: number; unlocked_at: string | null }
export type LeaderRow = { pos: number; username: string; avatar_color: string; level: number; score: number; is_me: boolean; name_color: string | null; badge: string | null }
export type Tx = { id: number; kind: string; currency: 'SFC' | 'XP'; amount: number; balance_after: number; reason: string; created_at: string }

export const CATEGORY_LABEL: Record<string, string> = {
  badge: 'Profile badge', frame: 'Avatar frame', username_color: 'Username color', label: 'Profile label', watchlist_theme: 'Watchlist theme', collection_cover: 'Collection cover',
}

// Database messages are already plain sentences; only setup problems need a friendlier explanation.
export function cleanError(message: string): string {
  if (/could not find the function|does not exist|permission denied for (function|table)/i.test(message)) {
    return 'Rewards is not set up yet. The site owner needs to run the latest supabase/schema.sql in Supabase.'
  }
  return message.length > 220 ? 'Something went wrong. Please try again.' : message
}

export async function rpc<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const supabase = getSupabase()
  if (!supabase) throw new Error('The website is not connected to its database yet.')
  const { data, error } = await supabase.rpc(name, args)
  if (error) throw new Error(cleanError(error.message))
  return data as T
}

export const REWARDS_EVENT = 'syncflix:rewards-changed'
export const notifyRewardsChanged = () => {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(REWARDS_EVENT))
}

export const fmt = (n: number) => new Intl.NumberFormat('en-US').format(n)
export const KIND_LABEL: Record<string, string> = {
  daily_login: 'Daily check-in', streak_bonus: 'Streak bonus', weekly_bonus: 'Weekly bonus', profile_complete: 'Profile completed', first_review: 'First review',
  review: 'Rated a title', mission: 'Daily mission', achievement: 'Achievement', referral: 'Referral', shop_purchase: 'Shop purchase', mystery_box: 'Mystery box',
  mystery_win: 'Mystery box prize', transfer_out: 'Sent to a friend', transfer_in: 'Gift received', admin_adjust: 'Added by an admin', admin_deduct: 'Removed by an admin',
}
