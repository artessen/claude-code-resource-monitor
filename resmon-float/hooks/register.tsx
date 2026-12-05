import { atom, read, update } from 'claude-code'
import type { BoxProps, ButtonProps, ElementConstructor, EngineInterface, Register, RenderChildren, TextProps, Timer } from 'claude-code'

import type { ResmonConfig, ResmonKind, ResmonMetric } from '../types'
import { LEVEL_COLOR, TEMP_DANGER, TEMP_WARN, report, warningKey, warningNote, warnings } from './report'
import type { Level, Raw } from './report'
import { FrameReader, lines, macArgv, toRaw, windowsArgv } from './sampler'
import { cpuLoad, diskRate, diskSize, memSize, netRate, temp } from './units'
import type { Frame } from './sampler'

const PANE = 'resmon-float-settings'
const TOOL_NAME = 'system_resources'
// A pattern rather than the name: the tool is in the generated MCP types only after the mod has loaded once.
const TOOL = /^mcp__resmon-float__system_resources$/

const DEFAULTS: ResmonConfig = {
  kinds: { cpu: true, mem: true, swap: true, gpu: true, vram: true, disk: true, net: true },
  hidden: [],
  value: true,
  max: false,
  temp: true,
  graph: true,
  intervalMs: 2000,
  graphLen: 10,
  size: 'caption',
  sep: '│',
  diskSpace: 'off',
  diskIO: true,
  order: [],
  solid: false,
  placement: 'below',
  warn: true,
  memWarn: 90,
  diskWarn: 90,
  tellClaude: true,
  prefix: 'auto',
  netBits: false,
  tempUnit: 'C',
  cpuNormalise: true,
}

const cfgAtom = atom({ plugin: 'resmon-float', key: 'cfg' } as const, DEFAULTS, {
  shape: 'cfg-4',
})
const metricsAtom = atom({ plugin: 'resmon-float', key: 'metrics' } as const, [])

const COLORS: Record<ResmonKind, string> = {
  cpu: '#8199bb',
  mem: '#a98aa6',
  swap: '#958cb0',
  gpu: '#b98587',
  vram: '#b08a7c',
  disk: '#b59c80',
  net: '#7ca5a7',
}
const KIND_LABEL: Record<ResmonKind, string> = {
  cpu: 'CPU',
  mem: 'Memory',
  swap: 'Swap',
  gpu: 'GPU',
  vram: 'GPU memory',
  disk: 'Disks',
  net: 'Network',
}
const BARS = '▁▂▃▄▅▆▇█'

// ---------- formatting ----------

const spark = (h: number[], n: number) =>
  h
    .slice(-n)
    .map(v => BARS[Math.min(7, Math.max(0, Math.round(v * 7)))])
    .join('')
    .padStart(n, ' ')

// ---------- sampling ----------
//
// Each platform yields one Raw reading per tick (Linux: /proc and /sys read here; Windows and
// macOS: a long-lived sampler child, see sampler.ts). publish() turns a reading into the bar's
// metrics, with warning levels, and keeps it for the tool and the note to Claude.

type Prev = {
  t: number
  cpu?: { idle: number; total: number }
  disk: Record<string, { r: number; w: number }>
  net: Record<string, { rx: number; tx: number }>
}

const isWholeDisk = (n: string) =>
  /^(nvme\d+n\d+|sd[a-z]+|vd[a-z]+|hd[a-z]+|mmcblk\d+)$/.test(n)

const readOr = async ($: EngineInterface, path: string) => {
  let text = ''
  try {
    text = await $.fs.read(path)
  } catch {
    text = ''
  }
  // /proc and /sys report size 0: fall back to cat if the host reader returns nothing.
  if (text === '' && (path.startsWith('/proc/') || path.startsWith('/sys/'))) {
    try {
      const r = await $.process.run(['cat', path], { timeoutMs: 3000 })
      if (r.exitCode === 0) text = r.stdout
    } catch {
      text = ''
    }
  }
  return text
}

// Metrics in the person's chosen order; ids not yet placed keep their natural order at the end.
const ordered = (list: readonly ResmonMetric[], order: readonly string[]) =>
  [...list].sort((a, b) => {
    const ia = order.indexOf(a.id)
    const ib = order.indexOf(b.id)
    return (ia < 0 ? Infinity : ia) - (ib < 0 ? Infinity : ib)
  })

let timer: Timer | undefined
let prev: Prev = { t: 0, disk: {}, net: {} }
const hist: Record<string, number[]> = {}
const peak: Record<string, number[]> = {}
// The operating system, read at session start: 'windows' and 'macos' use a sampler child.
let platform = 'linux'
// The latest reading, for the tool and the note to Claude; and why there is none, if so.
let last: Raw | undefined
let problem: string | undefined
// Bumped on every (re)start, so a sampler loop of an earlier interval ends itself.
let generation = 0
// Filesystem usage per whole disk, summed over its partitions; refreshed every 30 s.
let space: { t: number; byDisk: Record<string, { used: number; total: number }> } = { t: -Infinity, byDisk: {} }

