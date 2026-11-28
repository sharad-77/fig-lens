# Changelog

All notable changes to **FigLens** will be documented in this file.

## [2.0.0] - 2026-11-28

### Added
- **Static Native Rust Core Engine (`native/figlens-core`, `src/core/rust-bridge.js`):**
  - Built a 2.0 MB static `x86_64-unknown-linux-musl` engine (`resources/bin/figlens-core`) with zero host `glibc` dependency for full Manjaro/Arch & Ubuntu 20.04–24.04+ compatibility.
  - Parallel ZIP/image extraction, C `zstd` chunk decompression, and dynamic Kiwi binary schema indexing cut cold `.fig` open time on a 221 MB / 543k-node design system export down to **~4.7s** and warm mmap reloads down to **~208 ms** at **~94 MB RSS** (eliminating `86 MB` `nodes.json` loading and eliminating full-file re-reads on uncached screens).
  - Extracts minimal self-contained mini `.fig` subsets (`~64 ms`) on demand for CanvasKit WASM rendering and `@open-pencil/design-jsx` generation.
- **Full Design View Like Figma (`src/renderer/app.js`):**
  - Added spatial **Full Canvas** view (default) displaying all page `SECTION` regions and artboards laid out at their exact `(x, y, width, height)` coordinates alongside **Focus Screen** toggle.
  - Added viewport virtualization and prioritized background rendering queue so massive pages (`Dashboard_UI` with 915 screens) stay responsive without choking DOM or RAM.
  - Added `Fit Page` (`Shift+1`) and `Fit Sel` (`F`) zoom navigation plus world-space section labels.
- **Figma-Style Multi-Mode Canvas Cursor Dock (`Select`, `Hand`, `Measure`, `Box Select`):**
  - Floating bottom toolbar + shortcuts (`V` Select / inspect / Shift+Click cycle, `H` / `Space` Pan Hand, `I` / `Alt` Measure redline distances with live `px` spacing & padding rulers, `M` Marquee box multi-select).
  - Unified `#world-overlay-svg` draws crisp zoom-independent selection outlines, hover dashed frames, and `#f43f5e` redline measurements across screens without bloating DOM with thousands of hidden `<rect>`s.
- **Multi-Selection Inspector & MCP Support (`src/core/fig-service.js`, `src/mcp/tools.js`):**
  - Added `getMultiNodeContext` and upgraded `get_design_context` / Inspector to aggregate JSX, CSS, combined bounds, and design tokens when multiple cards/elements are box-selected or Shift-clicked.

### Fixed
- **Pre-Layout Figma Hitbox Accuracy:** Snapshot `buildScreenHitBoxes` and render CanvasKit on an isolated `createRenderState()` copy so `@open-pencil/core`'s Yoga layout pass cannot mutate stored Figma bounds (fixing rotated divider containers like `3826:58986` previously inflating from `1260×50` to `1260×1310`). Also added ancestor `clipsContent` clipping to hitboxes.

## [1.0.0] - 2026-11-28

### Added
- Initial release of **FigLens**: worker-isolated `.fig` indexing, CanvasKit per-screen rendering, interactive SVG hit-boxes, MCP HTTP (`:7600`) & `--mcp-stdio` bridge, and cross-distro `.AppImage` installer.
