// Windows and macOS sampling. A mod has no native API for system counters, so one long-lived
// child (PowerShell on Windows, sh on macOS) prints a reading every interval; Linux needs none,
// as the mod reads /proc and /sys itself. The scripts' line protocol, one reading per frame:
//
//   diskinfo <id> <bytes> <model...>       once, before the first frame
//   netkind <id> <wifi|eth>                once, before the first frame
//   t <ms>                                 opens a frame (the script's wall clock)
//   cpu <load %> [<°C|-> [<logical cores>]]
//   mem <used KiB> <total KiB>
//   swap <used KiB> <total KiB>
//   dio <id> <read bytes> <write bytes|->  cumulative since boot; '-' when only a total exists
//   dspace <id> <used bytes> <total bytes> filesystem space, not sent every frame
//   net <id> <kind|-> <rx bytes> <tx bytes> <link Mb/s|->  cumulative since boot
//   end                                    closes the frame
//
// The pattern of one long-lived sampler and its parent-side parsing follows primelogiclabio's
// claude-resource-monitor (MIT); the scripts and the protocol are this mod's own.

import type { Raw } from './report'

export type Frame = {
  t: number
  cpu?: { load: number; temp?: number; cores?: number }
  mem?: { used: number; total: number }
  swap?: { used: number; total: number }
  dio: Record<string, { r: number; w?: number }>
  net: Record<string, { kind?: string; rx: number; tx: number; speed?: number }>
}

const num = (s: string | undefined) => {
  const n = Number(s)
  return s !== undefined && s !== '-' && s !== '' && Number.isFinite(n) ? n : undefined
}

// Windows numbers disks 0, 1, ...; name them disk0, disk1 like macOS does.
const diskName = (id: string) => (/^\d+$/.test(id) ? `disk${id}` : id)

/** Folds the sampler's lines into frames, keeping the static facts and the last disk space. */
export class FrameReader {
  disks: Record<string, { bytes: number; model: string }> = {}
  netKind: Record<string, string> = {}
  space: Record<string, { used: number; total: number }> = {}
  private cur: Frame | null = null

  push(line: string): Frame | null {
    const [tag, ...f] = line.trim().split(/\s+/)
    if (!tag) return null
    if (tag === 'diskinfo' && f[0]) {
      this.disks[diskName(f[0])] = { bytes: num(f[1]) ?? 0, model: f.slice(2).join(' ') }
    } else if (tag === 'netkind' && f[0] && f[1]) {
      this.netKind[f[0]] = f[1]
    } else if (tag === 't') {
      this.cur = { t: num(f[0]) ?? 0, dio: {}, net: {} }
    } else if (tag === 'dspace' && f[0]) {
      const used = num(f[1])
      const total = num(f[2])
      if (used !== undefined && total) this.space[diskName(f[0])] = { used, total }
    } else if (this.cur !== null) {
      const c = this.cur
      if (tag === 'cpu') {
        const load = num(f[0])
        if (load !== undefined) c.cpu = { load: Math.min(1, Math.max(0, load / 100)), temp: num(f[1]), cores: num(f[2]) }
      } else if (tag === 'mem' || tag === 'swap') {
        const used = num(f[0])
        const total = num(f[1])
        if (used !== undefined && total !== undefined) c[tag] = { used: used * 1024, total: total * 1024 }
      } else if (tag === 'dio' && f[0]) {
        const r = num(f[1])
        if (r !== undefined) c.dio[diskName(f[0])] = { r, w: num(f[2]) }
      } else if (tag === 'net' && f[0]) {
        const rx = num(f[2])
        const tx = num(f[3])
        if (rx !== undefined && tx !== undefined) {
          c.net[f[0]] = { kind: f[1] === '-' ? undefined : f[1], rx, tx, speed: num(f[4]) }
        }
      } else if (tag === 'end') {
        this.cur = null
        return c
      }
    }
    return null
  }
}