type LsblkNode = { name: string; type?: string; fsused?: string | number | null; fssize?: string | number | null; children?: LsblkNode[] }

async function refreshSpace($: EngineInterface, now: number) {
  if (now - space.t < 30000) return
  space.t = now
  try {
    const r = await $.process.run(['lsblk', '-b', '-J', '-o', 'NAME,TYPE,FSUSED,FSSIZE'], { timeoutMs: 5000 })
    if (r.exitCode !== 0) return
    const tree = JSON.parse(r.stdout) as { blockdevices?: LsblkNode[] }
    const byDisk: Record<string, { used: number; total: number }> = {}
    const walk = (n: LsblkNode, acc: { used: number; total: number }) => {
      if (n.fssize) {
        acc.used += Number(n.fsused ?? 0)
        acc.total += Number(n.fssize)
      }
      for (const c of n.children ?? []) walk(c, acc)
    }
    for (const d of tree.blockdevices ?? []) {
      if (d.type !== 'disk') continue
      const acc = { used: 0, total: 0 }
      walk(d, acc)
      byDisk[d.name] = acc
    }
    space = { t: now, byDisk }
  } catch {
    // lsblk unavailable or unparsable: keep the previous figures.
  }
}

// Static facts read once: Linux disk models and the hwmon path for the CPU temperature.
let facts: { disks: Record<string, { model: string; bytes: number }>; cpuTemp: string | null } | undefined
// The NVIDIA GPU, probed once on every platform (nvidia-smi ships with the Windows driver too).
let gpuProbe: { has: boolean; name: string } | undefined

function push(id: string, v: number, len: number) {
  const h = (hist[id] ??= [])
  h.push(v)
  if (h.length > len) h.splice(0, h.length - len)
  return [...h]
}
// Rates are normalised by the window's peak, never below a floor, so idle noise stays flat.
function pushRate(id: string, rate: number, floor: number, len: number) {
  const p = (peak[id] ??= [])
  p.push(rate)
  if (p.length > len) p.splice(0, p.length - len)
  const top = Math.max(floor, ...p)
  const h = (hist[id] = p.map(x => x / top))
  return [...h]
}

async function loadFacts($: EngineInterface) {
  const disks: Record<string, { model: string; bytes: number }> = {}
  const stats = await readOr($, '/proc/diskstats')
  for (const line of stats.split('\n')) {
    const name = line.trim().split(/\s+/)[2]
    if (!name || !isWholeDisk(name)) continue
    const sectors = Number((await readOr($, `/sys/block/${name}/size`)).trim())
    const model = (await readOr($, `/sys/block/${name}/device/model`)).trim()
    disks[name] = { model, bytes: sectors * 512 }
  }
  let cpuTemp: string | null = null
  for (let i = 0; i < 16; i += 1) {
    const name = (await readOr($, `/sys/class/hwmon/hwmon${i}/name`)).trim()
    if (['k10temp', 'coretemp', 'zenpower'].includes(name)) {
      cpuTemp = `/sys/class/hwmon/hwmon${i}/temp1_input`
      break
    }
  }
  return { disks, cpuTemp }
}

async function readGpu($: EngineInterface): Promise<Raw['gpu']> {
  if (gpuProbe === undefined) {
    gpuProbe = { has: false, name: 'GPU' }
    try {
      const r = await $.process.run(['nvidia-smi', '--query-gpu=name', '--format=csv,noheader'], { timeoutMs: 5000 })
      if (r.exitCode === 0) gpuProbe = { has: true, name: r.stdout.trim().split('\n')[0] || 'GPU' }
    } catch {
      // No nvidia-smi: no GPU entries.
    }
  }
  if (!gpuProbe.has) return undefined
  try {
    const r = await $.process.run(
      ['nvidia-smi', '--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'],
      { timeoutMs: 5000 },
    )
    const [u, mu, mt, tc] = r.stdout.trim().split('\n')[0]!.split(',').map(s => Number(s.trim()))
    return {
      name: gpuProbe.name,
      util: u ?? 0,
      temp: Number.isFinite(tc) ? tc : undefined,
      vramUsed: (mu ?? 0) * 1048576,
      vramTotal: (mt ?? 0) * 1048576,
    }
  } catch {
    // nvidia-smi failed this tick: skip the GPU entries.
    return undefined
  }
}

