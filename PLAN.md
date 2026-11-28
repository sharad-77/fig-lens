# FigLens — Architecture & Engineering Plan

> Maintained for future human and AI maintainers. Read this before modifying indexing, rendering, MCP tools, Rust core, or AppImage packaging.

## 1. Why FigLens Exists (Root Causes Solved)

Large `.fig` files exported from Figma (e.g., `220–260 MB`, `500,000+` nodes, `500+` embedded images) freeze or crash WebKitGTK-based editors like OpenPencil Desktop because:
1. Opening the file decodes every `NodeChange` record up front (including secondary/archive pages) and clones buffers across thread boundaries.
2. WebKitGTK + 32-bit `canvaskit-wasm` hit ~4 GiB process ceilings, causing random crashes and swap thrashing on 16 GiB Linux hosts.
3. Dumping 500k nodes into an AI coding agent ruins context precision.

**FigLens solves this with a Hybrid Rust + CanvasKit architecture** — a fast **Full Design Canvas + Focused Inspector + MCP Selection Bridge**:

## 2. Core Architecture (v2.0 Hybrid Rust + CanvasKit)

```
┌──────────────────────────────────────────────────────────────────────────┐
│ Electron Main Process (src/main/main.js)                                 │
│  ├─ Manages App Window & Preload Bridge (src/main/preload.cjs)           │
│  ├─ Manages HTTP MCP Server on 127.0.0.1:7600 (src/mcp/http-server.js)   │
│  └─ Spawns Dedicated Node Worker (ELECTRON_RUN_AS_NODE=1, 6 GB V8 heap)  │
│        └─ src/core/fig-worker.js -> FigDocumentService (fig-service.js)  │
│              ├─ Spawns static Rust engine: resources/bin/figlens-core    │
│              │    ├─ Parallel ZIP/image extraction -> ~/.cache/fig-lens  │
│              │    ├─ Zstd decompress -> canvas.raw + mmap index.bin      │
│              │    ├─ <5ms search, tree & breadcrumbs across 543k nodes   │
│              │    └─ Extracts minimal subset mini-.fig (~60ms) per screen│
│              └─ Node Materializer & Renderer (@open-pencil/fig + Core)   │
│                   ├─ Pristine SceneGraph (JSX/CSS/Tokens/HitBoxes)       │
│                   └─ Isolated renderState -> CanvasKit headless PNG      │
└──────────────────────────────────────────────────────────────────────────┘
         ▲ IPC                                          ▲ Streamable HTTP
         ▼                                              │ (/mcp) or --mcp-stdio
┌──────────────────────────────────────┐                ▼
│ Electron Renderer (src/renderer/)    │     ┌─────────────────────────────┐
│  ├─ Left: Pages/Sections/Lazy Tree   │     │ Claude Code / OpenAI Codex /│
│  ├─ Center: Full Design Canvas &     │     │ Antigravity / Cursor Agents │
│  │  Focus View + Multi-Cursor Dock   │     └─────────────────────────────┘
│  │  (Select V, Hand H, Measure I, M) │
│  └─ Right: Single/Multi Props/JSX/CSS│
└──────────────────────────────────────┘
```

## 3. Key Engineering Notes for Maintainers

### A. Static Rust Core Engine (`native/figlens-core`, `scripts/build-rust.sh`)
- Built cleanly against **`x86_64-unknown-linux-musl`** (`--target x86_64-unknown-linux-musl`, C `zstd-sys` compiled with `clang --target=x86_64-linux-musl` + `musl` headers, linked statically via `rust-lld`).
- Output binary [`resources/bin/figlens-core`](resources/bin/figlens-core) (built via `npm run build:rust`) is **fully statically linked (`~2.0 MB`)** with **zero host `glibc` version coupling**, so a single AppImage runs cleanly on Manjaro/Arch, Ubuntu 20.04/22.04/24.04+, Debian, and Fedora.
- `scripts/build-rust.sh` auto-bootstraps the matching `rust-musl` + `musl` sysroot into `~/.local/share/figlens-rust-sysroot` on Arch/Manjaro without requiring `sudo`.
- **Binary Cache (`~/.cache/fig-lens/docs/<docKey>/rust/`):**
  - `canvas.raw`: Decompressed Kiwi `Message` payload mmap'd directly from OS page cache.
  - `index.bin` (`FLIDX002`): Compact flat `NodeRec` table, contiguous UTF-8 string pool, sorted `children_flat`, plus pre-scanned `ref_guids`, `ref_keys`, and `ref_blobs`.
  - When `extract_subset` runs for a screen (`~64 ms`), Rust walks the dependency graph over flat `u32` indices and emits a tiny valid `fig-kiwi` buffer (preserving exact `NodeChange` slices verbatim + sparse empty-byte `Blob` slots so binary blob indices never break).
- JS parser fallback (`FIG_LENS_NO_RUST=1`) stays intact in `src/core/fig-service.js` if the native binary is disabled/missing.

### B. Pristine Inspection vs. Yoga Render Isolation
- `@open-pencil/core`'s `headlessRenderNodes()` mutates `SceneGraph` node bounds in place during Yoga re-layout (for example, rotated zero-width dividers like `3826:59015` can cause parent containers like `3826:58986` to report expanded post-layout heights).
- **Rule:** `FigDocumentService` ALWAYS computes `buildScreenHitBoxes()` (with `clipsContent` ancestor clipping) and `inspectSceneNode()` / `sceneNodeToJSX()` on the pristine `entry.state.graph`, and invokes `headlessRenderNodes()` on a separate `entry.createRenderState()` graph. Do NOT reuse the mutated render graph for inspection!

### C. Full Design View & Virtualized Canvas (`src/renderer/app.js`)
- **Full Canvas Mode** renders all Figma `SECTION` boxes and spatial screen tiles on `#canvas-world` at real `(x, y)` coordinates, mounting ONLY visible viewport tiles + selected tiles in `#screens-layer` and pumping a closest-to-center background CanvasKit render queue (`<= 1` concurrent render, skipping sub-40px zoomed-out thumbnails).
- Interactive hit-testing tests `bundle.hitBoxes` in JS reverse painter's order, and `#world-overlay-svg` draws ONLY active selected outlines, hovered borders, and Measure redlines (zero DOM bloat across 900+ screens).

### D. Canvas Cursor Modes & Multi-Select (`Select`, `Hand`, `Measure`, `Marquee`)
- **Select (`V`):** Single-click to select (repeat-click cycles nesting), `Shift+Click` toggles multi-select.
- **Hand (`H` or hold `Space` / Right-drag):** Smooth pan across infinite canvas.
- **Measure (`I` or hold `Alt`):** Figma Dev Mode style redline spacing & container padding overlay (`#f43f5e`) relative to active selection or immediate parent container.
- **Box Select (`M`):** Marquee drag across elements inside a screen (or multiple zoomed-out screens) populates `selectedNodeIds` and aggregates combined JSX/CSS/Tokens for Inspector & MCP `get_design_context`.

### E. Cross-Distro `.AppImage` Packaging (`packaging/build-appimage.sh`)
- Targets Manjaro/Arch & Ubuntu 20.04–24.04+ by combining prebuilt Electron v39 (`GLIBC_2.25` baseline) with statically linked `musl` `figlens-core`.
- `AppRun` unsets `ELECTRON_RUN_AS_NODE` for GUI runs and fast-paths `--mcp-stdio` with `ELECTRON_RUN_AS_NODE=1` without requiring X11.