/** Splits streamed text into whole lines, keeping a partial last line for the next piece. */
export function lines(buffer: string, text: string): { lines: string[]; rest: string } {
  const all = (buffer + text).split(/\r?\n/)
  const rest = all.pop() ?? ''
  return { lines: all, rest }
}

/** One reading from a frame and the one before it: rates are counter growth over the frames' clock. */
export function toRaw(frame: Frame, prev: Frame | null, reader: FrameReader, platform: string): Raw {
  const dt = prev ? (frame.t - prev.t) / 1000 : 0
  const rate = (now: number, before: number | undefined) => (before !== undefined && dt > 0 ? Math.max(0, (now - before) / dt) : 0)
  const names = new Set([...Object.keys(reader.disks), ...Object.keys(frame.dio)])
  const disks: Raw['disks'] = [...names].sort().map(name => {
    const io = frame.dio[name]
    const o = prev?.dio[name]
    return {
      name,
      model: reader.disks[name]?.model ?? '',
      read: io ? rate(io.r, o?.r) : 0,
      write: io?.w === undefined ? undefined : rate(io.w, o?.w),
      used: reader.space[name]?.used,
      total: reader.space[name]?.total,
    }
  })
  const nets: Raw['nets'] = Object.entries(frame.net).map(([id, n]) => ({
    id,
    label: n.kind ?? reader.netKind[id] ?? (id.startsWith('w') ? 'wifi' : 'eth'),
    rx: rate(n.rx, prev?.net[id]?.rx),
    tx: rate(n.tx, prev?.net[id]?.tx),
    speedMb: n.speed && n.speed > 0 ? n.speed : undefined,
  }))
  return { at: frame.t, platform, cpu: frame.cpu, mem: frame.mem, swap: frame.swap, disks, nets }
}

// ---------- Windows: PowerShell 5.1 or later, CIM classes only (not localised, no admin rights) ----------

export function windowsArgv(intervalSeconds: number): string[] {
  const iv = Math.max(2, Math.round(intervalSeconds))
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$ProgressPreference = 'SilentlyContinue'",
    'foreach ($d in (Get-CimInstance Win32_DiskDrive)) { "diskinfo $($d.Index) $([int64]$d.Size) $($d.Model)" }',
    '$k = 0',
    `$every = [Math]::Max(1, [int](30 / ${iv}))`,
    'while ($true) {',
    '  "t $([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"',
    '  "cpu $([int]((Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average)) - $([Environment]::ProcessorCount)"',
    '  $os = Get-CimInstance Win32_OperatingSystem',
    '  "mem $([int64]$os.TotalVisibleMemorySize - [int64]$os.FreePhysicalMemory) $([int64]$os.TotalVisibleMemorySize)"',
    '  $pf = @(Get-CimInstance Win32_PageFileUsage)',
    '  if ($pf.Count -gt 0) { "swap $([int64](($pf | Measure-Object -Property CurrentUsage -Sum).Sum) * 1024) $([int64](($pf | Measure-Object -Property AllocatedBaseSize -Sum).Sum) * 1024)" }',
    '  foreach ($p in (Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk)) {',
    "    if ($p.Name -eq '_Total') { continue }",
    "    \"dio $(($p.Name -split ' ')[0]) $($p.DiskReadBytesPersec) $($p.DiskWriteBytesPersec)\"",
    '  }',
    '  if ($k % $every -eq 0) {',
    '    foreach ($dd in (Get-CimInstance Win32_DiskDrive)) {',
    '      $u = [int64]0; $s = [int64]0',
    '      foreach ($pa in (Get-CimAssociatedInstance -InputObject $dd -ResultClassName Win32_DiskPartition)) {',
    '        foreach ($ld in (Get-CimAssociatedInstance -InputObject $pa -ResultClassName Win32_LogicalDisk)) {',
    '          $s += [int64]$ld.Size; $u += [int64]$ld.Size - [int64]$ld.FreeSpace',
    '        }',
    '      }',
    '      if ($s -gt 0) { "dspace $($dd.Index) $u $s" }',
    '    }',
    '  }',
    "  foreach ($a in (Get-NetAdapter -Physical | Where-Object Status -eq 'Up')) {",
    '    $st = Get-NetAdapterStatistics -Name $a.Name',
    "    $kind = if ($a.PhysicalMediaType -match '802\\.11|Wireless') { 'wifi' } else { 'eth' }",
    '    "net $($a.ifIndex) $kind $($st.ReceivedBytes) $($st.SentBytes) $([int64]($a.ReceiveLinkSpeed / 1000000))"',
    '  }',
    '  "end"',
    '  [Console]::Out.Flush()',
    '  $k += 1',
    `  Start-Sleep -Seconds ${iv}`,
    '}',
  ].join('\n')
  // -EncodedCommand (UTF-16LE, base64) so no quote in the script depends on how the host quotes a command line.
  return ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', utf16Base64(script)]
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** The base64 of `text` as UTF-16LE, which PowerShell's -EncodedCommand reads. */
export function utf16Base64(text: string): string {
  const bytes: number[] = []
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    bytes.push(c & 0xff, c >> 8)
  }
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0
    const b = bytes[i + 1]
    const c = bytes[i + 2]
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0)
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!
    out += b === undefined ? '=' : B64[(n >> 6) & 63]!
    out += c === undefined ? '=' : B64[n & 63]!
  }
  return out
}

