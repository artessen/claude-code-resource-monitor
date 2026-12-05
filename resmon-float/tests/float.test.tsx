import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { netRate, temp } from '../hooks/units'

// Cast where called: the tool joins the generated MCP types only once the mod has loaded.
const TOOL = 'mcp__resmon-float__system_resources'

const LINUX: Record<string, string> = {
  '/proc/stat': 'cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 0 1 8 0 0 0 0 0 0\n',
  '/proc/meminfo': 'MemTotal:       16777216 kB\nMemAvailable:    8388608 kB\nSwapTotal:       1048576 kB\nSwapFree:         524288 kB\n',
  '/proc/diskstats': ' 259       0 nvme0n1 1 0 2048 0 1 0 4096 0 0 0 0 0 0 0 0 0 0\n',
  '/sys/block/nvme0n1/size': '1953525168\n',
  '/sys/class/hwmon/hwmon0/name': 'k10temp\n',
  '/sys/class/hwmon/hwmon0/temp1_input': '34000\n',
  '/proc/net/dev': 'Inter-|\n face |\nwlp38s0: 1000 10 0 0 0 0 0 0 500 5 0 0 0 0 0 0\n',
  '/sys/class/net/wlp38s0/operstate': 'up\n',
}

// 15.2 of 16 GiB in use: past the default red line of 90%.
const FULL_MEM = 'MemTotal:       16777216 kB\nMemAvailable:     838861 kB\nSwapTotal:       0 kB\nSwapFree:        0 kB\n'

// Two Windows frames 2 s apart: disk 0 reads 4 MB and writes 2 MB in between, Wi-Fi receives 1 MB.
const WINDOWS = [
  'diskinfo 0 1000204886016 Samsung SSD 980 1TB\n',
  't 10000\ncpu 12\nmem 8388608 16777216\nswap 0 4194304\ndio 0 1000000 500000\n',
  'dspace 0 400000000000 1000000000000\nnet 12 wifi 5000000 100000 866\nend\n',
  't 12000\ncpu 30 - 8\nmem 8400000 16777216\nswap 0 4194304\ndio 0 5000000 2500000\nnet 12 wifi 6000000 120000 866\nend\n',
]

// Two macOS frames 2 s apart, as the sh sampler prints them: no read/write split for disks.
const MACOS = [
  'netkind en0 wifi\n',
  't 20000\ncpu 7.5\nmem 6291456 16777216\nswap 524288 2097152\ndio disk0 1048576000 -\nnet en0 - 1000 2000 -\nend\n',
  't 22000\ncpu 9.0\nmem 6300000 16777216\nswap 524288 2097152\ndio disk0 1050673152 -\nnet en0 - 3000 2500 -\nend\n',
]

