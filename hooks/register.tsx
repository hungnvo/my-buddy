import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { BuddyCache, BuddyLimit, BuddyLook, BuddyState, BuddyTask, BuddyUsage, BuddyView } from '../types'
import { EMOJI, LABELS, animOf, buddyBraille, buddyCells, buddySvg } from './art'
import type { Src } from './level'
import {
  award, commitOutput, isCommit, isPrCreate, isTestCmd, isThanks, levelOf, prOutput, refreshXp, xpSummary, freshXp,
} from './level'

type Api = EngineInterface

const view = atom({ plugin: 'my-buddy', key: 'view' } as const, { main: 'idle', subs: [], demo: false } as BuddyView, {
  shape: 'view-2',
})

// Background shells and monitors still running; kept in an atom so a plugin reload does not forget them.
const tasks = atom({ plugin: 'my-buddy', key: 'tasks' } as const, [] as BuddyTask[], { shape: 'tasks-2' })

const usage = atom({ plugin: 'my-buddy', key: 'usage' } as const, null as BuddyUsage | null, { shape: 'usage-2' })

// Persisted in $.store (survives a fresh process): one `cacheStamp:<session id>` key per conversation holds when its
// main thread last refreshed its prompt cache and how long one refresh holds it (one key each, so two processes never
// overwrite each other's stamps); `lastLimits` is the last non-empty 5h/7d reading (account-wide, so it is not keyed by
// session, and only used on an OAuth login).
const STAMP_PREFIX = 'cacheStamp:'
const OLD_STAMPS_KEY = 'cacheStamps' // the earlier single-map layout, deleted once
const LIMITS_KEY = 'lastLimits'
const MAX_STAMPS = 50 // a sane bound on stamp keys, expired ones go first

const MIN_DWELL_MS = 700
const DONE_TO_IDLE_MS = 5000
const STALE_SUB_MS = 600_000 // a rescue for lost subagent turn.complete events, so longer than any one tool call
const HELPERS_TICK_MS = 60_000
const STALE_TASK_MS = 8 * 3_600_000 // a rescue for a task whose end was never seen
const TASK_SLACK_MS = 120_000 // a monitor's timeout, plus time for its end to arrive
const MAX_TASKS = 20
const CACHE_TICK_MS = 5000
const CACHE_WARN_MS = 60_000
const CACHE_COARSE_TICK_MS = 60_000
const CACHE_FINE_MS = 600_000 // the last stretch, redrawn every CACHE_TICK_MS
const DEFAULT_TTL_MIN = 60
const MAX_SUBS = 8
const BAND_MAIN_PX = 64
const BAND_SUB_PX = 36
const FLOAT_MS = 4000 // how long a "+N" stays beside the buddy
const RETURN_IDLE_MS = 180_000 // idle this long, with the cache still warm, counts as coming back
const MAX_RED = 20
const DEMO_STEP_MS = 2500
const DEMO_STATES: BuddyState[] = [
  'idle', 'thinking', 'reading', 'searching', 'editing', 'running', 'browsing',
  'spawning', 'waiting', 'error', 'done', 'compacting', 'working', 'background',
]

const stateForTool = (tool: string, e?: unknown): BuddyState => {
  if (tool.startsWith('mcp__') && /browser|chrome|playwright|puppeteer/i.test(tool)) return 'browsing'
  switch (tool) {
    case 'Read': case 'LSP': case 'Skill': return 'reading'
    case 'Grep': case 'Glob': case 'ToolSearch': return 'searching'
    case 'Edit': case 'Write': case 'NotebookEdit': return 'editing'
    case 'Bash': {
      const c = (e as { command?: unknown } | undefined)?.command
      return typeof c === 'string' ? bashState(c) : 'running'
    }
    case 'Monitor': return 'running'
    case 'WebSearch': case 'WebFetch': return 'browsing'
    case 'Agent': case 'Task': case 'Workflow': return 'spawning'
    case 'AskUserQuestion': return 'waiting'
    default: return 'working'
  }
}

const fmtTokens = (n: number) => {
  if (n < 1000) return String(Math.round(n))
  if (n < 999_500) return `${Math.round(n / 1000)}k`
  return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`
}

// Graded by absolute tokens, like the statusline.
const tokenColor = (n: number) => (n < 50_000 ? 'green' : n < 100_000 ? 'yellow' : n < 150_000 ? 'red' : 'magenta')
const limitColor = (p: number) => (p < 70 ? 'green' : p < 90 ? 'yellow' : 'red')

type Tone = 'green' | 'yellow' | 'red' | 'magenta'
// Mid-tones that read on light and dark.
const HEX: Record<Tone, string> = { green: '#639922', yellow: '#BA7517', red: '#E24B4A', magenta: '#D4537E' }
const TRACK = '#88878055'
const BAR_W = 140
const BAR_H = 6
const BAR_CELLS = 10
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const DAY_MS = 86_400_000

const clockTime = (d: Date) => {
  const h = d.getHours()
  return `${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

// Absolute local time, so it never goes stale between turns; the weekday only for a far-off 7-day reset
// ("next Thu" when that is today's weekday, so it can't read as today).
const resetText = (iso: string | undefined, now: number, weekday: boolean) => {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const far = weekday && d.getTime() - now > DAY_MS
  const day = DAYS[d.getDay()]!
  return ` · resets ${far ? (d.getDay() === new Date(now).getDay() ? `next ${day}` : day) : clockTime(d)}`
}

const NARROW_COLUMNS = 60
// The terminal Mochi: braille is 4 cells tall and 8 wide (2x4 pixels per cell), blocks is 8 tall and 16 wide (2 pixels per cell).
const ART_SIZE = { braille: { rows: 4, minColumns: 60 }, blocks: { rows: 8, minColumns: 70 } } as const // minColumns: meters + a label + Mochi
type ArtMode = 'braille' | 'blocks' | 'off'
/** The terminalArt and terminalArtStyle options: off when terminalArt is false, else blocks when the style says so, else braille. */
const artModeOf = (art: unknown, style: unknown): ArtMode =>
  art === false || art === 'false' ? 'off' : String(style ?? '').trim().toLowerCase() === 'blocks' ? 'blocks' : 'braille'
/** The coldAsk option: the question before a cold send is on unless it is false. */
const coldAskOf = (v: unknown): boolean => v !== false && v !== 'false'
const COLD_SEND = 'Send'
const COLD_HOLD = 'Edit first'
/** A span of ms as `45s`, `12m` or `2h 5m`. */
const spanText = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
}
const coldQuestion = (coldMs: number, tokens: number | undefined): string =>
  `The cache has been cold for ${spanText(coldMs)}.${tokens === undefined ? '' : ` This prompt resends ${fmtTokens(tokens)} tokens.`}`
const SUB_COLS = 10 // one subagent in the art band: the widest emoji (background, 9 columns) and a space
const ART_GONE_MS = 1000 // a band unrendered this long is gone: the animation timer stops (renders can lag a tick or two)
const ART_HOLD_MS = 120_000 // after this long in one state the art holds frame 0 and stops redrawing, until the state changes

type Meter = { label: string; pct: number; tone: Tone; text: string }

const meters = (u: BuddyUsage | null, now: number, narrow: boolean): Meter[] => {
  if (!u) return []
  const out: Meter[] = []
  const tokens = u.tokens
  if (tokens !== undefined) {
    const pct = u.percent ?? (u.window > 0 ? (tokens / u.window) * 100 : undefined)
    out.push({
      label: 'ctx',
      pct: pct ?? 0,
      tone: tokenColor(tokens),
      text: `${fmtTokens(tokens)}${pct === undefined ? '' : ` · ${Math.round(pct)}%`}`,
    })
  }
  for (const raw of u.limits ?? []) {
    // A window whose reset has passed is empty again, whatever was last read.
    const reset = raw.resetsAt ? Date.parse(raw.resetsAt) : NaN
    const l: BuddyLimit = Number.isFinite(reset) && reset <= now ? { kind: raw.kind, percentUsed: 0 } : raw
    const five = l.kind === 'five_hour'
    out.push({
      label: five ? '5h' : '7d',
      pct: l.percentUsed,
      tone: limitColor(l.percentUsed),
      text: `${Math.round(l.percentUsed)}%${narrow ? '' : resetText(l.resetsAt, now, !five)}`,
    })
  }
  return out
}

const clampPct = (p: number) => (Number.isFinite(p) ? Math.min(100, Math.max(0, p)) : 0)

const barSvg = (pct: number, tone: Tone) => {
  const w = clampPct(pct) > 0 ? Math.max(BAR_H, (BAR_W * clampPct(pct)) / 100) : 0
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${BAR_W} ${BAR_H}" width="${BAR_W}" height="${BAR_H}" style="background:transparent">` +
    `<rect width="${BAR_W}" height="${BAR_H}" rx="${BAR_H / 2}" fill="${TRACK}"/>` +
    (w > 0 ? `<rect width="${w.toFixed(1)}" height="${BAR_H}" rx="${BAR_H / 2}" fill="${HEX[tone]}"/>` : '') +
    '</svg>'
  )
}