// ---------- macOS: sh with top, vm_stat, sysctl, iostat, netstat (all in the base system) ----------

// top samples the CPU over one second, so the loop sleeps one second less than the interval.
// Memory in use follows Activity Monitor's "Memory Used": active + wired + compressed pages.
// iostat -I gives cumulative MB per disk without a read/write split.
const MAC_SCRIPT = `
iv="$1"
pg=$(vm_stat | awk '/page size of/ {print $8}')
tot=$(sysctl -n hw.memsize)
nc=$(sysctl -n hw.logicalcpu)
networksetup -listallhardwareports 2>/dev/null | awk '/^Hardware Port:/ {p = $0} /^Device:/ {print "netkind", $2, (p ~ /Wi-Fi|AirPort/ ? "wifi" : "eth")}'
while :; do
  echo "t $(($(date +%s) * 1000))"
  top -l 2 -n 0 -s 1 | awk -v nc="$nc" '/^CPU usage/ {u = $3 + 0; s = $5 + 0} END {print "cpu", u + s, "-", nc}'
  vm_stat | awk -v pg="$pg" -v tot="$tot" '/^Pages active/ {a = $3 + 0} /^Pages wired down/ {w = $4 + 0} /occupied by compressor/ {c = $5 + 0} END {printf "mem %d %d\\n", (a + w + c) * pg / 1024, tot / 1024}'
  sysctl -n vm.swapusage | awk 'function k(s) {n = s + 0; if (s ~ /G$/) n *= 1048576; else if (s ~ /M$/) n *= 1024; return n} {printf "swap %d %d\\n", k($6), k($3)}'
  iostat -Id -n 16 | awk 'NR == 1 {for (i = 1; i <= NF; i++) n[i] = $i; c = NF} NR == 3 {for (i = 1; i <= c; i++) printf "dio %s %.0f -\\n", n[i], $(3 * i) * 1048576}'
  netstat -ibn | awk '$3 ~ /^<Link#/ && $1 !~ /^(lo|utun|awdl|llw|bridge|gif|stf|anpi|ap)/ {print $1, $(NF - 4), $(NF - 1)}' | sort -u | while read -r n rx tx; do
    if ifconfig "$n" 2>/dev/null | grep -q 'status: active'; then echo "net $n - $rx $tx -"; fi
  done
  echo end
  sleep $(( iv > 1 ? iv - 1 : 1 ))
done
`

export function macArgv(intervalSeconds: number): string[] {
  return ['sh', '-c', MAC_SCRIPT, 'resmon', String(Math.max(1, Math.round(intervalSeconds)))]
}