// One Linux reading from /proc and /sys; rates against the previous reading.
async function collectLinux($: EngineInterface): Promise<Raw> {
  facts ??= await loadFacts($)
  const now = await $.clock.now()
  const dt = prev.t ? (now - prev.t) / 1000 : 0
  const next: Prev = { t: now, disk: {}, net: {} }
  const raw: Raw = { at: now, platform, disks: [], nets: [] }

  // Processing CPU
  const stat = await readOr($, '/proc/stat')
  const f = stat.split('\n')[0]?.trim().split(/\s+/).slice(1).map(Number) ?? []
  if (f.length >= 4) {
    const idle = (f[3] ?? 0) + (f[4] ?? 0)
    const total = f.reduce((a, b) => a + b, 0)
    next.cpu = { idle, total }
    const dTot = prev.cpu ? total - prev.cpu.total : 0
    const load = dTot > 0 ? 1 - (idle - prev.cpu!.idle) / dTot : 0
    const t = facts.cpuTemp ? Number((await readOr($, facts.cpuTemp)).trim()) : NaN
    const cores = stat.split('\n').filter(l => /^cpu\d/.test(l)).length
    raw.cpu = { load, temp: Number.isFinite(t) ? t / 1000 : undefined, cores: cores || undefined }
  }

  // Processing memory
  const mi = await readOr($, '/proc/meminfo')
  const kb = (k: string) => Number(mi.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? 0)
  const memTotal = kb('MemTotal')
  if (memTotal > 0) {
    raw.mem = { used: (memTotal - kb('MemAvailable')) * 1024, total: memTotal * 1024 }
    const swT = kb('SwapTotal')
    if (swT > 0) raw.swap = { used: (swT - kb('SwapFree')) * 1024, total: swT * 1024 }
  }

  // Processing disks
  await refreshSpace($, now)
  const ds = await readOr($, '/proc/diskstats')
  for (const line of ds.split('\n')) {
    const p = line.trim().split(/\s+/)
    const name = p[2]
    if (!name || !facts.disks[name]) continue
    const r = Number(p[5]) * 512
    const w = Number(p[9]) * 512
    next.disk[name] = { r, w }
    const o = prev.disk[name]
    raw.disks.push({
      name,
      model: facts.disks[name].model,
      read: o && dt > 0 ? (r - o.r) / dt : 0,
      write: o && dt > 0 ? (w - o.w) / dt : 0,
      used: space.byDisk[name]?.total ? space.byDisk[name].used : undefined,
      total: space.byDisk[name]?.total || undefined,
    })
  }

  // Processing network
  const nd = await readOr($, '/proc/net/dev')
  for (const line of nd.split('\n').slice(2)) {
    const m = line.match(/^\s*([^:]+):\s*(.*)$/)
    if (!m) continue
    const name = m[1]!.trim()
    if (name === 'lo') continue
    const oper = (await readOr($, `/sys/class/net/${name}/operstate`)).trim()
    if (oper !== 'up') continue
    const v = m[2]!.trim().split(/\s+/).map(Number)
    const rx = v[0] ?? 0
    const tx = v[8] ?? 0
    next.net[name] = { rx, tx }
    const o = prev.net[name]
    const speed = Number((await readOr($, `/sys/class/net/${name}/speed`)).trim())
    raw.nets.push({
      id: name,
      label: name.startsWith('w') ? 'wifi' : name.startsWith('e') ? 'eth' : name,
      rx: o && dt > 0 ? (rx - o.rx) / dt : 0,
      tx: o && dt > 0 ? (tx - o.tx) / dt : 0,
      speedMb: speed > 0 ? speed : undefined,
    })
  }

  prev = next
  return raw
}

