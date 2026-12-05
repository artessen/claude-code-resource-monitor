// Pure arithmetic shared by every platform: one reading of the machine (Raw), the warning levels
// it raises, and the plain-text report Claude reads. No engine calls here, so tests check it directly.

/** One reading of the whole machine. Sizes in bytes, rates in bytes per second, load 0..1. */
export type Raw = {
  at: number
  platform: string
  cpu?: { load: number; temp?: number; cores?: number }
  mem?: { used: number; total: number }
  swap?: { used: number; total: number }
  gpu?: { name: string; util: number; temp?: number; vramUsed: number; vramTotal: number }
  disks: { name: string; model: string; read: number; write?: number; used?: number; total?: number }[]
  nets: { id: string; label: string; rx: number; tx: number; speedMb?: number }[]
}

export type Level = 'warn' | 'danger'

export type Thresholds = {
  /** Red at this % of RAM, swap or VRAM in use; amber from 10 points below. */
  memWarn: number
  /** Red at this % of a disk's filesystem space used; amber from 5 points below. */
  diskWarn: number
}

/** Fixed temperature limits in °C, for CPU and GPU alike. */
export const TEMP_WARN = 80
export const TEMP_DANGER = 90

/** Warning colours: amber and red, softened to sit with the muted palette. */
export const LEVEL_COLOR: Record<Level, string> = { warn: '#d4a35a', danger: '#d9675e' }

export type Warning = { id: string; field: 'value' | 'temp'; level: Level; text: string }

const pct = (used: number, total: number) => (total > 0 ? (used / total) * 100 : 0)

function byShare(share: number, red: number, band: number): Level | undefined {
  if (share >= red) return 'danger'
  if (share >= red - band) return 'warn'
  return undefined
}

function byTemp(t: number | undefined): Level | undefined {
  if (t === undefined || !Number.isFinite(t)) return undefined
  if (t >= TEMP_DANGER) return 'danger'
  if (t >= TEMP_WARN) return 'warn'
  return undefined
}

export const gib = (b: number) => `${(b / 1073741824).toFixed(1)} GiB`

/** Bytes with SI prefixes, as the bar prints them, but spelt out for a reader. */
export function si(b: number, unit = 'B'): string {
  const u = ['', 'k', 'M', 'G', 'T']
  let i = 0
  while (b >= 1000 && i < u.length - 1) {
    b /= 1000
    i += 1
  }
  return `${b >= 100 || i === 0 ? Math.round(b) : b.toFixed(1)} ${u[i]}${unit}`
}

/** Every figure past its amber or red line, keyed by the bar's metric ids. */
export function warnings(raw: Raw, th: Thresholds): Warning[] {
  const out: Warning[] = []
  const share = (id: string, name: string, used: number, total: number, red: number, band: number) => {
    const level = byShare(pct(used, total), red, band)
    if (level) out.push({ id, field: 'value', level, text: `${name} at ${Math.round(pct(used, total))}% (${gib(used)} of ${gib(total)}; red at ${red}%)` })
  }
  const temp = (id: string, name: string, t: number | undefined) => {
    const level = byTemp(t)
    if (level) out.push({ id, field: 'temp', level, text: `${name} temperature ${Math.round(t!)} °C (red at ${TEMP_DANGER} °C)` })
  }
  temp('cpu', 'CPU', raw.cpu?.temp)
  if (raw.mem) share('mem', 'RAM', raw.mem.used, raw.mem.total, th.memWarn, 10)
  if (raw.swap && raw.swap.total > 0) share('swap', 'Swap', raw.swap.used, raw.swap.total, th.memWarn, 10)
  if (raw.gpu) {
    temp('gpu', 'GPU', raw.gpu.temp)
    share('vram', 'VRAM', raw.gpu.vramUsed, raw.gpu.vramTotal, th.memWarn, 10)
  }
  for (const d of raw.disks) {
    if (d.total) share(`disk:${d.name}`, `Disk ${d.name} space`, d.used ?? 0, d.total, th.diskWarn, 5)
  }
  return out
}

