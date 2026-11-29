# Changelog

All notable changes to **FigLens** will be documented in this file.

## [2.1.0] - 2026-11-29

### Added
- **Hybrid Live WebGL2 CanvasKit Surface (`src/renderer/gl-canvas.js`, `src/mcp/renderer-esm.js`):**
  - Renders visible screens directly on hardware WebGL2 via `SkiaRenderer` (`GetWebGLContext` + `MakeWebGLContext` + `MakeOnScreenGLSurface`) with discrete & integrated GPU (Intel/AMD iGPU) resource cache caps (`64 MB`–`128 MB`) and explicit Skia `.delete()` LRU eviction (`MAX_GL_SCREEN_SCENES = 20`).
  - Automatically falls back to the Worker CPU PNG + HD region crop pipeline whenever hardware WebGL2 is unavailable, detects software rasterizers (`SwiftShader`/`llvmpipe`), loses context, or is manually toggled via the `#gpu-mode-pill` toolbar button.
- **Zero-Break Linux & Org Font Resolution (`src/core/font-host.js`):**
  - Indexes Linux system fonts (`fc-list`) plus `~/.config/fig-lens/fonts`, `~/.local/share/fonts`, and `FIG_LENS_FONTS_DIR`, caches downloaded web fonts on disk (`~/.cache/fig-lens/fonts/`) with 24h negative caching & `2.5s` timeouts for missing proprietary org fonts, preserves baked `derivedTextGlyphs`, and falls back missing non-glyph text to `Inter` on isolated render graphs.
- **Developer Design Tools (`src/core/live-edits.js`, `src/renderer/app.js`):**
  - **Draw Screen (`S`)**: Draw new screens/frames directly on the canvas (`create_screen`).
  - **Drag/Reparent Components (`V`)**: Move and reparent child components across containers and screens (`move_node`) with live vector drag previews, green drop-target highlights, multi-hop archive origin tracking, and Undo/Redo (`Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y`).
  - **Crisp Max-Zoom & Zoom-Out Rendering**: Supports up to `16x` crisp zoom with debounced viewport HD region overlays, adaptive `0.25x`/`0.5x` macro thumbnails, spatial grid screen indexing (`1024px` cells), and interaction-aware render throttling.
- **New MCP & Inspector Asset/Token Capabilities (`src/mcp/tools.js`):**
  - Added `get_svg`, `export_tokens` (JSON + CSS custom properties), `get_assets`, `get_font_status`, `create_screen`, and `move_node` MCP tools (`19` total tools) plus `Copy SVG` & `Copy Tokens CSS` inspector buttons and Code Connect (`figlens.config.json`/`.figlens.json`) mapping.

### Fixed
- **Multi-Hop Component Move & Undo Selection Safety:** Fixed `resolveArchiveLocationForNode` for created screens and nested moved-parent child moves, parent/child move ordering (`descMove.order < m.order`), stale selection pruning on `undoEdit()`/`redoEdit()`, WebGL2 stale async scene epochs, and strict `/renderer-esm/mod` `node_modules` path containment.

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
