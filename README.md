# resmon: a resource monitor for Claude Code

`resmon` is a Claude Code mod that keeps a compact, single-line system monitor just above the prompt, so you can watch CPU, memory, GPU, disk and network load while Claude works, without leaving the session. Figures near their limits turn amber, then red, and Claude itself can read the monitor through a tool, so it can check free memory before it starts a heavy job. It runs on Linux, and experimentally on Windows and macOS. It is inspired by the VS Code extension [vscode-resource-monitor](https://github.com/chneau/vscode-resource-monitor) and by the GNOME Resources app.

![The resmon band above the Claude Code prompt](docs/band.png)

*The band in the Claude desktop app, with disks and network switched off, capacities on and graphs off.*

The repository holds two variants of the same monitor. Install one of them, not both, or you get two monitors:

| Mod | Where it draws |
| --- | --- |
| `resmon` | a band above the prompt, with its own frame (this README's main subject) |
| [`resmon-float`](#resmon-float-the-row-under-the-model-selector) | a frameless row under the model selector at the bottom of the chat, or floating just above the message box |

## What it shows

| Entry | Value | Graph |
| --- | --- | --- |
| `CPU` | total CPU load, CPU temperature (AMD `k10temp`/`zenpower` or Intel `coretemp`) | load |
| `RAM` | memory in use (total memory minus available), optionally `/total` | share in use |
| `SWAP` | swap in use, optionally `/total` | share in use |
| `GPU` | NVIDIA GPU utilisation and temperature | utilisation |
| `VRAM` | graphics memory in use, optionally `/total` | share in use |
| one entry per disk (`nvme0n1`, `sda`, …) | filesystem space used, or used/total (summed over the disk's mounted partitions), and read/write rates, each optional | read + write activity |
| one entry per connected network interface (`wifi`, `eth`) | download `↓` and upload `↑` rates, optionally link speed | traffic |

Rates are in bytes per second with SI prefixes (`K` = 1000). Disk and network graphs are scaled to the busiest moment in the visible window, with a floor (1 MB/s for disks, 100 KB/s for networks) so idle noise stays flat.

Partitions are not listed separately, and a network interface only appears while it is up, so plugging in an Ethernet cable adds an `eth` entry.

## Warnings

A figure close to its limit turns amber, and red at the limit, without moving anything on the line:

| Figure | Amber from | Red at |
| --- | --- | --- |
| RAM, swap and VRAM in use | 10 points below the red line | 90% by default (80, 85, 90 or 95%) |
| Filesystem space used on a disk | 5 points below the red line | 90% by default (85, 90 or 95%) |
| CPU and GPU temperature | 80 °C | 90 °C |

CPU and GPU load never warn, since a machine running at full load is usually doing what you asked. Disk space is checked even while the Space setting hides it, so a nearly full disk colours its read/write rates.

## Claude can read it

Each mod gives Claude a read-only tool, `system_resources`, that returns every figure of the machine in plain text: CPU load and temperature, RAM and swap in use and available, GPU utilisation, VRAM and temperature, each disk's read/write rates and filesystem space, each connected interface's rates, and the warnings. Claude uses it before starting a memory-, GPU- or disk-heavy job, when a command is slow or was killed, or when you ask how loaded the machine is. `/resmon text` prints the same report in the chat.

When a warning starts or clears, the mod also adds a one-line note beside your next prompt, so Claude learns about it without calling the tool. Nothing is added while the warnings stay the same. Switch this off under **⚙ → Warnings**.

## Requirements

- Claude Code with mod support (tested on 2.1.334, in the desktop app's Code tab and in the terminal).
- `nvidia-smi` for the GPU and VRAM entries, on any system. Without it those entries are simply absent.

| System | Status | How it reads |
| --- | --- | --- |
| Linux | tested daily | `/proc` and `/sys`, plus `lsblk` for disk space |
| Windows 10 and 11 | experimental | one PowerShell 5.1 process for the session, querying Windows' built-in system information (no administrator rights needed) |
| macOS | experimental | one `sh` process for the session, running `top`, `vm_stat`, `sysctl`, `iostat` and `netstat` from the base system |

The Windows and macOS samplers are covered by the test suite and the macOS script has been run against sample output from each macOS tool, but neither has yet run on a real Windows or macOS machine. Reports are welcome as GitHub issues. Where a sampler cannot start, `/resmon text` and the tool say why.

The mod runs only local, read-only commands and makes no network requests.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install resmon --marketplace artessen/claude-code-resource-monitor
```

Answer `y` to add the marketplace, then pick a scope (user scope makes it load in every session).

From a shell:

```bash
claude plugin install resmon --marketplace artessen/claude-code-resource-monitor
```

In the Claude desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `artessen/claude-code-resource-monitor`, then **Add plugin**. A mod installed from a terminal at the user scope also loads in the desktop app's local sessions.

For the `resmon-float` variant, use the same lines with `resmon-float` in place of `resmon`:

```
/plugin install resmon-float --marketplace artessen/claude-code-resource-monitor
```

## Use and configure

The band appears above the prompt as soon as the mod loads. Click **⚙** at its right end, or type `/resmon`, to open the settings pane beside the chat. Every change applies at once and is kept across sessions.

<img src="docs/settings.png" alt="The resmon settings pane" width="420">

### Order

Each entry has ↑ and ↓ buttons that move it one place left or right on the band. The order also sets priority: when the line is too narrow for everything, entries are left out from the end of this order and counted in a dim `+N`, so put the ones you care about most at the top. A device seen for the first time (say, `eth` when you plug in a cable) is added at the end.

### Resources

Switches for whole families of entries: **CPU**, **Memory** (`RAM`), **Swap**, **GPU** (utilisation and temperature), **GPU memory** (`VRAM`), **Disks** and **Network**. A family switched off hides all its entries, whatever the Devices section says. All are on by default.

### Devices

One switch per disk (`disk nvme0n1`, `disk sda`, …) and per connected network interface (`net wlp38s0`), to hide a single device while keeping the rest of its family, for example an archive drive that is idle most of the time. These switches take effect only while the family is on under Resources.

### Show

What each entry prints after its label. All apply to every entry that has the field.

| Option | Adds | Default |
| --- | --- | --- |
| Current value | the live figure: CPU and GPU load in %, RAM, swap and VRAM in use, network rates | on |
| Capacity / max | the total after a slash: `/60.7G` for RAM, `/48.0G` for swap, `/12G` for VRAM, link speed (`/1000Mb`) for a wired network | off |
| Temperature | CPU and GPU temperature in °C | on |
| Sparkline | a small graph of recent samples in the entry's colour | on |

### Disks

Two independent settings for disk entries:

- **Space**: *off*, *used* (`156G`), or *used / total* (`156G/983G`). The figure is the sum over the disk's mounted filesystems, refreshed every 30 s; space on unmounted partitions is not counted. Default: off.
- **Read / write rates**: `R` and `W` in bytes per second. Default: on. The disk's sparkline always shows read + write activity.

### Text size

*Small*, *medium* or *normal* text for the band. Applies to the desktop app only, terminals have a single size. Default: small.

### Separator

The mark between entries: `│`, `·`, `|`, or none (two spaces). Default: `│`.

### Units

How the bar prints its figures, after the GNOME Resources options. They change the bar only: the `system_resources` report Claude reads always gives GiB, decimal rates and °C, so its figures stay comparable whatever you choose.

- **Prefixes**: *auto* (memory in binary GiB shown as `G`, disk space and rates decimal, as most system tools print them), *decimal* (everything in kB, MB, GB), or *binary* (everything in `Ki`, `Mi`, `Gi`, e.g. `8.0Gi`, `R  2Mi`). Default: auto.
- **Temperature**: °C, °F or K. The warning lines (amber at 80 °C, red at 90 °C) stay the same temperatures, shown in the unit chosen. Default: °C.
- **Network rates in bits per second**: `4Mb` instead of `500K`, always with decimal prefixes, as link speeds are given. Default: off.
- **CPU load over all cores**: 100% means every core is busy. Turned off, 100% stands for one busy core, so a fully loaded 8-core processor reads `800%`, as `top` prints it. The sparkline stays on the whole-processor scale. Default: on.

### Warnings

**Colour figures amber, then red, near their limits** switches the warning colours (default: on). **RAM, swap, VRAM red at** and **Disk space red at** set the red lines described under [Warnings](#warnings). **Tell Claude when a warning starts or clears** switches the note beside your prompt (default: on). The `system_resources` tool reports warnings whatever these settings say.

### Refresh every

How often the values are sampled: 1, 2 or 5 seconds. On Windows the shortest interval is 2 s, as each reading costs PowerShell a fraction of a second of CPU. Default: 2 s. Each sample reads `/proc` and `/sys` and runs `nvidia-smi` once, so 1 s costs slightly more CPU.

### Graph length

How many samples each sparkline holds: 4, 6, 10 or 20, i.e. 8 s to 40 s of history at the default 2 s refresh. Default: 10.

### Commands

| Command | Does |
| --- | --- |
| `/resmon` | opens the settings pane (same as ⚙) |
| `/resmon text` | prints every figure and warning in the chat, as Claude's tool returns them |
| `/resmon off` | switches every family off, hiding the band |
| `/resmon on` | switches every family back on |
| `/resmon reset` | restores all defaults, including the order |

### When the line is too long

The band gives up detail before it gives up entries, in this order: graphs shrink to 6 and then 4 samples, then capacities, temperatures and finally graphs are dropped, and only then are whole entries left out from the end of the order.

## resmon-float: the row under the model selector

![resmon-float under the model selector](docs/float.png)

*`resmon-float` in the Claude desktop app, on its row under the model selector.*

`resmon-float` shows the same entries with the same settings, but without the band's frame. It has two placements, chosen under **⚙ → Placement**:

- **Under the model row** (default): a full-width row of its own directly under the model selector (`Opus 5.5 Medium Auto` in the desktop app), the lowest row the app gives mods. The app lays that row out from the left and draws buttons first, so the **⚙** opens the row and the entries follow it.
- **Floating above the message box**: one line floating just above the message box across the chat's width; open its settings with `/resmon-float`. The app ignores text size there, so this placement uses normal-size text, and a long message being typed can push the line out of view. **Background → Solid** paints a dark strip behind the line so chat text scrolling under it does not show through.

Everything else (Order, Resources, Devices, Show, Disks, Warnings, Separator, Refresh every, Graph length, the `system_resources` tool) works as described above. Text size applies to the row under the model row only. Its command is `/resmon-float`, with the same `text`, `on`, `off` and `reset` arguments, and its settings are kept separately from `resmon`'s.

Why not in the model row itself: the only spot a mod can draw in that row is the mode labels' slot at its right end, which the app caps at about 20 characters, so a full bar is cut off there.

## Limitations

- In the desktop app a mod can only draw inside the chat column, so neither variant can span the whole window like an editor's status bar. The padding above and below the band belongs to the app's band frame.
- `resmon-float`'s row under the model selector is left-aligned: the app ignores right alignment on that row.
- The smallest text size is the smallest the app offers to mods.
- Windows and macOS support is experimental (see [Requirements](#requirements)).
- On Windows and macOS there is no CPU temperature, as both need administrator rights for it.
- On macOS disks show one combined read + write rate (`IO`), and no filesystem space, as APFS volumes do not map onto physical disks one to one.
- One NVIDIA GPU is shown (the first `nvidia-smi` reports). AMD, Intel and Apple GPUs are not read.

## Development

Each mod is a hooks module, `hooks/register.tsx` (`resmon-float/hooks/register.tsx` for the variant, with `gear.tsx` for the floating line's clickable gear), with its state contract in `types/index.d.ts`. Two files are shared by both mods and kept identical: `hooks/sampler.ts` holds the Windows and macOS sampler scripts and the parsing of their output, `hooks/report.ts` holds the warning rules and the report Claude reads, and `hooks/units.ts` formats the bar's figures per the Units settings. To work on it, load the folder directly:

```bash
claude --plugin-dir /path/to/claude-code-resource-monitor
```

Check and test it with:

```bash
claude plugin validate /path/to/claude-code-resource-monitor
```

```bash
claude plugin test /path/to/claude-code-resource-monitor
```

```bash
claude plugin test /path/to/claude-code-resource-monitor/resmon-float
```

The first command also picks up the tests under `resmon-float/` and runs them against `resmon`, where they fail: read only its `tests/band.test.tsx` results, and test the variant with the second command.

## Acknowledgements

The approach of a single long-lived sampler process for Windows and macOS, with its output parsed on the mod's side, follows [claude-resource-monitor](https://github.com/primelogiclabio/claude-resource-monitor) by primelogiclabio (MIT), as does the idea of a tool through which Claude reads the figures. That mod measures Claude Code's own processes rather than the whole machine, so the two can be installed side by side.

## Licence

MIT, see [LICENSE](LICENSE).