// The bar's entries from one reading, each with its warning level when warnings are on.
function toMetrics(raw: Raw, cfg: ResmonConfig): ResmonMetric[] {
  const len = cfg.graphLen
  const ws = cfg.warn ? warnings(raw, cfg) : []
  const lv = (id: string, field: 'value' | 'temp') => ws.find(w => w.id === id && w.field === field)?.level
  const out: ResmonMetric[] = []
  const base = { max: '', temp: '' }
  const width = cfg.prefix === 'binary' ? 5 : 4
  const dr = (b: number) => diskRate(b, cfg).padStart(width)
  const nr = (b: number) => netRate(b, cfg).padStart(cfg.netBits ? 5 : width)
  if (raw.cpu) {
    const t = raw.cpu.temp
    out.push({
      ...base,
      id: 'cpu',
      kind: 'cpu',
      label: 'CPU',
      value: cpuLoad(raw.cpu.load, raw.cpu.cores, cfg).padStart(cfg.cpuNormalise ? 4 : 5),
      temp: t !== undefined ? temp(t, cfg).padStart(4) : '',
      tempLevel: lv('cpu', 'temp'),
      hist: push('cpu', raw.cpu.load, len),
    })
  }
  if (raw.mem) {
    const { used, total } = raw.mem
    out.push({ ...base, id: 'mem', kind: 'mem', label: 'RAM', value: memSize(used, cfg).padStart(5), max: `/${memSize(total, cfg)}`, level: lv('mem', 'value'), hist: push('mem', used / total, len) })
  }
  if (raw.swap && raw.swap.total > 0) {
    const { used, total } = raw.swap
    out.push({ ...base, id: 'swap', kind: 'swap', label: 'SWAP', value: memSize(used, cfg).padStart(5), max: `/${memSize(total, cfg)}`, level: lv('swap', 'value'), hist: push('swap', used / total, len) })
  }
  if (raw.gpu) {
    const g = raw.gpu
    out.push({
      ...base,
      id: 'gpu',
      kind: 'gpu',
      label: 'GPU',
      value: `${Math.round(g.util)}%`.padStart(4),
      temp: g.temp !== undefined ? temp(g.temp, cfg).padStart(4) : '',
      tempLevel: lv('gpu', 'temp'),
      hist: push('gpu', g.util / 100, len),
    })
    out.push({
      ...base,
      id: 'vram',
      kind: 'vram',
      label: 'VRAM',
      value: memSize(g.vramUsed, cfg).padStart(5),
      max: `/${memSize(g.vramTotal, cfg, 0)}`,
      level: lv('vram', 'value'),
      hist: push('vram', g.vramUsed / (g.vramTotal || 1), len),
    })
  }
  for (const d of raw.disks) {
    const id = `disk:${d.name}`
    out.push({
      ...base,
      id,
      kind: 'disk',
      label: d.name,
      // Same width either way, so entries keep their places when a platform has no read/write split.
      value: d.write === undefined ? `IO${dr(d.read)}`.padEnd(11) : `R${dr(d.read)} W${dr(d.write)}`,
      space: d.total ? { used: diskSize(d.used ?? 0, cfg).padStart(4), total: diskSize(d.total, cfg) } : undefined,
      level: lv(id, 'value'),
      hist: pushRate(id, d.read + (d.write ?? 0), 1e6, len),
    })
  }
  for (const n of raw.nets) {
    const id = `net:${n.id}`
    out.push({
      ...base,
      id,
      kind: 'net',
      label: n.label,
      value: `↓${nr(n.rx)} ↑${nr(n.tx)}`,
      max: n.speedMb ? `/${n.speedMb}Mb` : '',
      hist: pushRate(id, n.rx + n.tx, 1e5, len),
    })
  }
  return out
}

async function publish($: EngineInterface, raw: Raw) {
  raw.gpu = await readGpu($)
  last = raw
  problem = undefined
  const cfg = await read($, cfgAtom)
  await update($, metricsAtom, () => toMetrics(raw, cfg))
}

async function sample($: EngineInterface) {
  await publish($, await collectLinux($))
}

// Windows and macOS: one sampler child for the session; a new interval starts a new one.
async function runSampler($: EngineInterface, intervalMs: number) {
  const mine = generation
  const argv = platform === 'windows' ? windowsArgv(intervalMs / 1000) : macArgv(intervalMs / 1000)
  const reader = new FrameReader()
  let before: Frame | null = null
  let rest = ''
  try {
    for await (const chunk of $.process.spawn({ argv })) {
      if (mine !== generation) return
      if (chunk.stream !== 'stdout') continue
      const split = lines(rest, chunk.text)
      rest = split.rest
      for (const line of split.lines) {
        const frame = reader.push(line)
        if (frame === null) continue
        const raw = toRaw(frame, before, reader, platform)
        before = frame
        await publish($, raw)
      }
    }
    if (mine === generation) problem = `the ${argv[0]} sampler stopped; figures are from its last reading`
  } catch (err) {
    if (mine === generation) problem = `the ${argv[0]} sampler could not run: ${err instanceof Error ? err.message : String(err)}`
  }
}

async function start($: EngineInterface) {
  timer?.cancel()
  generation += 1
  const cfg = await read($, cfgAtom)
  if (platform === 'windows' || platform === 'macos') {
    void runSampler($, cfg.intervalMs)
    return
  }
  timer = $.clock.every(cfg.intervalMs, () => {
    void sample($).catch(() => undefined)
  })
  void sample($).catch(() => undefined)
}

async function setCfg($: EngineInterface, fn: (c: ResmonConfig) => ResmonConfig) {
  const before = await read($, cfgAtom)
  await update($, cfgAtom, c => fn({ ...DEFAULTS, ...c }))
  const after = await read($, cfgAtom)
  await $.store.set('cfg', after)
  if (after.intervalMs !== before.intervalMs) await start($)
}

