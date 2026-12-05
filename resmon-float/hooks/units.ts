// How the bar prints sizes, rates, temperatures and CPU load, per the Units settings.
// Only the bar follows these: the report Claude reads keeps GiB, decimal rates and °C,
// so its figures stay comparable whatever the settings.

export type Units = {
  /** auto: memory in binary GiB shown as G, disks and rates decimal; or all decimal; or all binary (Ki, Mi, Gi). */
  prefix: 'auto' | 'decimal' | 'binary'
  /** Network rates in bits per second (always decimal prefixes, as link speeds are). */
  netBits: boolean
  tempUnit: 'C' | 'F' | 'K'
  /** CPU load as a share of the whole processor (100% = all cores busy); off, 100% per busy core. */
  cpuNormalise: boolean
}

const GIB = 1073741824

/** A count with prefixes: base 1000 (K, M, G, T) or 1024 (Ki, Mi, Gi, Ti). */
function scaled(n: number, base: 1000 | 1024, digits: number): string {
  const u = base === 1024 ? ['', 'Ki', 'Mi', 'Gi', 'Ti'] : ['', 'K', 'M', 'G', 'T']
  let i = 0
  while (n >= base && i < u.length - 1) {
    n /= base
    i += 1
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(digits)}${u[i]}`
}

/** RAM, swap and VRAM, always in the gigabyte range so the column keeps its width. */
export function memSize(b: number, u: Units, digits = 1): string {
  if (u.prefix === 'decimal') return `${(b / 1e9).toFixed(digits)}G`
  return `${(b / GIB).toFixed(digits)}${u.prefix === 'binary' ? 'Gi' : 'G'}`
}

/** Disk space. */
export function diskSize(b: number, u: Units): string {
  return scaled(b, u.prefix === 'binary' ? 1024 : 1000, 1)
}

/** Disk throughput in bytes per second, without the unit letter (the label says R or W). */
export function diskRate(b: number, u: Units): string {
  return b < 1 ? '0' : scaled(b, u.prefix === 'binary' ? 1024 : 1000, 0)
}

/** Network throughput: bytes (M) or bits (Mb) per second. */
export function netRate(b: number, u: Units): string {
  if (u.netBits) return b < 1 ? '0b' : `${scaled(b * 8, 1000, 0)}b`
  return b < 1 ? '0' : scaled(b, u.prefix === 'binary' ? 1024 : 1000, 0)
}

export function temp(c: number, u: Units): string {
  if (u.tempUnit === 'F') return `${Math.round((c * 9) / 5 + 32)}°F`
  if (u.tempUnit === 'K') return `${Math.round(c + 273.15)}K`
  return `${Math.round(c)}°C`
}

/** CPU load 0..1 over the whole processor; per core when not normalised and the core count is known. */
export function cpuLoad(load: number, cores: number | undefined, u: Units): string {
  return `${Math.round(load * 100 * (!u.cpuNormalise && cores ? cores : 1))}%`
}
