# Terminal Graphics Kit for Claude Code

See interactive charts, live web previews, diagrams, images and animations right inside your Claude Code terminal coding agent.

https://github.com/user-attachments/assets/8e62acbc-68ec-4804-b85b-3c8a4c1308cb

Try asking Claude:

- *"Chart commit activity across our top contributors over the last year."*
- *"Show me localhost:3000 while we refine the checkout page."*
- *"Diagram how authentication tokens flow through the backend."*
- *"Build an interactive visualization of how the cache eviction policy works."*

Powered by [tgk](https://tgk.dev) ([GitHub](https://github.com/terminal-graphics/tgk)), an open-source toolkit for high-performance, interactive terminal graphics.

## Install

In Claude Code, run:

```text
/plugin install tgk --marketplace terminal-graphics/tgk-claude
```

The plugin activates in your current session right away.

### Requirements

- **Claude Code** 2.1.339 or later.
- **A graphics-capable terminal**: [Ghostty](https://ghostty.org), [kitty](https://sw.kovidgoyal.net/kitty/), [iTerm2](https://iterm2.com), [Rex](https://www.superlogical.com/rex), [cmux](https://cmux.com), or [Herdr](https://herdr.dev). Works over SSH and inside tmux too. See [terminal compatibility](https://github.com/terminal-graphics/tgk/blob/main/docs/compatibility.md) for details.
- **macOS (Apple silicon, macOS 15+)** or **Linux (x86-64)**.
- **Other platforms**: [Build `tg` from source](https://github.com/terminal-graphics/tgk#building-from-source) and set the binary path in plugin settings.

## What you can do

### Ask Claude to show you, not tell you

- *"Chart AAPL's stock price over the past year."*
- *"Benchmark the three parsers and chart the results."*
- *"Show me the dev server at localhost:5173 and tighten up the header spacing."*
- *"Draw the request flow as an SVG diagram."*
- *"Plot the training loss from `runs/latest/metrics.jsonl` and keep it updating live."*

Claude can render:

- **Charts**: Any [Apache ECharts](https://echarts.apache.org) chart type (lines, bars, scatter plots, heatmaps, sankey diagrams, candlesticks, word clouds, liquid fills, and more), automatically styled to match your terminal's light or dark theme. Claude can also update charts in place or stream live metrics from a JSON-lines file.
- **Live web pages and HTML**: Preview local dev servers, public URLs, local `.html` files, or custom interactive HTML/CSS/JS visualizations Claude builds on the fly.
- **SVGs and images**: Inline SVG diagrams and image files (PNG, JPEG, animated GIF, WebP, AVIF, and more).

### Show files and URLs yourself with `/tgk`

You can also render local files or URLs directly from the prompt:

```text
/tgk docs/architecture.png
/tgk http://localhost:3000 --height 30
/tgk bench/latency.json
```

Run `/tgk` or `/tgk status` anytime to see usage info and check on the renderer.

## Settings

Configure the plugin with `/plugin configure tgk@tgk`:

| Setting | Default | What it does |
|---|---|---|
| **tg command** | Auto-installed | Path to your own `tg` binary if you build it from source. |
| **Live views** | `6` | How many views stay animating at once. Older views freeze on their last frame and wake up when clicked. |
| **Minutes live out of sight** | `10` | How long a view stays live after it scrolls off screen. |
| **Background color** | Auto-detected | Terminal background hex color (`#rrggbb`) if your terminal's color can't be detected automatically. |
| **Show without asking** | Off | Let Claude display views without asking for permission each time (not required in auto mode). |

## Privacy and security

Each view runs in an isolated browser session (powered by Ladybird) with none of your regular browser's cookies or logins. Because web pages and HTML documents can load external resources and run JavaScript, Claude asks for permission before showing a view unless you enable **Show without asking** or allow the tools in your permission rules.

The plugin collects no telemetry and sends nothing over the network beyond downloading the `tgk` release package from GitHub. Note that Claude has access to and can see the visual output of the plugin.

## Troubleshooting

- **Download failed**: Behind a firewall or proxy, the automatic download needs access to `github.com` and `release-assets.githubusercontent.com`. Restart Claude Code to retry, or install `tg` manually and set **tg command**.
- **Unsupported platform**: If there isn't a prebuilt package for your OS or CPU, [build `tg` from source](https://github.com/terminal-graphics/tgk#building-from-source) and set **tg command** to the resulting binary.
- **Images work, but charts and web pages don't**: A custom `tg` built from source without the Ladybird runtime can only render images. Clear **tg command** to use the bundled package, or build the Ladybird host following the [tgk build guide](https://github.com/terminal-graphics/tgk#building-from-source). Run `/tgk status` to check.
- **Blank views**: Verify you're using a supported terminal, or run `claude --debug` and look for `tgk:` logs.

## Built with tgk

`tgk-claude` is built on [tgk (Terminal Graphics Kit)](https://tgk.dev), an open-source toolkit and Rust library for high-performance, interactive terminal graphics. If you want to build your own native `wgpu` or web-based terminal apps, head over to the [tgk repo](https://github.com/terminal-graphics/tgk).

## License

[MIT](LICENSE)
