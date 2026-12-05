export type ResmonKind = 'cpu' | 'mem' | 'swap' | 'gpu' | 'vram' | 'disk' | 'net'

export type ResmonConfig = {
  /** Resource families shown in the band. */
  kinds: Record<ResmonKind, boolean>
  /** Device ids hidden individually (e.g. "disk:sda", "net:enp37s0"). */
  hidden: string[]
  /** What each entry shows. */
  value: boolean
  max: boolean
  temp: boolean
  graph: boolean
  /** Sampling period in milliseconds. */
  intervalMs: number
  /** Sparkline length in samples. */
  graphLen: number
  /** Band text size on graphical surfaces. */
  size: 'caption' | 'footnote' | 'body'
  /** Separator between entries; '' for none. */
  sep: string
  /** Disk filesystem space: hidden, used, or used and total. */
  diskSpace: 'off' | 'used' | 'usedTotal'
  /** Disk read/write rates. */
  diskIO: boolean
  /** Entry ids in display order; unlisted ones follow in their natural order. */
  order: string[]
  /** Paint a solid background behind the floating bar. */
  solid: boolean
  /** Where the bar is drawn: the row under the model row, or floating above the message box. */
  placement: 'below' | 'float'
  /** Colour figures amber, then red, near their limits. */
  warn: boolean
  /** RAM, swap and VRAM turn red at this % in use (amber from 10 points below). */
  memWarn: number
  /** Disk filesystem space turns red at this % used (amber from 5 points below). */
  diskWarn: number
  /** Add a note beside the next prompt when a warning starts or clears. */
  tellClaude: boolean
  /** Size prefixes in the bar: auto (memory binary shown as G, disks and rates decimal), decimal, or binary (Ki, Mi, Gi). */
  prefix: 'auto' | 'decimal' | 'binary'
  /** Network rates in bits per second. */
  netBits: boolean
  /** Temperature unit in the bar. */
  tempUnit: 'C' | 'F' | 'K'
  /** CPU load over all cores (100% = every core busy); off, 100% per busy core. */
  cpuNormalise: boolean
}

export type ResmonMetric = {
  id: string
  kind: ResmonKind
  label: string
  value: string
  max: string
  temp: string
  /** Disks only: filesystem space used and total, formatted. */
  space?: { used: string; total: string }
  /** Warning level of the value (RAM, swap, VRAM, disk space), when past its amber line. */
  level?: 'warn' | 'danger'
  /** Warning level of the temperature. */
  tempLevel?: 'warn' | 'danger'
  /** Recent load, each sample 0..1. */
  hist: number[]
}

declare module 'claude-code' {
  interface PluginState {
    'resmon-float': {
      cfg: Shaped<ResmonConfig>
      metrics: ResmonMetric[]
    }
  }
}
