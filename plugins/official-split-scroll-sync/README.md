# official.split-scroll-sync

**分屏精准同步滚动与定位 / Strict Split-View Scroll Sync & Click-to-Locate**

Official [Looma](https://github.com/Jasper-Zou/Looma) plugin providing:

- **Strict Source-Line Bidirectional Scroll Sync**: Uses piecewise-linear monotonic anchor interpolation over every rendered block (`h1`–`h6`, `p`, `pre`, `blockquote`, every `li`, every table `tr`, `hr`, Frontmatter, and Footnotes) paired against CodeMirror 6's exact line coordinates. Tall images, wide wrapped paragraphs, and large tables stay tightly aligned on both sides, with automatic recalibration after async image loads and an anti-oscillation direction lock.
- **Independent Sync & Click-Locate Controls**:
  - Toggle **Sync Scroll** on/off anytime via the status bar pill, Command Palette, or `Alt+Shift+S`.
  - When Sync Scroll is **OFF**, independently toggle **Click-to-Locate** (`Alt+Shift+L`) to decide whether clicking text in either pane smoothly jumps and highlights the matching content in the opposite pane (automatically ignoring links, code-copy buttons, and drag text selections).
- **Smart Outline Routing**: Clicking any heading in Looma's left Outline always jumps the currently active editing pane (left editor or future preview-side live editor), or jumps **both** panes when neither side is actively being edited.

## Permissions

- `ui.slot` — Status bar toggle pills
- `style.tokens` — Scoped pill styles