// Which entries and fields fit in `room` characters: detail is given up before entries.
function fitLine(all: readonly ResmonMetric[], cfg: ResmonConfig, room: number) {
  const metrics = all.filter(m => cfg.kinds[m.kind] !== false && !cfg.hidden.includes(m.id))
  const value = (m: ResmonMetric) => {
    if (m.kind !== 'disk') return cfg.value ? m.value : ''
    const parts: string[] = []
    if (m.space && cfg.diskSpace === 'used') parts.push(m.space.used)
    if (m.space && cfg.diskSpace === 'usedTotal') parts.push(`${m.space.used}/${m.space.total}`)
    if (cfg.diskIO) parts.push(m.value)
    return parts.join(' ')
  }
  const plan = { graph: cfg.graph ? cfg.graphLen : 0, temp: cfg.temp, max: cfg.max }
  const sepW = cfg.sep ? 3 : 2
  const slot = (m: ResmonMetric) =>
    m.label.length +
    (value(m) ? 1 + value(m).length : 0) +
    (plan.max ? m.max.length : 0) +
    (plan.temp && m.temp ? 1 + m.temp.length : 0) +
    (plan.graph ? 1 + plan.graph : 0)
  const width = () => metrics.reduce((w, m) => w + slot(m), sepW * (metrics.length - 1))
  const steps = [
    () => (plan.graph = Math.min(plan.graph, 6)),
    () => (plan.graph = Math.min(plan.graph, 4)),
    () => (plan.max = false),
    () => (plan.temp = false),
    () => (plan.graph = 0),
  ]
  for (const step of steps) {
    if (width() <= room) break
    step()
  }
  let dropped = 0
  while (metrics.length > 1 && width() + 4 > room) {
    metrics.pop()
    dropped += 1
  }
  return { metrics, value, dropped, chars: width() + (dropped > 0 ? 4 : 0), ...plan }
}

// A placement stored by an earlier version (or none) counts as the default.
const place = (cfg: ResmonConfig) => (cfg.placement === 'float' ? 'float' : 'below')

type Fit = ReturnType<typeof fitLine>
type Els = { Box: ElementConstructor<BoxProps>; Text: ElementConstructor<TextProps>; Button: ElementConstructor<ButtonProps> }

// An entry's label, value, capacity and temperature; a value or temperature past its warning
// line turns amber or red (the label does, when the value is hidden).
function entry(m: ResmonMetric, fit: Fit, Text: ElementConstructor<TextProps>): RenderChildren[] {
  const v = fit.value(m)
  const tint = (l: Level) => LEVEL_COLOR[l]
  return [
    <Text key="label" color={!v && m.level ? tint(m.level) : COLORS[m.kind]}>{m.label}</Text>,
    v ? m.level ? <Text key="value" color={tint(m.level)}>{` ${v}`}</Text> : ` ${v}` : null,
    fit.max && m.max ? <Text key="max" dimColor>{m.max}</Text> : null,
    fit.temp && m.temp
      ? m.tempLevel
        ? <Text key="temp" color={tint(m.tempLevel)}> {m.temp}</Text>
        : <Text key="temp" dimColor> {m.temp}</Text>
      : null,
  ]
}

