import { atom, read, update } from 'claude-code'
import type { BoxProps, ButtonProps, ElementConstructor, EngineInterface, Register, RenderChildren, TextProps, Timer } from 'claude-code'

import type { ResmonConfig, ResmonKind, ResmonMetric } from '../types'

const PANE = 'resmon-float-settings'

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
}

const cfgAtom = atom({ plugin: 'resmon-float', key: 'cfg' } as const, DEFAULTS, {
  shape: 'cfg-2',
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

const fmtBytes = (b: number, digits = 1): string => {
  const u = ['B', 'K', 'M', 'G', 'T']
  let i = 0
  while (b >= 1000 && i < u.length - 1) {
    b /= 1000
    i += 1
  }
  return `${b >= 100 || i === 0 ? Math.round(b) : b.toFixed(digits)}${u[i]}`
}
const fmtRate = (b: number) => (b < 1 ? '0' : fmtBytes(b, 0)).padStart(4)
const fmtGiB = (kib: number) => `${(kib / 1048576).toFixed(1)}G`
const spark = (h: number[], n: number) =>
  h
    .slice(-n)
    .map(v => BARS[Math.min(7, Math.max(0, Math.round(v * 7)))])
    .join('')
    .padStart(n, ' ')

// ---------- sampling ----------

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
// Static facts read once: disk models/sizes, hwmon path for CPU temp.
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

let facts:
  | {
      disks: Record<string, { model: string; bytes: number }>
      cpuTemp: string | null
      hasGpu: boolean
      gpuName: string
    }
  | undefined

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
  let hasGpu = false
  let gpuName = 'GPU'
  try {
    const r = await $.process.run(
      ['nvidia-smi', '--query-gpu=name', '--format=csv,noheader'],
      { timeoutMs: 5000 },
    )
    hasGpu = r.exitCode === 0
    if (hasGpu) gpuName = r.stdout.trim().split('\n')[0] ?? 'GPU'
  } catch {
    hasGpu = false
  }
  return { disks, cpuTemp, hasGpu, gpuName }
}

async function sample($: EngineInterface) {
  const cfg = await read($, cfgAtom)
  facts ??= await loadFacts($)
  const len = cfg.graphLen
  const now = await $.clock.now()
  const dt = prev.t ? (now - prev.t) / 1000 : 0
  const out: ResmonMetric[] = []
  const next: Prev = { t: now, disk: {}, net: {} }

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
    out.push({
      id: 'cpu',
      kind: 'cpu',
      label: 'CPU',
      value: `${Math.round(load * 100)}%`.padStart(4),
      max: '',
      temp: Number.isFinite(t) ? `${Math.round(t / 1000)}°C`.padStart(4) : '',
      hist: push('cpu', load, len),
    })
  }

  // Processing memory
  const mi = await readOr($, '/proc/meminfo')
  const kb = (k: string) => Number(mi.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? 0)
  const memTotal = kb('MemTotal')
  if (memTotal > 0) {
    const used = memTotal - kb('MemAvailable')
    const swT = kb('SwapTotal')
    const swU = swT - kb('SwapFree')
    out.push({
      id: 'mem',
      kind: 'mem',
      label: 'RAM',
      value: fmtGiB(used).padStart(5),
      max: `/${fmtGiB(memTotal)}`,
      temp: '',
      hist: push('mem', used / memTotal, len),
    })
    if (swT > 0) {
      out.push({
        id: 'swap',
        kind: 'swap',
        label: 'SWAP',
        value: fmtGiB(swU).padStart(5),
        max: `/${fmtGiB(swT)}`,
        temp: '',
        hist: push('swap', swU / swT, len),
      })
    }
  }

  // Processing GPU
  if (facts.hasGpu) {
    try {
      const r = await $.process.run(
        [
          'nvidia-smi',
          '--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu',
          '--format=csv,noheader,nounits',
        ],
        { timeoutMs: 5000 },
      )
      const [u, mu, mt, tc] = r.stdout.trim().split('\n')[0]!.split(',').map(s => Number(s.trim()))
      out.push({
        id: 'gpu',
        kind: 'gpu',
        label: 'GPU',
        value: `${u}%`.padStart(4),
        max: '',
        temp: Number.isFinite(tc) ? `${tc}°C`.padStart(4) : '',
        hist: push('gpu', (u ?? 0) / 100, len),
      })
      out.push({
        id: 'vram',
        kind: 'vram',
        label: 'VRAM',
        value: `${((mu ?? 0) / 1024).toFixed(1)}G`.padStart(5),
        max: `/${((mt ?? 0) / 1024).toFixed(0)}G`,
        temp: '',
        hist: push('vram', (mu ?? 0) / (mt || 1), len),
      })
    } catch {
      // nvidia-smi failed this tick: skip the GPU entry.
    }
  }

  // Processing disks
  if (cfg.diskSpace !== 'off') await refreshSpace($, now)
  const ds = await readOr($, '/proc/diskstats')
  for (const line of ds.split('\n')) {
    const p = line.trim().split(/\s+/)
    const name = p[2]
    if (!name || !facts.disks[name]) continue
    const r = Number(p[5]) * 512
    const w = Number(p[9]) * 512
    next.disk[name] = { r, w }
    const o = prev.disk[name]
    const rr = o && dt > 0 ? (r - o.r) / dt : 0
    const wr = o && dt > 0 ? (w - o.w) / dt : 0
    out.push({
      id: `disk:${name}`,
      kind: 'disk',
      label: name,
      value: `R${fmtRate(rr)} W${fmtRate(wr)}`,
      max: '',
      space: space.byDisk[name]?.total
        ? {
            used: fmtBytes(space.byDisk[name].used, 1).padStart(4),
            total: fmtBytes(space.byDisk[name].total, 1),
          }
        : undefined,
      temp: '',
      hist: pushRate(`disk:${name}`, rr + wr, 1e6, len),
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
    const rr = o && dt > 0 ? (rx - o.rx) / dt : 0
    const tr = o && dt > 0 ? (tx - o.tx) / dt : 0
    const speed = Number((await readOr($, `/sys/class/net/${name}/speed`)).trim())
    out.push({
      id: `net:${name}`,
      kind: 'net',
      label: name.startsWith('w') ? 'wifi' : name.startsWith('e') ? 'eth' : name,
      value: `↓${fmtRate(rr)} ↑${fmtRate(tr)}`,
      max: speed > 0 ? `/${speed}Mb` : '',
      temp: '',
      hist: pushRate(`net:${name}`, rr + tr, 1e5, len),
    })
  }

  prev = next
  await update($, metricsAtom, () => out)
}

async function start($: EngineInterface) {
  timer?.cancel()
  const cfg = await read($, cfgAtom)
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

// The bar's entries as one row of fixed-width slots, for the footer placements.
function lineRow(fit: Fit, cfg: ResmonConfig, { Box, Text }: Els): RenderChildren[] {
  const row: RenderChildren[] = fit.metrics.map((m, i) => (
    <Box key={`slot-${m.id}`} flexShrink={0}>
      <Text size={cfg.size} mono tabular>
        {i > 0 ? <Text dimColor>{cfg.sep ? ` ${cfg.sep} ` : '  '}</Text> : null}
        <Text color={COLORS[m.kind]}>{m.label}</Text>
        {fit.value(m) ? ` ${fit.value(m)}` : ''}
        {fit.max && m.max ? <Text dimColor>{m.max}</Text> : null}
        {fit.temp && m.temp ? <Text dimColor> {m.temp}</Text> : null}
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
      description: 'Floating resource monitor: open its settings (or: on, off, reset)',
    })
    await start($)
    return next(e)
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
                  <Text color={COLORS[m.kind]}>{m.label}</Text>
                  {fit.value(m) ? ` ${fit.value(m)}` : ''}
                  {fit.max && m.max ? <Text dimColor>{m.max}</Text> : null}
                  {fit.temp && m.temp ? <Text dimColor> {m.temp}</Text> : null}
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
