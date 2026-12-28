---
name: visualize
description: Show interactive charts, live web pages, HTML/SVG diagrams, and images inline in the terminal with tgk. Use whenever data, results, or architecture are clearer visually than in text (plotting benchmarks, metrics, distributions, timelines, or comparisons; previewing a localhost dev server; rendering an HTML/SVG diagram; or showing an image file), and whenever the user asks to chart, plot, graph, visualize, preview, or display something.
---

# tgk: inline graphics in Claude Code

Use `mcp__tgk__show` to render a live view right under the tool call. Charts and web pages span the width of the conversation on the terminal's own background, while SVGs and images display at their natural size. Animations play, dev servers stay live, and the user can click any view to open it full screen and interact with mouse and keyboard.

Prefer showing a visual over describing numbers or layouts whenever a picture communicates the point faster: a chart of benchmark numbers you just ran, the web page you just edited, or a diagram of a design you're proposing.

Pass exactly one content field to `show`, plus an optional short `title`:

| Field | What it shows | Notes |
|---|---|---|
| `chart` | An Apache ECharts option object, or JS that assigns `option` | Any ECharts series type; animated and themed to match the terminal |
| `url` | A web page (`https://...`, `http://localhost:5173`, `example.com`, or a local `.html` file) | Stays live, so dev-server hot reload shows up automatically |
| `html` | A standalone HTML document you write | Great for Canvas, SVG, CSS animations, or CDN libraries like D3 or Mermaid |
| `svg` | Inline SVG markup you write | Rendered at its own size (shrunk only to fit); SVG animations play |
| `image` | Path to a local image file (PNG, JPEG, GIF, WebP, AVIF, BMP, TIFF, SVG, etc.) | Rendered at its natural size (shrunk only to fit); GIFs animate |

Optional parameters:
- `height` (in terminal rows): Override the default auto-fitted height. Use ~8 to 12 rows for compact sparklines, or more for dense dashboards.
- `look: true`: Return a PNG snapshot of the rendered view so you can visually inspect it and fix layout or styling issues.
- Any runtime errors from the chart or page come back in the tool result so you can fix and re-render.

## Charts (Apache ECharts)

- **Prefer JSON for standard options.** Only pass a JavaScript string (assigning `option`, with `echarts` in scope) when you need real JS functions like custom formatters or data generators. JSON can't serialize functions, so passing `"valueFormatter": "(v) => v.toFixed(2)"` inside JSON will fail at runtime and `show` rejects it up front. Use ECharts string templates when they're enough (`"formatter": "{b}: {c} ms"`), or switch the whole chart to JS:

  ```js
  option = {
    tooltip: { trigger: "axis", valueFormatter: (v) => v.toLocaleString("en-US", { maximumFractionDigits: 2 }) },
    xAxis: { type: "category", data: ["Mon", "Tue", "Wed"] },
    yAxis: { type: "value" },
    series: [{ type: "line", data: [7549.94, 7520.93, 7619.38] }]
  };
  ```
- **Skip `backgroundColor` and theme settings.** tgk automatically blends charts onto the terminal background and picks ECharts' light or dark theme to match. Custom series colors are totally fine.
- **Make charts readable:** Include a concise `title.text`, a `tooltip` (`{"trigger": "axis"}` for cartesian charts), axis labels with units, and a `legend` when plotting multiple series.
- **Avoid title/legend overlap:** Both default to top-center in ECharts. Put the legend at the bottom (`"legend": {"bottom": 0}`), or align the title left and legend right.
- **Keep datasets focused:** Thousands of points are fine for lines and scatter plots, but aggregate millions of rows first. Sort bar charts by value unless the categories have a natural order.
- **Short charts (`height` < ~14 rows):** Tighten the grid padding so the plot area isn't squished, e.g. `"grid": {"top": 40, "bottom": 30, "left": 48, "right": 24}`, with the legend at top right.
- **All series types work:** line, bar, scatter, pie, heatmap, candlestick, boxplot, radar, sankey, treemap, sunburst, graph, gauge, funnel, parallel, themeRiver, calendar heatmaps, plus custom `wordCloud` and `liquidFill` series:
  `{"type": "custom", "renderItem": "wordCloud", "itemPayload": {...}, "data": [...]}`
  `{"type": "custom", "renderItem": "liquidFill", "data": [0.6, 0.5]}`