// The bar's entries as one row of fixed-width slots, for the footer placements.
function lineRow(fit: Fit, cfg: ResmonConfig, { Box, Text }: Els): RenderChildren[] {
  const row: RenderChildren[] = fit.metrics.map((m, i) => (
    <Box key={`slot-${m.id}`} flexShrink={0}>
      <Text size={cfg.size} mono tabular>
        {i > 0 ? <Text dimColor>{cfg.sep ? ` ${cfg.sep} ` : '  '}</Text> : null}
        {entry(m, fit, Text)}
        {fit.graph ? <Text color={COLORS[m.kind]}> {spark(m.hist, fit.graph)}</Text> : null}
      </Text>
    </Box>
  ))
  if (fit.dropped > 0) row.push(<Text size={cfg.size} mono dimColor>{` +${fit.dropped}`}</Text>)
  return row
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const stored = await $.store.get('cfg')
    if (stored && typeof stored === 'object') {
      const saved = stored as Partial<ResmonConfig>
      await update($, cfgAtom, () => ({ ...DEFAULTS, ...saved, kinds: { ...DEFAULTS.kinds, ...saved.kinds } }))
    }
    await $.command.register({
      name: 'resmon-float',
      description: 'Floating resource monitor: open its settings (or: text, on, off, reset)',
    })
    await $.tool.register({
      name: TOOL_NAME,
      description:
        'Current load of the whole machine this session runs on: CPU load and temperature, RAM and swap in use and available, ' +
        'NVIDIA GPU utilisation, VRAM and temperature, per-disk read/write rates and filesystem space, per-interface network rates, ' +
        'and which figures are past their warning lines.',
      whenToUse:
        'Before starting a memory-, GPU- or disk-heavy job (to size it or a memory cap against what is free), when a command is ' +
        'slow or was killed and resource exhaustion is a suspect, or when the user asks how loaded the machine is.',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: true,
      isConcurrencySafe: true,
      isDeferred: false,
    })
    const info = await $.session.info()
    platform = info.platform === 'windows' || info.platform === 'macos' ? info.platform : info.platform === 'wsl' ? 'wsl' : 'linux'
    await start($)
    return next(e)
  })

  on('tool.call', { tool: TOOL }, async $ => {
    const cfg = await read($, cfgAtom)
    return { result: report(last, cfg, await $.clock.now(), cfg.intervalMs, problem) }
  }).catch(($, e, next) => ({
    deny: `resmon-float: the ${TOOL_NAME} tool failed${next.error ? `: ${next.error.message}` : ''}.`,
  }))

  // Beside a prompt, a one-line note to Claude when a warning starts or clears; never otherwise.
  let noteKey = ''
  on('prompt.submit', async ($, e, next) => {
    let note: string | undefined
    try {
      const cfg = await read($, cfgAtom)
      if (cfg.tellClaude && last !== undefined) {
        const ws = warnings(last, cfg)
        const key = warningKey(ws)
        if (key !== noteKey) {
          noteKey = key
          note = warningNote(ws, TOOL_NAME)
        }
      }
    } catch {
      note = undefined
    }
    // A failure here never holds up the prompt: it goes on without a note.
    return note === undefined ? next(e) : next({ ...e, context: [...(e.context ?? []), note] })
  })

  on('command.run', { command: 'resmon-float' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off' || arg === 'on') {
      const v = arg === 'on'
      await setCfg($, c => ({
        ...c,
        kinds: { cpu: v, mem: v, swap: v, gpu: v, vram: v, disk: v, net: v },
      }))
      return { text: `Resource monitor ${arg}.` }
    }
    if (arg === 'reset') {
      await setCfg($, () => DEFAULTS)
      return { text: 'Resource monitor settings reset.' }
    }
    if (arg === 'text') {
      const cfg = await read($, cfgAtom)
      return { text: report(last, cfg, await $.clock.now(), cfg.intervalMs, problem) }
    }
    const opened = await $.ui.open({ id: PANE, title: 'Resource monitor (floating)' })
    return {
      text: opened.isPlaced
        ? 'Resource monitor settings opened.'
        : 'Settings pane could not be placed here. Use /resmon-float on|off|reset.',
    }
  })

  // Hands the gear's click to the settings pane.
  on('ui.message', async ($, e, next) => {
    if (e.element !== 'resmon-gear') return next(e)
    await $.ui.open({ id: PANE, title: 'Resource monitor (floating)' })
    return {}
  })

  // Placement "float": a zero-width cell beside the prompt whose absolute Box floats one line
  // above the message box, across the chat pane's width, with no band frame.
  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    const cfg = await read($, cfgAtom)
    if (e.surface !== 'terminal' && e.surface !== 'desktop') return next(e)
    if (place(cfg) !== 'float' || e.props.floatRows < 1 || e.props.floatColumns < 10) return next(e)
    const fit = fitLine(ordered(await read($, metricsAtom), cfg.order ?? []), cfg, e.props.floatColumns - 5)
    if (fit.metrics.length === 0) return next(e)
    const { Box, Text, Client } = $.ui.resolve(e)

    return (
      <Box width={0}>
        <Box
          position="absolute"
          anchor="above"
          right={0}
          width={e.props.floatColumns}
          height={1}
          flexDirection="row"
          paddingX={1}
          overflow="hidden"
          backgroundColor={cfg.solid ? '#1f1f1f' : undefined}
        >
          <Box flexDirection="row" flexGrow={1} justifyContent="space-between">
            {fit.metrics.map((m, i) => (
              <Box key={`slot-${m.id}`} flexShrink={0}>
                <Text>
                  {i > 0 ? <Text dimColor>{cfg.sep ? `${cfg.sep} ` : ''}</Text> : null}
                  {entry(m, fit, Text)}
                  {fit.graph ? <Text color={COLORS[m.kind]}> {spark(m.hist, fit.graph)}</Text> : null}
                </Text>
              </Box>
            ))}
            {fit.dropped > 0 ? <Text dimColor>{`+${fit.dropped}`}</Text> : null}
          </Box>
          <Box marginLeft={2} flexShrink={0}>
            <Client key="resmon-gear" module="./gear.tsx" props={null} width={1} height={1} />
          </Box>
        </Box>
      </Box>
    )
  })

  // Placement "below": the hint row under the model row, a full-width row of its own.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const cfg = await read($, cfgAtom)
    if (place(cfg) !== 'below' || (e.surface !== 'terminal' && e.surface !== 'desktop')) return next(e)
    const columns = e.viewport?.columns ?? 100
    // Characters of the bar's monospaced font per body cell, as estimated for the band.
    const scale = e.surface === 'terminal' ? 1 : cfg.size === 'caption' ? 1.0 : cfg.size === 'footnote' ? 0.92 : 0.85
    const room = Math.floor((columns - 8) * scale)
    const fit = fitLine(ordered(await read($, metricsAtom), cfg.order ?? []), cfg, room)
    if (fit.metrics.length === 0) return next(e)
    const els = $.ui.resolve(e)
    const { Box, Button } = els

    // The app lays this row out left to right and puts Buttons first, ignoring flex alignment,
    // so the bar is pushed right by leading non-breaking spaces in the same font.
    const pad = Math.max(0, room - fit.chars)
    const { Text } = els

    return (
      <Box flexDirection="row" alignItems="center">
        <Box marginRight={1}>{await next(e)}</Box>
        <Text size={cfg.size} mono>{'\u00a0'.repeat(pad)}</Text>
        {lineRow(fit, cfg, els)}
        <Button key="resmon-gear" plain dimColor label="⚙" onPress={() => $.ui.open({ id: PANE, title: 'Resource monitor (floating)' })} />
      </Box>
    )
  })

  // Settings pane: toggles for families, devices, fields and cadence.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const cfg = await read($, cfgAtom)
    const metrics = await read($, metricsAtom)
    const box = (b: boolean) => (b ? '[x]' : '[ ]')
    const kinds = Object.keys(KIND_LABEL) as ResmonKind[]
    const fields = ['value', 'max', 'temp', 'graph'] as const
    const fieldLabel = { value: 'Current value', max: 'Capacity / max', temp: 'Temperature', graph: 'Sparkline' }

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>Order</Text>
          {ordered(metrics, cfg.order ?? []).map((m, i, all) => {
            const move = (to: number) =>
              setCfg($, c => {
                const ids = ordered(metrics, c.order ?? []).map(x => x.id)
                const [id] = ids.splice(i, 1)
                ids.splice(Math.max(0, Math.min(ids.length, to)), 0, id!)
                return { ...c, order: ids }
              })
            return (
              <Box key={`ord-${m.id}`} flexDirection="row" columnGap={1}>
                <Button key={`up-${m.id}`} plain dimColor={i === 0} label="↑" onPress={() => move(i - 1)} />
                <Button key={`down-${m.id}`} plain dimColor={i === all.length - 1} label="↓" onPress={() => move(i + 1)} />
                <Text>{m.label}</Text>
              </Box>
            )
          })}
        </Box>
        <Box flexDirection="column">
          <Text bold>Resources</Text>
          {kinds.map(k => (
            <Button
              key={`kind-${k}`}
              plain
              label={`${box(cfg.kinds[k] !== false)} ${KIND_LABEL[k]}`}
              onPress={() => setCfg($, c => ({ ...c, kinds: { ...c.kinds, [k]: c.kinds[k] === false } }))}
            />
          ))}
        </Box>
        <Box flexDirection="column">
          <Text bold>Devices</Text>
          {metrics
            .filter(m => m.kind === 'disk' || m.kind === 'net')
            .map(m => (
              <Button
                key={`dev-${m.id}`}
                plain
                label={`${box(!cfg.hidden.includes(m.id))} ${m.id.replace(':', ' ')}`}
                onPress={() =>
                  setCfg($, c => ({
                    ...c,
                    hidden: c.hidden.includes(m.id) ? c.hidden.filter(x => x !== m.id) : [...c.hidden, m.id],
                  }))
                }
              />
            ))}
        </Box>
        <Box flexDirection="column">
          <Text bold>Show</Text>
          {fields.map(f => (
            <Button
              key={`field-${f}`}
              plain
              label={`${box(cfg[f])} ${fieldLabel[f]}`}
              onPress={() => setCfg($, c => ({ ...c, [f]: !c[f] }))}
            />
          ))}
        </Box>
        <Box flexDirection="column">
          <Text bold>Disks</Text>
          <Box flexDirection="row" columnGap={1}>
            <Text>Space:</Text>
            {(['off', 'used', 'usedTotal'] as const).map(v => (
              <Button
                key={`dspace-${v}`}
                plain
                label={`${cfg.diskSpace === v ? '(•)' : '( )'} ${v === 'off' ? 'off' : v === 'used' ? 'used' : 'used / total'}`}
                onPress={() => setCfg($, c => ({ ...c, diskSpace: v }))}
              />
            ))}
          </Box>
          <Button
            key="dio"
            plain
            label={`${box(cfg.diskIO)} Read / write rates`}
            onPress={() => setCfg($, c => ({ ...c, diskIO: !c.diskIO }))}
          />
        </Box>
        <Box flexDirection="column">
          <Text bold>Placement</Text>
          <Box flexDirection="row" columnGap={1}>
            {(['below', 'float'] as const).map(p => (
              <Button
                key={`place-${p}`}
                plain
                label={`${place(cfg) === p ? '(•)' : '( )'} ${p === 'below' ? 'under the model row' : 'floating above the message box'}`}
                onPress={() => setCfg($, c => ({ ...c, placement: p }))}
              />
            ))}
          </Box>
          <Text bold>Text size (under the model row only)</Text>
          <Box flexDirection="row" columnGap={1}>
            {(['caption', 'footnote', 'body'] as const).map(z => (
              <Button
                key={`size-${z}`}
                plain
                label={`${cfg.size === z ? '(•)' : '( )'} ${z === 'caption' ? 'small' : z === 'footnote' ? 'medium' : 'normal'}`}
                onPress={() => setCfg($, c => ({ ...c, size: z }))}
              />
            ))}
          </Box>
          <Text bold>Background (floating only)</Text>
          <Button
            key="solid"
            plain
            label={`${box(cfg.solid)} Solid (hides chat text scrolling under the bar)`}
            onPress={() => setCfg($, c => ({ ...c, solid: !c.solid }))}
          />
          <Text bold>Separator</Text>
          <Box flexDirection="row" columnGap={1}>
            {['│', '·', '|', ''].map(x => (
              <Button
                key={`sep-${x || 'none'}`}
                plain
                label={`${cfg.sep === x ? '(•)' : '( )'} ${x || 'none'}`}
                onPress={() => setCfg($, c => ({ ...c, sep: x }))}
              />
            ))}
          </Box>
        </Box>
        <Box flexDirection="column">
          <Text bold>Units</Text>
          <Box flexDirection="row" columnGap={1}>
            <Text>Prefixes:</Text>
            {(['auto', 'decimal', 'binary'] as const).map(v => (
              <Button
                key={`prefix-${v}`}
                plain
                label={`${cfg.prefix === v ? '(•)' : '( )'} ${v === 'auto' ? 'auto (memory GiB, disks GB)' : v === 'decimal' ? 'decimal (GB)' : 'binary (GiB)'}`}
                onPress={() => setCfg($, c => ({ ...c, prefix: v }))}
              />
            ))}
          </Box>
          <Box flexDirection="row" columnGap={1}>
            <Text>Temperature:</Text>
            {(['C', 'F', 'K'] as const).map(v => (
              <Button
                key={`tunit-${v}`}
                plain
                label={`${cfg.tempUnit === v ? '(•)' : '( )'} ${v === 'K' ? 'K' : `°${v}`}`}
                onPress={() => setCfg($, c => ({ ...c, tempUnit: v }))}
              />
            ))}
          </Box>
          <Button
            key="netbits"
            plain
            label={`${box(cfg.netBits)} Network rates in bits per second`}
            onPress={() => setCfg($, c => ({ ...c, netBits: !c.netBits }))}
          />
          <Button
            key="cpunorm"
            plain
            label={`${box(cfg.cpuNormalise)} CPU load over all cores (off: 100% per busy core)`}
            onPress={() => setCfg($, c => ({ ...c, cpuNormalise: !c.cpuNormalise }))}
          />
          <Text dimColor>The bar only: the report Claude reads keeps GiB and °C.</Text>
        </Box>
        <Box flexDirection="column">
          <Text bold>Warnings</Text>
          <Button
            key="warn"
            plain
            label={`${box(cfg.warn)} Colour figures amber, then red, near their limits`}
            onPress={() => setCfg($, c => ({ ...c, warn: !c.warn }))}
          />
          <Box flexDirection="row" columnGap={1}>
            <Text>RAM, swap, VRAM red at:</Text>
            {[80, 85, 90, 95].map(v => (
              <Button
                key={`memwarn-${v}`}
                plain
                label={`${cfg.memWarn === v ? '(•)' : '( )'} ${v}%`}
                onPress={() => setCfg($, c => ({ ...c, memWarn: v }))}
              />
            ))}
          </Box>
          <Box flexDirection="row" columnGap={1}>
            <Text>Disk space red at:</Text>
            {[85, 90, 95].map(v => (
              <Button
                key={`diskwarn-${v}`}
                plain
                label={`${cfg.diskWarn === v ? '(•)' : '( )'} ${v}%`}
                onPress={() => setCfg($, c => ({ ...c, diskWarn: v }))}
              />
            ))}
          </Box>
          <Text dimColor>{`Amber from 10 points below (5 for disks). CPU and GPU: amber at ${temp(TEMP_WARN, cfg)}, red at ${temp(TEMP_DANGER, cfg)}.`}</Text>
          <Button
            key="tell"
            plain
            label={`${box(cfg.tellClaude)} Tell Claude when a warning starts or clears`}
            onPress={() => setCfg($, c => ({ ...c, tellClaude: !c.tellClaude }))}
          />
        </Box>
        <Box flexDirection="column">
          <Text bold>Refresh every</Text>
          <Box flexDirection="row" columnGap={1}>
            {[1000, 2000, 5000].map(ms => (
              <Button
                key={`int-${ms}`}
                plain
                label={`${cfg.intervalMs === ms ? '(•)' : '( )'} ${ms / 1000}s`}
                onPress={() => setCfg($, c => ({ ...c, intervalMs: ms }))}
              />
            ))}
          </Box>
          <Text bold>Graph length</Text>
          <Box flexDirection="row" columnGap={1}>
            {[4, 6, 10, 20].map(n => (
              <Button
                key={`len-${n}`}
                plain
                label={`${cfg.graphLen === n ? '(•)' : '( )'} ${n}`}
                onPress={() => setCfg($, c => ({ ...c, graphLen: n }))}
              />
            ))}
          </Box>
        </Box>
        <Text dimColor>Settings persist across sessions. /resmon-float off hides the bar.</Text>
      </Box>
    )
  })
}