const done = { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
const run = (stdout: string) => ({ value: { ...done, exitCode: 0, stdout } })

const HINT = {
  plugin: 'resmon-float',
  component: 'PromptHint',
  requestId: 'hint',
  props: { isDraft: false, isWorking: false, hint: '' },
} as const

// Sampling runs on after session.start; give it a moment to finish.
async function settle() {
  const { setTimeout: wait } = globalThis as unknown as { setTimeout: (fn: () => void, ms: number) => unknown }
  await new Promise<void>(resolve => wait(resolve, 150))
}

function world(on: On, opts: { files?: Record<string, string>; platform?: string; chunks?: readonly string[]; saved?: object } = {}) {
  const files = opts.files ?? LINUX
  const spawned: string[][] = []
  on('fs.read', (_, e) => {
    const text = files[e.path]
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  on('process.run', (_, e) =>
    e.argv[0] === 'nvidia-smi'
      ? run(e.argv.some(a => a.includes('name')) ? 'RTX\n' : '7, 722, 12288, 23\n')
      : { value: done },
  )
  on('process.spawn', async function* (_, e) {
    spawned.push([...e.argv])
    for (const text of opts.chunks ?? []) yield { stream: 'stdout' as const, text }
    return { value: { code: 0, signal: null } }
  })
  on('session.info', () => ({ value: { platform: opts.platform ?? 'linux' } as never }))
  on('store.get', (_, e) => ({ value: e.key === 'cfg' ? opts.saved : undefined }) as never)
  on('store.set', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'resmon-float' } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__resmon-float__${e.name}` } }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 1000 }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  return spawned
}

test('the bar draws every resource on one line', async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...HINT, surface })
    for (const label of [/CPU/, /RAM/, /SWAP/]) {
      expect(await ui.find({ type: 'Text', text: label })).toBeTruthy()
    }
    await ui.unmount()
  }
})

test('the tool reports the whole machine for Claude', async ($, on) => {
  world(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const out = (await $.tool.call({ tool: TOOL } as never)) as { result?: string }
  expect(out.result).toMatch(/RAM: 8\.0 GiB of 16\.0 GiB in use \(50%\), 8\.0 GiB available/)
  expect(out.result).toMatch(/Swap: 0\.5 GiB of 1\.0 GiB in use/)
  expect(out.result).toMatch(/GPU \(RTX\): 7% utilisation, 23 °C; VRAM 0\.7 GiB of 12\.0 GiB/)
  expect(out.result).toMatch(/nvme0n1/)
  expect(out.result).toMatch(/wifi \(wlp38s0\)/)
  expect(out.result).toMatch(/Warnings: none/)
})

test('memory past its line turns red and tells Claude once', async ($, on) => {
  world(on, { files: { ...LINUX, '/proc/meminfo': FULL_MEM } })
  const sent: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    sent.push(e.context)
    return { text: e.text }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...HINT, surface: 'desktop' })
  // Text matching is by substring, so the outer slot matches too: look for the coloured value among all.
  const hits = await ui.findAll({ type: 'Text', text: ' 15.2G' })
  expect(hits.some(h => h.props.color === '#d9675e')).toBe(true)
  await ui.unmount()
  await $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'composer' } })
  await $.prompt.submit({ text: 'again', wait: false, origin: { kind: 'composer' } })
  expect(sent[0]?.[0]).toMatch(/RAM at 95%/)
  expect(sent[1]?.length ?? 0).toBe(0)
  const out = (await $.tool.call({ tool: TOOL } as never)) as { result?: string }
  expect(out.result).toMatch(/Warnings: RED RAM at 95%/)
})

test('Windows: the PowerShell sampler feeds the bar and the tool', async ($, on) => {
  const spawned = world(on, { platform: 'windows', chunks: WINDOWS })
  await $.session.start({ cwd: 'C:\\', surface: 'desktop', isInteractive: true })
  await settle()
  expect(spawned[0]?.[0]).toBe('powershell.exe')
  const out = (await $.tool.call({ tool: TOOL } as never)) as { result?: string }
  expect(out.result).toMatch(/CPU: 30% load/)
  expect(out.result).toMatch(/disk0 \(Samsung SSD 980 1TB\): read 2\.0 MB\/s, write 1\.0 MB\/s; space 400 GB of 1\.0 TB used \(40%\)/)
  expect(out.result).toMatch(/wifi \(12\): down 500 kB\/s, up 10\.0 kB\/s, link 866 Mb\/s/)
  const ui = await $.ui.mount({ ...HINT, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'disk0' })).toBeTruthy()
  await ui.unmount()
})

test('macOS: the sh sampler gives disks one combined rate', async ($, on) => {
  const spawned = world(on, { platform: 'macos', chunks: MACOS })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await settle()
  expect(spawned[0]?.[0]).toBe('sh')
  const out = (await $.tool.call({ tool: TOOL } as never)) as { result?: string }
  expect(out.result).toMatch(/CPU: 9% load/)
  expect(out.result).toMatch(/Swap: 0\.5 GiB of 2\.0 GiB in use/)
  expect(out.result).toMatch(/disk0: read \+ write 1\.0 MB\/s/)
  expect(out.result).toMatch(/wifi \(en0\): down 1\.0 kB\/s, up 250 B\/s/)
  expect(out.result).toMatch(/sampler stopped/)
})

test('units: binary prefixes, bits, Fahrenheit and per-core CPU change the bar, not the report', async ($, on) => {
  world(on, { platform: 'windows', chunks: WINDOWS, saved: { prefix: 'binary', netBits: true, tempUnit: 'F', cpuNormalise: false } })
  await $.session.start({ cwd: 'C:\\', surface: 'desktop', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ ...HINT, surface: 'terminal' })
  // 30% over 8 cores; 8.0 GiB; disk 0 reads 2,000,000 B/s (1.9 MiB/s) and writes 1,000,000 B/s (977 KiB/s).
  for (const text of ['240%', '8.0Gi', 'R  2Mi', 'W977Ki']) {
    expect(await ui.find({ type: 'Text', text })).toBeTruthy()
  }
  await ui.unmount()
  const out = (await $.tool.call({ tool: TOOL } as never)) as { result?: string }
  expect(out.result).toMatch(/CPU: 30% load/)
  expect(out.result).toMatch(/RAM: 8\.0 GiB/)
})

test('units: temperatures and bit rates', () => {
  const u = { prefix: 'auto', netBits: true, tempUnit: 'F', cpuNormalise: true } as const
  expect(temp(34, u)).toBe('93°F')
  expect(temp(34, { ...u, tempUnit: 'K' })).toBe('307K')
  expect(netRate(500000, u)).toBe('4Mb')
  expect(netRate(500000, { ...u, netBits: false })).toBe('500K')
})