// Eighth-block resolution: [lit, unlit].
const PARTIALS = ' ▏▎▍▌▋▊▉'
const blockBar = (pct: number): [string, string] => {
  const eighths = Math.round((clampPct(pct) / 100) * BAR_CELLS * 8)
  const full = Math.floor(eighths / 8)
  const part = eighths % 8
  return ['█'.repeat(full) + (part ? PARTIALS[part] : ''), '▏'.repeat(BAR_CELLS - full - (part ? 1 : 0))]
}

const trim = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

const CD_PREFIX = /^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&"']+)\s*(?:&&|;)\s*/
const WRAPPERS = new Set(['sudo', 'env', 'time', 'nohup', 'exec'])
// Program name only, never arguments, so secrets cannot leak.
const bashParse = (command: string): { prog: string; args: string[] } => {
  const none = { prog: '', args: [] }
  let c = command.split('\n')[0]!
  for (let prev = ''; prev !== c; ) {
    prev = c
    c = c.replace(CD_PREFIX, '')
  }
  // Bash splits on space and tab only; any other whitespace could split a value we'd misread.
  if (/[^\S \t]/.test(c)) return none
  const words = squash(c).split(' ')
  let i = 0
  while (i < words.length && (words[i]!.includes('=') || WRAPPERS.has(words[i]!))) i++
  // Only plain NAME=value words may come before the program; a quote, escape, substitution or
  // control operator could hide a spaced value or start another command, so show nothing.
  if (!words.slice(0, i).every(w => WRAPPERS.has(w) || /^[A-Za-z_][A-Za-z0-9_]*=[^\s"'\\`$(){};&|<>]*$/.test(w))) return none
  const word = words[i] ?? ''
  // A path-like word only: URLs, userinfo and flags never get through.
  const prog = /^[A-Za-z0-9._+~/-]+$/.test(word) ? word.split('/').pop()! : ''
  return /^[A-Za-z0-9][A-Za-z0-9._+-]{0,23}$/.test(prog) ? { prog, args: words.slice(i + 1) } : none
}
const bashDetail = (command: string) => bashParse(command).prog

const BASH_STATES: Record<string, BuddyState> = {}
const bashGroup = (st: BuddyState, progs: string) => progs.split(' ').forEach(p => (BASH_STATES[p] = st))
bashGroup('reading', 'cat head tail sed less more jq wc bat awk sort uniq diff xxd')
bashGroup('searching', 'grep egrep rg ag find fd ls tree locate which')
bashGroup('browsing', 'curl wget gh http')
const GIT_STATES: Record<string, BuddyState> = {
  status: 'searching', log: 'searching', grep: 'searching', 'ls-files': 'searching', branch: 'searching',
  diff: 'reading', show: 'reading', blame: 'reading',
}
// The state comes from the program (and the git subcommand), which are read but never displayed.
const bashState = (command: string): BuddyState => {
  const { prog, args } = bashParse(command)
  if (prog === 'git') {
    // -C <path> and -c <name=value> take a value before the subcommand.
    const sub = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-C' && args[i - 1] !== '-c')
    return GIT_STATES[sub ?? ''] ?? 'running'
  }
  return BASH_STATES[prog] ?? 'running'
}

// The desktop app's own housekeeping (task list, session, view, settings, ...): never the buddy's activity.
const HOUSEKEEPING = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskOutput', 'TaskStop'])
const isHousekeeping = (tool: string) => tool.startsWith('mcp__ccd_') || HOUSEKEEPING.has(tool)

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

// Tool args ride beside `tool` on the event; any shape we don't know yields no detail.
const detailFor = (tool: string, e: unknown): string | undefined => {
  const a = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>
  const str = (k: string) => (typeof a[k] === 'string' ? (a[k] as string).trim() : '')
  const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? ''
  let d = ''
  switch (tool) {
    case 'Read': case 'Edit': case 'Write': d = base(str('file_path')); break
    case 'NotebookEdit': d = base(str('notebook_path')); break
    case 'Bash': d = bashDetail(str('command')); break
    case 'Grep': d = squash(str('pattern')) && `"${trim(squash(str('pattern')), 20)}"`; break
    case 'Glob': d = trim(squash(str('pattern')), 24); break
    case 'WebFetch': d = hostOf(str('url')); break
    case 'WebSearch': d = trim(squash(str('query')), 24); break
    case 'Agent': case 'Task': d = trim(squash(str('description')), 28); break
  }
  return squash(d) || undefined
}

type CacheLine = { text: string; tone?: 'yellow' | 'red' }

// Null before any main response; the caller hides it while a main turn runs.
const cacheLine = (c: BuddyCache | null, now: number): CacheLine | null => {
  if (!c) return null
  const left = c.at + c.ttlMs - now
  if (left <= 0) return { text: 'cache cold', tone: 'red' }
  const secs = Math.floor(left / 1000)
  const text = left >= 600_000 ? `cache ${Math.floor(secs / 60)}m` : `cache ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
  return left < CACHE_WARN_MS ? { text, tone: 'yellow' } : { text }
}

const labelOf = (v: BuddyView) => (v.detail ? `${LABELS[v.main]} ${v.detail}` : LABELS[v.main])

const hash = (s: string) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7)

// Module-level timing only; what is drawn lives in the `view` atom.
let shown: BuddyState = 'idle'
let shownAt = 0
let pending: BuddyState | null = null
let pendingDetail: string | undefined
let pendTimer: Timer | null = null
let idleTimer: Timer | null = null
let isDemo = false
let inHelpers = false // main shows `working on N helpers` while background subs run; a reload resets it with the view
let inBg = false // main shows `running <task>` while background shells or monitors run; reset the same way
let helpersTick: Timer | null = null
let cacheTick: Timer | null = null
let cacheGen = 0 // bumped on every stop, so a callback of a cancelled tick cannot re-arm it
let cachePeriod = 0
let isBearer: boolean | null = null // whether the session is an OAuth (claude.ai) login; null until read, refreshed at session.start and logout
let limitsEpoch = 0 // bumped on logout: a measure in flight from before it must not write the old account's limits back
let pruned = false // stale stamps are pruned once per process (a hot reload resets it)
let mainRunning = false // between the main turn.start and turn.complete: the cache line is hidden
let pendingCold: string | null = null // the text of the cold-cache question while it is open: its AskUserQuestion call is not the model's
let coldAnsweredAt: number | null = null // the stamp (its `at`) of the cold episode the person was last asked about
let askedUser = false // the main turn put a question to the person: it ends in waiting, not done
const subTimers = new Map<string, Timer>()
let workedTurn = false // the main turn made a non-housekeeping tool call
let lastMainEnd = 0 // when this process's main turn last completed
// The terminal Mochi's animation: one timer at the state's frame rate, running only while the band draws art.
let artTimer: Timer | null = null
let artState: BuddyState | null = null
let artFrame = 0
let artSeen = false // set by every art render; a tick that finds it unset skips (a slow render), it does not advance
let artSeenAt = 0 // when the band last rendered art
let artSince = 0 // when the main state last changed
let artHeld = false // held at frame 0 after ART_HOLD_MS in one state

function stopArt() {
  artTimer?.cancel()
  artTimer = null
  artState = null
  artFrame = 0
  artHeld = false
}

// Synchronous on purpose (callers read the clock first): two renders racing can never leave two timers.
// Idle holds a still frame, so it has no timer.
function syncArt($: Api, state: BuddyState, now: number) {
  artSeen = true
  artSeenAt = now
  if (state === 'idle') return stopArt()
  if (artState !== state) {
    stopArt()
    artState = state
    artSince = now
  }
  if (artHeld || artTimer) return
  const me: Timer = (artTimer = $.clock.every(animOf(state).ms, async () => {
    const t = await $.clock.now()
    if (artTimer !== me) return // stopped or replaced while this tick waited for the clock
    if (t - artSeenAt >= ART_GONE_MS) {
      // The band is gone: stop, but keep the frame so a later restart continues from it.
      artTimer.cancel()
      artTimer = null
      return
    }
    if (t - artSince >= ART_HOLD_MS) {
      artTimer.cancel()
      artTimer = null
      artHeld = true
      artFrame = 0
      return void $.ui.invalidate('ui.render')
    }
    if (!artSeen) return
    artSeen = false
    artFrame++
    $.ui.invalidate('ui.render')
  }))
}

let floater: { n: number; until: number } | null = null
let floatTimer: Timer | null = null
const redTests = new Set<string>() // `<session id>|<command>` of test runs that failed and have not passed since

const withDetail = (v: BuddyView, st: BuddyState, detail?: string): BuddyView => {
  const { detail: _old, ...rest } = v
  return { ...rest, main: st, ...(detail && { detail }) }
}

async function apply($: Api, st: BuddyState, detail?: string) {
  pendTimer?.cancel()
  pendTimer = null
  pending = null
  pendingDetail = undefined
  shown = st
  shownAt = await $.clock.now()
  await update($, view, v => withDetail(v, st, detail))
}

async function setMain($: Api, st: BuddyState, o: { demo?: boolean; fromTimer?: boolean; force?: boolean; detail?: string; helpers?: boolean; bg?: boolean } = {}) {
  if (isDemo && !o.demo) return
  inHelpers = o.helpers === true
  inBg = o.bg === true
  if (inHelpers || inBg) helpersTick ??= $.clock.every(HELPERS_TICK_MS, () => void rescueHelpers($))
  else {
    helpersTick?.cancel()
    helpersTick = null
  }
  if (!o.fromTimer) {
    idleTimer?.cancel()
    idleTimer = null
  }
  if (st === shown) {
    pendTimer?.cancel()
    pendTimer = null
    pending = null
    pendingDetail = undefined
    // Same state, new subject (Read a, then Read b): no flicker, so no dwell.
    await update($, view, v => (v.detail === o.detail ? v : withDetail(v, st, o.detail)))
    return
  }
  const wait = shownAt + MIN_DWELL_MS - (await $.clock.now())
  if (o.force || wait <= 0) return apply($, st, o.detail)
  pending = st
  pendingDetail = o.detail
  pendTimer ??= $.clock.after(wait, () => {
    pendTimer = null
    if (pending !== null) void apply($, pending, pendingDetail)
  })
}

async function setSub($: Api, id: string, st: BuddyState) {
  const now = await $.clock.now()
  await update($, view, v => {
    if (v.subs.some(s => s.id === id)) return { ...v, subs: v.subs.map(s => (s.id === id ? { ...s, state: st, seen: now } : s)) }
    let subs = v.subs
    if (subs.length >= MAX_SUBS) {
      // Make room by evicting a finished sub; if every sub is still running, keep them and skip the newcomer.
      const doneAt = subs.findIndex(s => s.state === 'done')
      if (doneAt < 0) return v
      subs = subs.filter((_, i) => i !== doneAt)
    }
    return { ...v, subs: [...subs, { id, state: st, seen: now }] }
  })
}


async function resetLeftovers($: Api) {
  isDemo = false
  inHelpers = false
  inBg = false
  helpersTick?.cancel()
  helpersTick = null
  stopCacheTick()
  stopArt() // a reload keeps module state but not its timers
  mainRunning = false
  shown = 'idle'
  shownAt = 0
  await update($, view, v => ({ ...withDetail(v, 'idle'), demo: false, subs: v.subs.filter(s => s.id !== 'demo-sub') }))
}

const isStamp = (x: unknown): x is BuddyCache =>
  !!x && typeof x === 'object' && Number.isFinite((x as BuddyCache).at) && Number.isFinite((x as BuddyCache).ttlMs)

// Old or foreign stored shapes read as absent.
const readStamp = async ($: Api, sid: string): Promise<BuddyCache | null> => {
  const raw = await $.store.get(STAMP_PREFIX + sid)
  return isStamp(raw) ? { at: raw.at, ttlMs: raw.ttlMs } : null
}

// The stamp of the session the process is in now. The id changes on a /clear or a resume, so it is read every time.
async function currentCache($: Api): Promise<BuddyCache | null> {
  try {
    return await readStamp($, await $.session.id())
  } catch {
    return null
  }
}

// Deletes the expired stamps of other conversations (and the oldest ones past MAX_STAMPS); never the current id.
async function pruneStamps($: Api, sid: string, now: number) {
  const keys = (await $.store.keys()).filter(k => k.startsWith(STAMP_PREFIX) && k !== STAMP_PREFIX + sid)
  const live: { k: string; at: number }[] = []
  for (const k of keys) {
    const st = await readStamp($, k.slice(STAMP_PREFIX.length))
    if (!st || st.at + st.ttlMs <= now) await $.store.delete(k)
    else live.push({ k, at: st.at })
  }
  live.sort((x, y) => x.at - y.at)
  for (const { k } of live.slice(0, Math.max(0, live.length + 1 - MAX_STAMPS))) await $.store.delete(k)
}

async function stampCache($: Api, at: number, ttlMs: number) {
  const sid = await $.session.id()
  await $.store.set(STAMP_PREFIX + sid, { at, ttlMs })
  if (!pruned) {
    pruned = true
    await safe(async () => {
      if ((await $.store.get(OLD_STAMPS_KEY)) !== undefined) await $.store.delete(OLD_STAMPS_KEY)
      await pruneStamps($, sid, await $.clock.now())
    })
  }
  $.ui.invalidate('ui.render')
  await syncCacheTick($)
}

function stopCacheTick() {
  cacheGen++
  cacheTick?.cancel()
  cacheTick = null
  cachePeriod = 0
}

// /compact and /model start a cold cache under the same session id: hide the line until the next response.
// (A /clear or a resume runs under another id, which has no stamp yet.)
async function forgetCache($: Api) {
  stopCacheTick()
  await $.store.delete(STAMP_PREFIX + (await $.session.id()))
  $.ui.invalidate('ui.render')
}

// Redraws while the cache is warm (every 5 s in the last 10 minutes, every minute before); stops once it is cold.
// Drawing hides the line during a turn, so ticks that fire then are harmless.
async function syncCacheTick($: Api) {
  const c = await currentCache($)
  const left = c ? c.at + c.ttlMs - (await $.clock.now()) : 0
  if (left <= 0) return stopCacheTick()
  const period = left > CACHE_FINE_MS ? CACHE_COARSE_TICK_MS : CACHE_TICK_MS
  if (cacheTick && cachePeriod === period) return
  cacheTick?.cancel()
  const gen = ++cacheGen
  cachePeriod = period
  cacheTick = $.clock.every(period, () => {
    if (gen !== cacheGen) return
    $.ui.invalidate('ui.render')
    void safe(() => syncCacheTick($))
  })
}

// Only the two windows the band shows, in a fixed order.
const limitsOf = (rl: unknown): BuddyLimit[] => {
  const list = Array.isArray(rl) ? (rl as Partial<BuddyLimit>[]) : []
  const out: BuddyLimit[] = []
  for (const kind of ['five_hour', 'seven_day'] as const) {
    const l = list.find(x => x?.kind === kind)
    if (l && typeof l.percentUsed === 'number' && Number.isFinite(l.percentUsed)) {
      out.push({ kind, percentUsed: l.percentUsed, ...(typeof l.resetsAt === 'string' && { resetsAt: l.resetsAt }) })
    }
  }
  return out
}

// Whether the login is OAuth (`bearer`); an api-key login, no login or any error reads as false. (`identity()` is
// refused to a mod the organization did not install, so `authorize()` is the check.)
async function refreshAuth($: Api) {
  try {
    isBearer = (await $.session.authorize())?.kind === 'bearer'
  } catch {
    isBearer = false
  }
}

// An empty reading (off a subscription, or before the first one) never replaces a known one: per window kind, a
// live reading wins and updates the store, and a missing one falls back to the last stored. The fallback applies only
// on an OAuth (claude.ai) login (any error reads as no fallback) and skips a stored window with no reset time (it could never expire).
async function mergeLimits($: Api, rateLimits: unknown): Promise<BuddyLimit[]> {
  const live = limitsOf(rateLimits)
  const epoch = limitsEpoch
  let stored: BuddyLimit[] = []
  let canFallBack = false
  try {
    // Live limits on a non-OAuth reading mean a /login switched it mid-process: read the login again.
    if (isBearer === null || (isBearer === false && live.length > 0)) await refreshAuth($)
    canFallBack = isBearer === true
    if (canFallBack) stored = limitsOf(await $.store.get(LIMITS_KEY))
  } catch {
    canFallBack = false
    stored = []
  }
  if (epoch !== limitsEpoch) return live // a logout landed meanwhile: never show the old account's stored limits
  const fallback = stored.filter(l => l.resetsAt !== undefined)
  const merged = limitsOf([...live, ...fallback]) // limitsOf takes the first of each kind: live first
  if (canFallBack && epoch === limitsEpoch && live.length > 0 && JSON.stringify(merged) !== JSON.stringify(stored)) {
    await safe(() => $.store.set(LIMITS_KEY, merged))
  }
  return merged
}

// Writes only when the reading changed.
async function setUsage($: Api, ctx: Omit<BuddyUsage, 'limits'> & { limits?: BuddyLimit[] }, rateLimits: unknown) {
  const next: BuddyUsage = {
    window: ctx.window,
    ...(ctx.tokens !== undefined && { tokens: ctx.tokens }),
    ...(ctx.percent !== undefined && { percent: ctx.percent }),
    limits: await mergeLimits($, rateLimits),
  }
  await update($, usage, cur =>
    cur &&
    cur.tokens === next.tokens &&
    cur.window === next.window &&
    cur.percent === next.percent &&
    JSON.stringify(cur.limits) === JSON.stringify(next.limits)
      ? cur
      : next,
  )
}

// Re-reads the live reading; a tokens-less one drops the stored tokens.
// An auto-compaction mid-turn goes back to thinking, not idle; a /compact between turns goes idle.
async function afterCompact($: Api) {
  if (mainRunning) await setMain($, 'thinking')
  else await toIdle($)
}

async function seedUsage($: Api) {
  const live = await $.session.usage()
  await setUsage($, live.context, live.rateLimits)
}

// Drop subs that finished or went quiet, e.g. a drop timer lost to a hot reload.
async function pruneSubs($: Api) {
  const now = await $.clock.now()
  await update($, view, v => {
    const subs = v.subs.filter(s => s.state !== 'done' && now - s.seen <= STALE_SUB_MS)
    return subs.length === v.subs.length ? v : { ...v, subs }
  })
}

// Drop tasks past their deadline (a monitor's own timeout, else 8 hours): their end was lost.
// A task stored before deadlines existed has none and gets the 8 hour net.
async function pruneTasks($: Api) {
  const now = await $.clock.now()
  await update($, tasks, t => {
    const live = t.filter(x => now <= (x.deadline ?? x.startedAt + STALE_TASK_MS))
    return live.length === t.length ? t : live
  })
}

async function addTask($: Api, task: BuddyTask) {
  await update($, tasks, t => [...t.filter(x => x.id !== task.id), task].slice(-MAX_TASKS))
  await safe(() => syncHelpers($))
}

// Removes the tasks the test names; a no-op write is skipped. `sync: false` leaves the state alone (the caller sets it).
async function dropTasks($: Api, gone: (t: BuddyTask) => boolean, sync = true) {
  await update($, tasks, t => (t.some(gone) ? t.filter(x => !gone(x)) : t))
  if (sync) await safe(() => syncHelpers($))
}

const TERMINAL = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'timeout', 'timed_out'])

// The envelope's own header tags, read from its start up to the first other tag (`<summary>`, `<event>`, `<result>`...),
// so a `<status>` echoed inside an event's output never counts.
const HEADER_TAG = /^\s*<(task-id|tool-use-id|output-file|status)>\s*([^<]*?)\s*<\/\1>/
const headerOf = (chunk: string): Record<string, string> => {
  const h: Record<string, string> = {}
  for (let rest = chunk, m = HEADER_TAG.exec(rest); m; m = HEADER_TAG.exec(rest)) {
    h[m[1]!] ??= m[2]!
    rest = rest.slice(m[0].length)
  }
  return h
}

// The ended tasks a notification names: the `<task-id>` and `<status>` of each `<task-notification>` envelope.
const endedIn = (text: string): string[] =>
  text.split('<task-notification>').flatMap(chunk => {
    const h = headerOf(chunk)
    const id = h['task-id']
    const status = h.status?.toLowerCase()
    return id && status && TERMINAL.has(status) ? [id] : []
  })

// What a started task is called: a shell by its program name only, a monitor by its short description.
const taskLabel = (kind: BuddyTask['kind'], e: unknown): string => {
  const a = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>
  if (kind === 'shell') return typeof a.command === 'string' ? bashDetail(a.command.trim()) || 'shell' : 'shell'
  return typeof a.description === 'string' ? trim(squash(a.description), 24) || 'monitor' : 'monitor'
}

// A Bash call that went to the background (run_in_background or ctrl+B) or a Monitor: a task outliving the call.
async function onTaskStart($: Api, e: { tool: string; agentId?: string }, result: unknown) {
  const r = (result as { result?: unknown; isError?: unknown } | undefined)
  if (!r || typeof r !== 'object' || r.isError || !r.result || typeof r.result !== 'object') return
  const out = r.result as { backgroundTaskId?: unknown; taskId?: unknown; backgroundEndsWithFinalResponse?: unknown; timeoutMs?: unknown; persistent?: unknown }
  const kind = e.tool === 'Monitor' ? 'monitor' : e.tool === 'Bash' ? 'shell' : null
  const id = kind === 'monitor' ? out.taskId : kind === 'shell' ? out.backgroundTaskId : undefined
  if (!kind || typeof id !== 'string' || !id) return
  if (kind === 'shell' && out.backgroundEndsWithFinalResponse) return // ended with its caller's last reply: no notification can follow
  const startedAt = await $.clock.now()
  const own = kind === 'monitor' && out.persistent !== true && typeof out.timeoutMs === 'number' && out.timeoutMs > 0
  const deadline = startedAt + (own ? (out.timeoutMs as number) + TASK_SLACK_MS : STALE_TASK_MS)
  await addTask($, { id, kind, label: taskLabel(kind, e), startedAt, deadline, ...(e.agentId ? { agentId: e.agentId } : {}) })
}

// Leveling: awards XP, and shows a short "+N" beside the buddy for the sources that ask for one.
async function earn($: Api, srcs: Src[]) {
  const { shown } = await award($, srcs)
  if (shown > 0) {
    const now = await $.clock.now()
    floater = { n: (floater && floater.until > now ? floater.n : 0) + shown, until: now + FLOAT_MS }
    floatTimer?.cancel()
    floatTimer = $.clock.after(FLOAT_MS, () => {
      floater = null
      $.ui.invalidate('ui.render')
    })
  }
  $.ui.invalidate('ui.render')
}

const floatText = (now: number) => (floater && now < floater.until ? `+${floater.n}` : '')

// What the main buddy wears, and the month's reading it comes from (read again when the month turns).
async function xpNow($: Api): Promise<{ look: BuddyLook } | null> {
  try {
    const now = await $.clock.now()
    const st = await freshXp($, now)
    if (!st) return null
    return { look: { level: levelOf(st.total), month: new Date(now).getMonth() } }
  } catch {
    return null
  }
}

// A commit, a pull request or a red-to-green test run on the main thread.
async function onBash($: Api, e: unknown, result: unknown) {
  const cmd = (e as { command?: unknown }).command
  if (typeof cmd !== 'string' || (e as { run_in_background?: unknown }).run_in_background === true) return
  const r = result as { isError?: unknown; text?: unknown; deny?: unknown } | undefined
  // A call a hook refused never ran: no commit, PR or test outcome to score.
  if (!r || typeof r !== 'object' || 'deny' in r) return
  const failed = !!r?.isError
  const text = typeof r?.text === 'string' ? r.text : undefined
  if (!failed && isPrCreate(cmd) && prOutput(text)) await earn($, ['pr'])
  else if (!failed && isCommit(cmd) && commitOutput(text, cmd)) await earn($, ['commit', 'firstCommit'])
  if (isTestCmd(cmd)) {
    const key = `${await $.session.id()}|${squash(cmd)}`
    if (failed) {
      if (redTests.size >= MAX_RED) redTests.delete(redTests.values().next().value!)
      redTests.add(key)
    } else if (redTests.delete(key)) await earn($, ['green'])
  }
}

async function setDemo($: Api, on: boolean) {
  isDemo = on
  await update($, view, v => ({ ...v, demo: on }))
}

const activeSubs = (v: BuddyView) => v.subs.filter(s => s.state !== 'done').length
const helpersDetail = (n: number) => `on ${n} helper${n === 1 ? '' : 's'}`

// What main says while background shells or monitors run: one task by its label, several by count.
const bgDetail = (t: BuddyTask[]) => (t.length === 1 ? t[0]!.label : `${t.length} tasks`)

// Main goes idle, unless background subs are still working (they come first) or background tasks are still running.
async function toIdle($: Api, fromTimer = false) {
  await safe(() => pruneSubs($))
  await safe(() => pruneTasks($))
  const n = isDemo ? 0 : activeSubs(await read($, view))
  if (n > 0) return setMain($, 'working', { fromTimer, helpers: true, detail: helpersDetail(n) })
  const t = isDemo ? [] : await read($, tasks)
  if (t.length > 0) return setMain($, 'background', { fromTimer, bg: true, detail: bgDetail(t) })
  return setMain($, 'idle', { fromTimer })
}

// After the active subs or background tasks change: enter the helpers or background state, keep its count, or end it.
async function syncHelpers($: Api) {
  if (isDemo) return
  const v = await read($, view)
  const n = activeSubs(v)
  if (n > 0) {
    if (inHelpers || inBg || (pending ?? shown) === 'idle') await setMain($, 'working', { helpers: true, detail: helpersDetail(n) })
    return
  }
  const t = await read($, tasks)
  if (t.length > 0) {
    if (inHelpers || inBg || (pending ?? shown) === 'idle') await setMain($, 'background', { bg: true, detail: bgDetail(t) })
  } else if (inHelpers) {
    await setMain($, 'done')
    idleTimer = $.clock.after(DONE_TO_IDLE_MS, () => void toIdle($, true))
  } else if (inBg) await setMain($, 'idle')
}

// A sub whose turn.complete was lost never ends the helpers state by itself; nor a task whose end was never seen.
async function rescueHelpers($: Api) {
  await safe(() => pruneSubs($))
  await safe(() => pruneTasks($))
  await safe(() => syncHelpers($))
}

async function dropSub($: Api, id: string) {
  subTimers.get(id)?.cancel()
  subTimers.delete(id)
  await update($, view, v => ({ ...v, subs: v.subs.filter(s => s.id !== id) }))
}

// The reply to a bare /buddy: level, today's XP with the next reward, and the golden months.
async function xpReply($: Api): Promise<string> {
  try {
    const now = await $.clock.now()
    const st = await refreshXp($, now)
    return xpSummary(st, new Date(now).getMonth())
  } catch {
    return "XP isn't available right now."
  }
}

async function demoStep($: Api, i: number): Promise<void> {
  const st = DEMO_STATES[i]
  if (st === undefined) {
    await safe(() => setDemo($, false)) // first, so the demo flag is clear when the updates below land
    await safe(() => dropSub($, 'demo-sub'))
    await safe(() => toIdle($))
    $.ui.toast('buddy demo finished')
    return
  }
  await setMain($, st, { demo: true, force: true })
  if (st === 'spawning') await setSub($, 'demo-sub', 'running')
  if (st === 'waiting') await dropSub($, 'demo-sub')
  $.ui.toast(`buddy: ${st}`, { timeoutMs: DEMO_STEP_MS })
  $.clock.after(DEMO_STEP_MS, () => void demoStep($, i + 1))
}

// The mod only observes: a failure in its own bookkeeping never reaches the session.
async function safe(fn: () => Promise<unknown>) {
  try {
    await fn()
  } catch {
    // ignore
  }
}

export const register: Register = (on, options) => {
  const minutes = Number(options.cacheTtlMinutes)
  const artMode = artModeOf(options.terminalArt, options.terminalArtStyle)
  const coldAsk = coldAskOf(options.coldAsk)
  const ttlMs = (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_TTL_MIN) * 60_000


  on('session.start', async ($, e, next) => {
    await safe(() => $.command.register({ name: 'buddy-demo', description: 'Cycle the buddy through every animation' }))
    await safe(() => $.command.register({ name: 'buddy', description: "Show your buddy's level and XP" }))
    // A reload runs this again with the stored view but fresh timers: clear leftover demo state.
    await safe(() => resetLeftovers($))
    await refreshAuth($)
    await safe(() => rescueHelpers($))
    await safe(() => seedUsage($))
    await safe(() => syncCacheTick($))
    await safe(() => refreshXp($))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.measure', async ($, e, next) => {
    await safe(() => setUsage($, e.context, e.rateLimits))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    // First, so a held prompt leaves the buddy as it was. Any surface. A typed prompt arrives from the composer, or from
    // an SDK host (the desktop app) with a surface attached to answer; a plain -p run has none, and bridge and the rest never ask.
    const typedHere = coldAsk && (e.origin?.kind === 'composer' || e.origin?.kind === 'sdk') && !e.command && !e.isMeta
    // A prompt behind an open question waits for the answer, so prompts cannot reorder.
    // Only in the terminal, where the dialog has focus; an SDK host's question may never settle, so its prompts go on.
    const freshTurn = e.turnId === undefined && !mainRunning
    if (typedHere && freshTurn && pendingCold !== null && e.origin.kind === 'composer') {
      return { drop: 'Answer the cold-cache question first. Press ↑ to get the prompt back.' }
    }
    if (typedHere && freshTurn && pendingCold === null) {
      const c = await currentCache($)
      const now = await $.clock.now()
      if (
        c && now >= c.at + c.ttlMs && coldAnsweredAt !== c.at &&
        (e.origin.kind === 'composer' || (await $.session.surfaces().catch(() => [] as const)).length > 0)
      ) {
        const tokens = (await $.session.usage().catch(() => null))?.context.tokens
        const question = coldQuestion(now - (c.at + c.ttlMs), tokens)
        coldAnsweredAt = c.at
        pendingCold = question
        // A rejection cannot be told from "cannot ask here": the terminal holds, an SDK host (the desktop app) sends.
        const answer = await $.ui
          .ask(question, { options: [COLD_SEND, COLD_HOLD], header: 'Cold cache' })
          .catch(() => (e.origin.kind === 'sdk' ? COLD_SEND : COLD_HOLD))
          .finally(() => { pendingCold = null })
        if (answer !== COLD_SEND) {
          return { drop: e.origin.kind === 'sdk' ? 'Held so you can edit it.' : 'Held so you can edit. Press ↑ to get the prompt back.' }
        }
      }
    }
    askedUser = false
    if (!mainRunning) workedTurn = false // a prompt queued mid-turn keeps the running turn's work
    await safe(() => pruneSubs($))
    await safe(() => seedUsage($)) // the percent can go stale after /model
    await safe(() => setMain($, 'thinking'))
    // A background task's notification names the ended tasks; a monitor's per-event ones name none.
    // After thinking is set, so the drop finds us out of the background state and does not flash idle.
    if (e.origin?.kind === 'task-notification') {
      const ended = new Set(endedIn(e.text))
      if (ended.size) await safe(() => dropTasks($, t => ended.has(t.id)))
    }
    // XP work does not hold the prompt back; it is serialized through the award queue and invalidates the UI itself.
    if (!e.command) {
      const text = e.text
      void safe(async () => {
        const srcs: Src[] = []
        if (isThanks(text)) srcs.push('thanks')
        const c = await currentCache($)
        const now = await $.clock.now()
        if (c && now < c.at + c.ttlMs && now - Math.max(c.at, lastMainEnd) >= RETURN_IDLE_MS) srcs.push('back')
        if (srcs.length) await earn($, srcs)
        else {
          await refreshXp($)
          $.ui.invalidate('ui.render')
        }
      })
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // A background subagent's task notification is delivered to the subagent, not through prompt.submit.
  on('session.receive', async ($, e, next) => {
    if (e.origin.kind === 'task-notification') {
      const ended = new Set(endedIn(e.text))
      // Mid-turn, or on main's own delivery (its prompt.submit follows and sets thinking), the state is left alone.
      if (ended.size) await safe(() => dropTasks($, t => ended.has(t.id), !mainRunning && !!e.agentId))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    if (pendingCold !== null && !e.agentId && e.tool === 'AskUserQuestion') {
      // Only the cold-cache question itself passes untouched; the model's own question still sets waiting.
      const q = (e as { questions?: { question?: unknown; header?: unknown }[] }).questions?.[0]
      if (q?.header === 'Cold cache' && q.question === pendingCold) return next(e)
    }
    if (e.tool === 'TaskStop') {
      // Stopping a task ends it, whichever thread asked; a refused call stopped nothing.
      const a = e as { task_id?: unknown; shell_id?: unknown }
      const given = typeof a.task_id === 'string' && a.task_id ? a.task_id : typeof a.shell_id === 'string' ? a.shell_id : ''
      // Read the agents before the stop: the stopped one may leave the list afterwards.
      let agents: { id: string; name?: string; parentId?: string }[] = []
      try {
        const l = await $.agent.list()
        if (Array.isArray(l)) agents = l
      } catch {
        // fall back to the id as given
      }
      const r = await next(e)
      if (!(r && 'deny' in r && r.deny)) {
        // The stop may have been addressed by a name: prefer the id the result resolved, then the agent list.
        const res = (r as { result?: { task_id?: unknown } } | undefined)?.result
        const resolved = res && typeof res === 'object' && typeof res.task_id === 'string' && res.task_id ? res.task_id : ''
        const stopped = resolved || agents.find(g => g.id !== given && g.name === given && !agents.some(o => o.id === given))?.id || given
        if (stopped) {
          // A child agent is stopped with its parent: take every agent whose parentId chain reaches the stopped one.
          const set = new Set<string>([stopped])
          for (let grew = true; grew; ) {
            grew = false
            for (const g of agents) if (g.parentId && set.has(g.parentId) && !set.has(g.id)) set.add(g.id), (grew = true)
          }
          await safe(() => dropTasks($, t => t.id === stopped || t.id === given || (!!t.agentId && set.has(t.agentId))))
        }
      }
      return r
    }
    if (isHousekeeping(e.tool)) {
      const ask = (e as { ask?: unknown }).ask
      if (!e.agentId && e.tool === 'mcp__ccd_turn__wrap_up') askedUser = typeof ask === 'string' && !!ask.trim()
      return next(e)
    }
    const st = stateForTool(e.tool, e)
    const id = e.agentId
    if (!id) {
      askedUser = false // more work after the ask: the turn no longer ends on it
      workedTurn = true
    }
    if (id) subTimers.get(id)?.cancel()
    await safe(() => (id ? setSub($, id, st) : setMain($, st, { detail: detailFor(e.tool, e) })))
    if (id) await safe(() => syncHelpers($))
    const result = await next(e)
    if (result && 'isError' in result && result.isError) {
      if (id) await safe(() => setSub($, id, 'error'))
      else await safe(() => setMain($, 'error'))
    }
    if (!id && e.tool === 'Bash') await safe(() => onBash($, e, result))
    if (e.tool === 'Bash' || e.tool === 'Monitor') await safe(() => onTaskStart($, e, result))
    return result
  }).catch(($, e, next) => next(e))

  // Every main-thread API response refreshes the cache, the final reply too; a subagent has its own cache.
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) {
      mainRunning = true
      $.ui.invalidate('ui.render')
    } else {
      // A subagent's first turn; a resumed one must not be dropped by its old timer.
      const id = e.agentId
      subTimers.get(id)?.cancel()
      subTimers.delete(id)
      await safe(() => setSub($, id, 'working'))
      await safe(() => syncHelpers($))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // The request start is when the provider refreshes the cache, so that is the stamp.
  on('turn.step', async function* ($, e, next) {
    const t = await $.clock.now()
    const r = yield* next(e)
    if (!e.agentId && r?.usage) await safe(() => stampCache($, t, ttlMs))
    return r
  })

  on('turn.complete', async ($, e, next) => {
    let worked = false
    if (e.agentId) {
      const id = e.agentId
      await safe(() => setSub($, id, 'done'))
      await safe(() => syncHelpers($))
      subTimers.get(id)?.cancel()
      subTimers.set(id, $.clock.after(DONE_TO_IDLE_MS, () => void dropSub($, id)))
    } else {
      const asked = askedUser || (e.reason === 'answer' && typeof e.answer === 'string' && e.answer.trim().endsWith('?'))
      askedUser = false
      lastMainEnd = await $.clock.now()
      worked = workedTurn
      workedTurn = false
      await safe(() => pruneSubs($))
      mainRunning = false
      $.ui.invalidate('ui.render')
      await safe(() => syncCacheTick($))
      if (asked) await safe(() => setMain($, 'waiting'))
      else {
        await safe(() => setMain($, 'done'))
        idleTimer = $.clock.after(DONE_TO_IDLE_MS, () => void toIdle($, true))
      }
      // After the visible state has changed, so the store never holds up "done".
      if (worked) await safe(() => earn($, ['turn', 'firstTurn']))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Compaction: compacting while it runs, then idle, a fresh reading and a forgotten cache line (session.start does not fire after it).
  on('session.compact', async ($, e, next) => {
    if (e.agentId || e.trigger === 'precompute') return next(e)
    await safe(() => setMain($, 'compacting'))
    let result
    try {
      result = await next(e)
    } catch (err) {
      await safe(() => afterCompact($))
      throw err
    }
    if (result && 'skip' in result && result.skip !== undefined) await safe(() => afterCompact($))
    else {
      await safe(() => afterCompact($))
      await safe(() => seedUsage($))
      await safe(() => forgetCache($))
    }
    return result
  }).catch(($, e, next) => next(e)) // replay-safe: never runs the compaction a second time

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      await safe(() => dropTasks($, () => true)) // another conversation: its tasks are not ours to show
      // usage() still reads the ending conversation here (an in-session /resume gets no session.start after it): drop its context, keep the limits; the next measure refills it.
      // The cache line needs no forgetting: stamps are keyed by session id. But no session.start follows, so once the id
      // has switched, re-sync the tick: the new conversation may hold a warm stamp (a resume) the old tick never drew.
      await safe(() => update($, usage, u => u && { ...u, tokens: undefined, percent: undefined }))
      $.clock.after(0, () => void safe(() => syncCacheTick($)))
    }
    if (e.reason === 'logout') {
      limitsEpoch++
      await safe(() => $.store.delete(LIMITS_KEY))
      isBearer = null // re-read lazily: the credential may not be gone yet, and a new login may follow
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // The Stop input lists the work still in flight: a resync, for when a task's end was missed.
  on('classic.Stop', async ($, e, next) => {
    const live = (e as { background_tasks?: { id?: unknown }[] }).background_tasks
    if (Array.isArray(live)) {
      const ids = new Set(live.map(x => x?.id))
      await safe(() => dropTasks($, t => !ids.has(t.id)))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('classic.PermissionRequest', async ($, e, next) => {
    const aid = e.agent_id
    if (aid) {
      await safe(() => setSub($, aid, 'waiting'))
      await safe(() => syncHelpers($))
    } else await safe(() => setMain($, 'waiting'))
    return next(e)
  }).catch(($, e, next) => next(e))
  // /model changes the window, so the percent, and starts a cold cache.
  on('classic.PostModelSwitch', async ($, e, next) => {
    await safe(() => seedUsage($))
    await safe(() => forgetCache($))
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'buddy' }, async $ => ({ text: await xpReply($) })).catch(() => ({
    text: "/buddy didn't work right now.",
  }))

  on('command.run', { command: 'buddy-demo' }, async $ => {
    if (isDemo) return { text: 'The buddy demo is already running.' }
    await safe(() => setDemo($, true))
    await demoStep($, 0)
    return { text: `Cycling ${DEMO_STATES.length} buddy states, ${DEMO_STEP_MS / 1000}s each. Watch above the prompt.` }
  }).catch(() => ({ text: '' }))

  // The band above the prompt is the buddy's home: bare, no frame, no background, no isInteractive.
  // Stacked meters (context, 5-hour, 7-day) sit on the left and the buddy on the right. It is up whenever a meter has data;
  // before one, only while something is happening (main busy, demo or an active sub).
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const v = await read($, view)
    const u = await read($, usage)
    const c = await currentCache($)
    const term = e.surface === 'terminal' // only the terminal draws the art, so only it starts or stops the animation
    if (e.props.hasSurvey) return term && stopArt(), next(e)
    const narrow = (e.props.bodyColumns ?? Infinity) < NARROW_COLUMNS
    let rows = meters(u, await $.clock.now(), narrow)
    if (e.props.maxRows !== undefined && e.props.maxRows < 3) rows = rows.slice(0, Math.max(0, e.props.maxRows))
    // A finished sub alone doesn't keep it up (its drop timer can be lost to a hot reload).
    const busy = v.main !== 'idle' || v.demo || v.subs.some(s => s.state !== 'done')
    if (rows.length === 0 && !busy) return term && stopArt(), next(e)
    const label = labelOf(v)
    const look = (await xpNow($))?.look
    const bonus = floatText(await $.clock.now())
    const line = e.props.isWorking || mainRunning ? null : cacheLine(c, await $.clock.now())
    const inline = line !== null && rows.length < 2 // the terminal never grows a row: it joins the label row
    const size = artMode === 'off' ? null : ART_SIZE[artMode]
    const art = term && size !== null && (e.props.maxRows ?? Infinity) >= size.rows &&
      (e.props.bodyColumns ?? Infinity) >= size.minColumns + SUB_COLS * v.subs.length
    if (term && !art) stopArt()
    if (art) {
      const { Box, Text } = $.ui.resolve(e)
      syncArt($, v.main, await $.clock.now())
      const cells = (artMode === 'blocks' ? buddyCells : buddyBraille)(v.main, 0, look, v.main === 'idle' ? 0 : artFrame)
      return (
        // Braille Mochi's body fills the lower three of its four rows (the top row holds only a hat or a prop), so the
        // meters and the label sit on the bottom to line up with it.
        <Box flexDirection="row" justifyContent="space-between" width="100%" {...(artMode === 'braille' && { alignItems: 'flex-end' as const })}>
          <Box flexDirection="column" flexShrink={0}>
            {rows.map(m => {
              const [lit, rest] = blockBar(m.pct)
              return (
                <Box key={`meter-${m.label}`} flexDirection="row">
                  <Text dimColor>{`${m.label.padEnd(3)} `}</Text>
                  <Text color={m.tone}>{lit}</Text>
                  <Text dimColor>{rest}</Text>
                  <Text dimColor wrap="truncate-end">{` ${m.text}`}</Text>
                </Box>
              )
            })}
          </Box>
          <Box flexDirection="row" alignItems="flex-end">
            {v.subs.map(s => (
              <Text key={`sub-${s.id}`} dimColor>{`${EMOJI[s.state]} `}</Text>
            ))}
            <Box flexDirection="column" alignItems="flex-end" marginRight={1}>
              <Box flexDirection="row">
                <Text wrap="truncate-end">{label}</Text>
                {bonus && <Text color="green">{` ${bonus}`}</Text>}
              </Box>
              {line && <Text key="cache" dimColor={!line.tone} color={line.tone}>{line.text}</Text>}
            </Box>
            <Box key="mochi" flexDirection="column" flexShrink={0}>
              {cells.map((r, y) => (
                <Box key={`art-${y}`} flexDirection="row">
                  {r.map((c, x) => (
                    <Text key={`c-${x}`} {...(c.fg && { color: c.fg })} {...(c.bg && { backgroundColor: c.bg })}>{c.text}</Text>
                  ))}
                </Box>
              ))}
            </Box>
          </Box>
        </Box>
      )
    }
    if (e.surface === 'terminal') {
      const { Box, Text } = $.ui.resolve(e)
      return (
        <Box flexDirection="row" justifyContent="space-between" width="100%">
          <Box flexDirection="column" flexShrink={0}>
            {rows.map(m => {
              const [lit, rest] = blockBar(m.pct)
              return (
                <Box key={`meter-${m.label}`} flexDirection="row">
                  <Text dimColor>{`${m.label.padEnd(3)} `}</Text>
                  <Text color={m.tone}>{lit}</Text>
                  <Text dimColor>{rest}</Text>
                  <Text dimColor wrap="truncate-end">{` ${m.text}`}</Text>
                </Box>
              )
            })}
          </Box>
          <Box flexDirection="row">
            {v.subs.map(s => (
              <Text key={`sub-${s.id}`} dimColor>{`${EMOJI[s.state]} `}</Text>
            ))}
            <Box flexDirection="column" alignItems="flex-end">
              <Box flexDirection="row">
                <Text wrap="truncate-end">{`${EMOJI[v.main]} ${label}`}</Text>
                {bonus && <Text color="green">{` ${bonus}`}</Text>}
                {line && inline && (
                  <Box flexShrink={0}>
                    <Text dimColor>{' · '}</Text>
                    <Text key="cache" dimColor={!line.tone} color={line.tone}>{line.text}</Text>
                  </Box>
                )}
              </Box>
              {line && !inline && <Text key="cache" dimColor={!line.tone} color={line.tone}>{line.text}</Text>}
            </Box>
          </Box>
        </Box>
      )
    }
    const { Box, Text, Svg } = $.ui.resolve(e)
    return (
      <Box flexDirection="row" justifyContent="space-between" alignItems="center" width="100%">
        <Box flexDirection="column" flexShrink={0}>
          {rows.map(m => (
            <Box key={`meter-${m.label}`} flexDirection="row" alignItems="center">
              <Box width={4}>
                <Text dimColor>{m.label}</Text>
              </Box>
              <Svg source={barSvg(m.pct, m.tone)} alt={`${m.label} ${m.text}`} width={BAR_W} height={BAR_H} />
              <Text dimColor wrap="truncate-end">{` ${m.text}`}</Text>
            </Box>
          ))}
        </Box>
        <Box flexDirection="row" alignItems="center">
          {v.subs.map(s => (
            <Svg
              key={`sub-${s.id}`}
              source={buddySvg(s.state, 1 + (hash(s.id) % 4), BAND_SUB_PX)}
              alt={`subagent buddy, ${LABELS[s.state]}`}
              width={BAND_SUB_PX}
              height={BAND_SUB_PX}
            />
          ))}
          <Box flexDirection="column" alignItems="flex-end">
            <Box flexDirection="row">
              <Text dimColor wrap="truncate-end">{` ${label} `}</Text>
              {bonus && <Text color="green">{`${bonus} `}</Text>}
            </Box>
            {line && <Text key="cache" dimColor={!line.tone} color={line.tone}>{`${line.text} `}</Text>}
          </Box>
          <Svg
            key="main"
            source={buddySvg(v.main, 0, BAND_MAIN_PX, look)}
            alt={`buddy, ${LABELS[v.main]}`}
            width={BAND_MAIN_PX}
            height={BAND_MAIN_PX}
          />
        </Box>
      </Box>
    )
  }).catch(($, e, next) => next(e))
}
