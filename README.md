# resmon: a resource monitor for Claude Code

`resmon` is a Claude Code mod that keeps a compact, single-line system monitor just above the prompt, so you can watch CPU, memory, GPU, disk and network load while Claude works, without leaving the session. It is inspired by the VS Code extension [vscode-resource-monitor](https://github.com/chneau/vscode-resource-monitor) and by the GNOME Resources app.

```
CPU   8% 33°C ▁▂▁▃ │ RAM 12.5G ▂▂▂▂ │ SWAP  4.0G ▁▁▁▁ │ GPU   0% 23°C ▁▁▂▁ │ VRAM  0.5G ▁▁▁▁ │ nvme0n1 156G/983G R   0 W129K ▁▃▁▁ │ wifi ↓  3K ↑740B ▁▇▁▁   ⚙
```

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

## Requirements

- Linux: values are read from `/proc` and `/sys`.
- `lsblk` (util-linux, present on virtually every distribution) for disk space.
- `nvidia-smi` for the GPU and VRAM entries; without it those entries are simply absent.
- Claude Code with mod support (tested on 2.1.334, in the desktop app's Code tab and in the terminal).

The mod runs only local, read-only commands (`cat`, `lsblk`, `nvidia-smi`) and makes no network requests.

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

## Use and configure

The band appears above the prompt as soon as the mod loads. Click **⚙** at its right end, or type `/resmon`, to open the settings pane:

- **Order**: move any entry up or down with ↑ ↓. When the line is too narrow, entries are left out from the end of this order and counted as `+N`, so the ones you put first stay visible.
- **Resources**: switch whole families on or off (CPU, Memory, Swap, GPU, GPU memory, Disks, Network).
- **Devices**: hide individual disks or network interfaces.
- **Show**: current value, capacity / max, temperature, sparkline.
- **Disks**: space (off, used, used / total) and read / write rates, independently.
- **Text size** (small, medium, normal; the desktop app only, terminals have one size) and **Separator** (`│`, `·`, `|` or none).
- **Refresh every** 1, 2 or 5 s, and **Graph length** of 4, 6, 10 or 20 samples.

Settings are kept across sessions. Quick commands: `/resmon off` hides every entry, `/resmon on` shows them again, `/resmon reset` restores the defaults.

When the line does not fit, the band gives up detail before it gives up entries: graphs shrink to 6 and then 4 samples, then capacities, temperatures and finally graphs are dropped, and only then are whole entries left out.

## Limitations

- In the desktop app a mod can only draw inside the chat column, so the band sits above the prompt rather than at the bottom of the whole window. The padding above and below it belongs to the app's band frame.
- The smallest text size is the smallest the app offers to mods.
- Linux only; macOS and Windows have no `/proc`.
- One NVIDIA GPU is shown (the first `nvidia-smi` reports). AMD and Intel GPUs are not read.

## Development

The mod is a single hooks module, `hooks/register.tsx`, with its state contract in `types/index.d.ts`. To work on it, load the folder directly:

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

## Licence

MIT, see [LICENSE](LICENSE).
