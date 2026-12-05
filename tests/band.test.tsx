import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

// Cast where called: the tool joins the generated MCP types only once the mod has loaded.
const TOOL = 'mcp__resmon__system_resources'

const FILES: Record<string, string> = {
  '/proc/stat': 'cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 0 1 8 0 0 0 0 0 0\ncpu1 1 0 1 8 0 0 0 0 0 0\n',
  '/proc/meminfo': 'MemTotal:       16777216 kB\nMemAvailable:    8388608 kB\nSwapTotal:       1048576 kB\nSwapFree:         524288 kB\n',
  '/proc/diskstats': ' 259       0 nvme0n1 1 0 2048 0 1 0 4096 0 0 0 0 0 0 0 0 0 0\n 259       1 nvme0n1p1 1 0 2048 0 1 0 4096 0 0 0 0 0 0 0 0 0 0\n',
  '/sys/block/nvme0n1/size': '1953525168\n',
  '/sys/block/nvme0n1/device/model': 'Samsung SSD 980 1TB\n',
  '/sys/class/hwmon/hwmon0/name': 'k10temp\n',
  '/sys/class/hwmon/hwmon0/temp1_input': '34000\n',
  '/proc/net/dev': 'Inter-|\n face |\n    lo: 1 1 0 0 0 0 0 0 1 1 0 0 0 0 0 0\nwlp38s0: 1000 10 0 0 0 0 0 0 500 5 0 0 0 0 0 0\n',
  '/sys/class/net/wlp38s0/operstate': 'up\n',
}

const BAND = {
  plugin: 'resmon',
  component: 'AbovePrompt',
  requestId: 'band',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 200,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

const PANE = {
  plugin: 'resmon',
  component: 'Pane',
  requestId: 'resmon-settings',
  props: {
    title: 'Resource monitor',
    isFocused: false,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

test('the band shows sampled resources and the pane hides one', async ($, on) => {
  on('fs.read', (_, e) => {
    const text = FILES[e.path]
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  on('process.run', (_, e) =>
    e.argv[0] === 'lsblk'
      ? { value: { exitCode: 0, stdout: JSON.stringify({ blockdevices: [{ name: 'nvme0n1', type: 'disk', children: [{ name: 'nvme0n1p1', type: 'part', fsused: 156e9, fssize: 983e9 }] }] }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
      : e.argv.some(a => a.includes('name'))
      ? { value: { exitCode: 0, stdout: 'NVIDIA GeForce RTX 3060\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
      : { value: { exitCode: 0, stdout: '7, 722, 12288, 23\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } },
  )
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'resmon' } }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 1000 }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  stubs(on)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    expect((await band.find({ type: 'Text', text: /CPU/ }))?.text).toContain('34°C')
    expect((await band.find({ type: 'Text', text: /RAM/ }))?.text).toContain('8.0G')
    expect((await band.find({ type: 'Text', text: /GPU/ }))?.text).toContain('7%')
    expect((await band.find({ type: 'Text', text: /VRAM/ }))?.text).toContain('0.7G')
    expect((await band.find({ type: 'Text', text: /CPU/ }))?.text).not.toContain('T ')
    expect(await band.find({ type: 'Text', text: /nvme0n1 / })).toBeTruthy()
    expect(await band.find({ type: 'Text', text: /nvme0n1p1/ })).toBeFalsy()
    expect(await band.find({ type: 'Text', text: /wifi/ })).toBeTruthy()
    expect((await band.find({ type: 'Text', text: /SWAP/ }))?.text).toContain('0.5G')
    expect(await band.find({ type: 'Text', text: /│/ })).toBeTruthy()
    await band.unmount()
  }

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'kind-cpu' })
  await pane.press({ key: 'dspace-usedTotal' })
  await pane.press({ key: 'dio' })
  await pane.press({ key: 'up-net:wlp38s0' })
  await pane.unmount()

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: /CPU/ })).toBeFalsy()
  expect(await band.find({ type: 'Text', text: /RAM/ })).toBeTruthy()
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const disk = (await band.find({ type: 'Text', text: /nvme0n1 / }))?.text ?? ''
  expect(disk).toContain('156G/983G')
  expect(disk).not.toContain('W')
  const order = (await band.find({ type: 'Text', text: /wifi/ })) && (await band.find({ type: 'Text', text: /nvme0n1 / }))
  expect(order).toBeTruthy()
  await band.press({ key: 'resmon-config' })
  await band.unmount()
})

function stubs(on: On) {
  on('tool.register', (_, e) => ({ value: { tool: `mcp__resmon__${e.name}` } }))
  on('session.info', () => ({ value: { platform: 'linux' } as never }))
}

// Sampling runs on after session.start; give it a moment to finish.
async function settle() {
  const { setTimeout: wait } = globalThis as unknown as { setTimeout: (fn: () => void, ms: number) => unknown }
  await new Promise<void>(resolve => wait(resolve, 150))
}

test('a nearly full disk turns red, tells Claude once, and the tool reports it', async ($, on) => {
  const ok = { exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
  on('fs.read', (_, e) => {
    const text = FILES[e.path]
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  on('process.run', (_, e) =>
    e.argv[0] === 'lsblk'
      ? { value: { ...ok, stdout: JSON.stringify({ blockdevices: [{ name: 'nvme0n1', type: 'disk', children: [{ name: 'nvme0n1p1', type: 'part', fsused: 940e9, fssize: 983e9 }] }] }) } }
      : { value: { ...ok, exitCode: 1, stdout: '' } },
  )
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'resmon' } }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 1000 }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  stubs(on)
  const sent: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    sent.push(e.context)
    return { text: e.text }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await settle()

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  // Text matching is by substring, so the outer slot matches too: look for the coloured value among all.
  const hits = await band.findAll({ type: 'Text', text: ' R   0 W   0' })
  expect(hits.some(h => h.props.color === '#d9675e')).toBe(true)
  await band.unmount()

  await $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'composer' } })
  await $.prompt.submit({ text: 'again', wait: false, origin: { kind: 'composer' } })
  expect(sent[0]?.[0]).toMatch(/Disk nvme0n1 space at 96%/)
  expect(sent[1]?.length ?? 0).toBe(0)

  const out = (await $.tool.call({ tool: TOOL } as never)) as { result?: string }
  expect(out.result).toMatch(/nvme0n1 \(Samsung SSD 980 1TB\): read 0 B\/s, write 0 B\/s; space 940 GB of 983 GB used \(96%\)/)
  expect(out.result).toMatch(/GPU: no NVIDIA GPU readable/)
  expect(out.result).toMatch(/Warnings: RED Disk nvme0n1 space at 96%/)
})