/** A stable key of the warnings, so a note to Claude is sent only when they change. */
export const warningKey = (ws: readonly Warning[]) =>
  ws
    .map(w => `${w.id}/${w.field}/${w.level}`)
    .sort()
    .join(',')

/** The note added beside a prompt when the set of warnings changes. */
export function warningNote(ws: readonly Warning[], tool: string): string {
  if (ws.length === 0) return 'resmon: the earlier system resource warnings have cleared.'
  const red = ws.filter(w => w.level === 'danger').map(w => w.text)
  const amber = ws.filter(w => w.level === 'warn').map(w => w.text)
  const parts = [red.length ? `near or past the limit: ${red.join('; ')}` : '', amber.length ? `getting high: ${amber.join('; ')}` : '']
  return `resmon system resource warning, ${parts.filter(Boolean).join('. ')}. Check the ${tool} tool before starting memory- or disk-heavy work.`
}

/** The plain-text report the tool returns. */
export function report(raw: Raw | undefined, th: Thresholds, now: number, intervalMs: number, problem?: string): string {
  if (raw === undefined) {
    return problem ? `System resources are unavailable: ${problem}` : 'No sample yet: the first reading arrives within a few seconds.'
  }
  const age = Math.max(0, Math.round((now - raw.at) / 1000))
  const L: string[] = [`System resources of the whole machine (${raw.platform}; sampled ${age} s ago, every ${intervalMs / 1000} s):`]
  if (raw.cpu) L.push(`CPU: ${Math.round(raw.cpu.load * 100)}% load${raw.cpu.temp !== undefined ? `, ${Math.round(raw.cpu.temp)} °C` : ''}`)
  if (raw.mem) {
    const { used, total } = raw.mem
    L.push(`RAM: ${gib(used)} of ${gib(total)} in use (${Math.round(pct(used, total))}%), ${gib(total - used)} available`)
  }
  L.push(raw.swap && raw.swap.total > 0 ? `Swap: ${gib(raw.swap.used)} of ${gib(raw.swap.total)} in use` : 'Swap: none configured')
  if (raw.gpu) {
    const g = raw.gpu
    L.push(
      `GPU (${g.name}): ${Math.round(g.util)}% utilisation${g.temp !== undefined ? `, ${Math.round(g.temp)} °C` : ''}; ` +
        `VRAM ${gib(g.vramUsed)} of ${gib(g.vramTotal)} (${Math.round(pct(g.vramUsed, g.vramTotal))}%)`,
    )
  } else {
    L.push('GPU: no NVIDIA GPU readable (nvidia-smi absent or failing)')
  }
  if (raw.disks.length) {
    L.push('Disks:')
    for (const d of raw.disks) {
      const io = d.write === undefined ? `read + write ${si(d.read, 'B/s')}` : `read ${si(d.read, 'B/s')}, write ${si(d.write, 'B/s')}`
      const sp = d.total ? `; space ${si(d.used ?? 0)} of ${si(d.total)} used (${Math.round(pct(d.used ?? 0, d.total))}%)` : ''
      L.push(`  ${d.name}${d.model ? ` (${d.model})` : ''}: ${io}${sp}`)
    }
  }
  if (raw.nets.length) {
    L.push('Network (connected interfaces):')
    for (const n of raw.nets) {
      L.push(`  ${n.label} (${n.id}): down ${si(n.rx, 'B/s')}, up ${si(n.tx, 'B/s')}${n.speedMb ? `, link ${n.speedMb} Mb/s` : ''}`)
    }
  }
  const ws = warnings(raw, th)
  L.push(ws.length ? `Warnings: ${ws.map(w => `${w.level === 'danger' ? 'RED' : 'amber'} ${w.text}`).join('; ')}` : 'Warnings: none')
  if (problem) L.push(`Note: ${problem}`)
  return L.join('\n')
}