- **Full-screen interactivity:** Hover tooltips, legend toggles, `dataZoom`, and `brush` all work when the user clicks to expand. Add `dataZoom` for long time series.

Example:

```json
{
  "title": {"text": "p95 latency by endpoint", "left": "center"},
  "tooltip": {"trigger": "axis"},
  "xAxis": {"type": "category", "data": ["/login", "/search", "/cart", "/pay"]},
  "yAxis": {"type": "value", "name": "ms"},
  "series": [{"type": "bar", "data": [120, 340, 95, 410]}]
}
```

### Live and updating charts

- **`feed` (streaming from a file):** Pass the path to a newline-delimited JSON file that a background process writes to. Each line is merged into the chart (`setOption`), or appends points with `{"appendData": {"seriesIndex": 0, "data": [[x, y]]}}`. Start the producer in the background via Bash, then call `show` with `feed` to follow it like `tail -f`. Because feed lines are plain JSON, define any custom formatters in the initial JS chart and stream only data.
- **`mcp__tgk__update` (updating in place):** Pass the view ID returned by `show` to merge a new `option`, `append` series data, navigate a page (`url`), or `reload` it. Update an existing chart as new data arrives instead of spamming duplicate charts.

### Inline charts in replies

For a quick chart inside a prose explanation, use a fenced ```` ```echarts ```` block containing the JSON option, and it renders inline in place of the code block. (A fenced ```` ```tgk ```` block accepts the same JSON schema as `show`.) Use the `show` tool instead when you want runtime errors back or need `look: true`.

## Web pages and HTML

- **Dev servers:** Pass `url: "http://localhost:3000"`. Hot reload updates the inline view automatically, so show it once and keep iterating. Call `update` with `look: true` after edits if you want to visually verify your changes.
- **Match the terminal theme:** Custom HTML renders on the terminal's background with matching `color-scheme` and `prefers-color-scheme`. Use the `--tgk-background` and `--tgk-foreground` CSS variables so text and surfaces blend naturally, or set your own background on `html`.
- **Responsive sizing:** Size content to the viewport (`width: 100%`, `height: 100vh`, flex/grid) rather than hardcoded pixel dimensions.
- **CDN libraries:** D3, Three.js, Plotly, Chart.js, Leaflet, and Mermaid all work from CDNs (`import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs'`; choose `theme: 'dark'` when `matchMedia('(prefers-color-scheme: dark)').matches`). Note that Mermaid arrowheads currently don't render in Ladybird, so label edges when direction matters or use ECharts' `graph` series instead.
- **Engine note:** Views render in Ladybird. Standard HTML, CSS, and JS work well; WebGL may not.

## SVGs

`svg` displays inline SVG markup at its natural size (from its root `width`/`height`, or `viewBox` in CSS pixels, matching a browser at 100%). It shrinks only when wider or taller than the available space and never enlarges, so diagram text stays crisp and readable.

- Always include a `viewBox` (e.g. `viewBox="0 0 640 360"`) or explicit `width` and `height`. Text around 13 to 16 user units matches terminal readability. Without dimensions, SVGs default to 300 x 150 and clip.
- Put a `<title>` as the first child inside `<svg>` to set the caption (or pass `title`).
- Leave the background transparent and use `currentColor` for strokes and text that should adapt to light or dark terminals.
- If you need HTML layout, scripts, or interactivity around a drawing, use `html` instead.

## Images

`image` takes a local file path (`.svg` files render just like `svg` markup). Images display at their native pixel size without upscaling; larger images shrink to fit and can be clicked to view bigger. To render a chart or page to a static PNG file instead, run `tg chart --output` or `tg web --output` (if `tg` isn't on `PATH`, the plugin's copy lives at `~/.claude/plugins/data/tgk-*/tgk/*/bin/tg`).

## Good habits

- Keep one clear idea per view. Two focused charts beat one cluttered dashboard.
- Add a quick one-sentence takeaway highlighting what to notice instead of repeating every number from the chart.
- Never include secrets or auth tokens in URLs or pages, since views are visible on screen and in screenshots.
- If `show` says tgk couldn't be installed or isn't packaged for this platform, pass that message straight to the user instead of retrying.
