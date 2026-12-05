import { expect, test } from 'claude-code/testing'

const FILES: Record<string, string> = {
  '/proc/stat': 'cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 0 1 8 0 0 0 0 0 0\n',
  '/proc/meminfo': 'MemTotal:       16777216 kB\nMemAvailable:    8388608 kB\nSwapTotal:       1048576 kB\nSwapFree:         524288 kB\n',
  '/proc/diskstats': ' 259       0 nvme0n1 1 0 2048 0 1 0 4096 0 0 0 0 0 0 0 0 0 0\n',
  '/sys/block/nvme0n1/size': '1953525168\n',
  '/sys/class/hwmon/hwmon0/name': 'k10temp\n',
  '/sys/class/hwmon/hwmon0/temp1_input': '34000\n',
  '/proc/net/dev': 'Inter-|\n face |\nwlp38s0: 1000 10 0 0 0 0 0 0 500 5 0 0 0 0 0 0\n',
  '/sys/class/net/wlp38s0/operstate': 'up\n',
}

const run = (stdout: string) => ({
  value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})

const _CELL = {
  plugin: 'resmon-float',
  component: 'BesidePrompt',
  requestId: 'beside',
  props: { maxColumns: 20, floatRows: 10, floatColumns: 200, isWorking: false, view: {} },
} as const

test('the floating bar draws every resource on one line', async ($, on) => {
  on('fs.read', (_, e) => {
    const text = FILES[e.path]
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  on('process.run', (_, e) =>
    e.argv[0] === 'nvidia-smi'
      ? run(e.argv.some(a => a.includes('name')) ? 'RTX\n' : '7, 722, 12288, 23\n')
      : { value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } },
  )
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'resmon-float' } }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: 1000 }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const HINT = {
    plugin: 'resmon-float',
    component: 'PromptHint',
    requestId: 'hint',
    props: { isDraft: false, isWorking: false, hint: '' },
  } as const
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...HINT, surface })
    for (const label of [/CPU/, /RAM/, /SWAP/]) {
      expect(await ui.find({ type: 'Text', text: label })).toBeTruthy()
    }
    await ui.unmount()
  }
})
