import { FigLensGLSurface } from './gl-canvas.js';

const figLens = window.figLens;

const MAX_BUNDLE_LRU = 48;
const MAX_GL_SCREENS_IN_VIEW = 24;

const state = {
  docStatus: null,
  activePageId: null,
  pageCanvas: null, // { docKey, page, sections, screens }
  screenMap: new Map(),
  screens: [],
  screenBundles: new Map(), // LRU: screenId -> bundle
  screenTiles: new Map(), // screenId -> { el, img, svg, ph, renderedUrl }

  viewMode: 'canvas', // 'canvas' | 'focus'
  cursorTool: 'select', // 'select' | 'hand' | 'measure' | 'marquee'
  spaceDown: false,
  altDown: false,

  activeScreenId: null,
  screenBundle: null, // active/focused bundle for convenience
  selectedNodeIds: [],
  selectedNodeId: null,
  nodeContext: null,

  sidebarTab: 'screens',
  inspectorTab: 'props',
  searchQuery: '',
  searchMatches: [],

  zoom: 1,
  panX: 40,
  panY: 40,
  userMovedCanvas: false,
  showBoxes: true,

  hoverBox: null, // { box, screen, worldRect }
  dragPreview: null, // { nodeId, name, ghostWorldRect, dropTarget }
  canUndo: false,
  canRedo: false,
  lastClickPoint: null,
  lastClickCycleIdx: 0,
  mcpInfo: null,
};

const renderQueue = []; // entries: { screenId, scale }
const renderInFlightIds = new Set();
let renderPumpActive = false;
let tileSyncRaf = 0;
let hdRegionTimer = 0;
let hdRegionSeq = 0;

const el = {
  btnOpen: document.getElementById('btn-open'),
  btnOpenHero: document.getElementById('btn-open-hero'),
  docBadge: document.getElementById('doc-badge'),
  memoryBadge: document.getElementById('memory-badge'),
  btnMcpStatus: document.getElementById('btn-mcp-status'),
  mcpPillText: document.getElementById('mcp-pill-text'),

  chkInternalPages: document.getElementById('chk-internal-pages'),
  pagesList: document.getElementById('pages-list'),
  searchInput: document.getElementById('search-input'),
  sidebarTabs: document.getElementById('sidebar-tabs'),
  panelScreens: document.getElementById('sidebar-panel-screens'),
  panelLayers: document.getElementById('sidebar-panel-layers'),
  panelSearch: document.getElementById('sidebar-panel-search'),

  viewportWrap: document.getElementById('viewport-wrap'),
  viewModePills: document.getElementById('view-mode-pills'),
  canvasStage: document.getElementById('canvas-stage'),
  glCanvas: document.getElementById('gl-canvas'),
  canvasWorld: document.getElementById('canvas-world'),
  sectionsLayer: document.getElementById('sections-layer'),
  screensLayer: document.getElementById('screens-layer'),
  artboardFrame: document.getElementById('artboard-frame'),
  screenImage: document.getElementById('screen-image'),
  hitboxSvg: document.getElementById('hitbox-svg'),
  worldOverlaySvg: document.getElementById('world-overlay-svg'),
  marqueeBox: document.getElementById('marquee-box'),
  drawScreenBox: document.getElementById('draw-screen-box'),
  drawScreenDims: document.getElementById('draw-screen-dims'),
  cursorDock: document.getElementById('cursor-dock'),
  hoverTooltip: document.getElementById('hover-tooltip'),
  emptyState: document.getElementById('empty-state'),
  recentList: document.getElementById('recent-list'),

  loadingOverlay: document.getElementById('loading-overlay'),
  loadingTitle: document.getElementById('loading-title'),
  loadingDetail: document.getElementById('loading-detail'),
  loadingBar: document.getElementById('loading-bar'),
  renderQueuePill: document.getElementById('render-queue-pill'),
  gpuModePill: document.getElementById('gpu-mode-pill'),

  btnZoomOut: document.getElementById('btn-zoom-out'),
  btnZoomIn: document.getElementById('btn-zoom-in'),
  btnZoomFitPage: document.getElementById('btn-zoom-fit-page'),
  btnZoomFit: document.getElementById('btn-zoom-fit'),
  btnZoom100: document.getElementById('btn-zoom-100'),
  zoomReadout: document.getElementById('zoom-readout'),
  btnUndo: document.getElementById('btn-undo'),
  btnRedo: document.getElementById('btn-redo'),
  chkShowBoxes: document.getElementById('chk-show-boxes'),
  btnRerender: document.getElementById('btn-rerender'),

  breadcrumbs: document.getElementById('breadcrumbs'),
  selTypeBadge: document.getElementById('sel-type-badge'),
  selName: document.getElementById('sel-name'),
  selId: document.getElementById('sel-id'),
  selDims: document.getElementById('sel-dims'),
  btnSelectParent: document.getElementById('btn-select-parent'),
  btnCopyPrompt: document.getElementById('btn-copy-prompt'),
  btnCopySvg: document.getElementById('btn-copy-svg'),
  btnCopyTokensCss: document.getElementById('btn-copy-tokens-css'),

  inspectorTabs: document.getElementById('inspector-tabs'),
  panelProps: document.getElementById('inspector-panel-props'),
  panelJsx: document.getElementById('inspector-panel-jsx'),
  panelCss: document.getElementById('inspector-panel-css'),
  panelTokens: document.getElementById('inspector-panel-tokens'),

  mcpModal: document.getElementById('mcp-modal'),
  btnCloseMcp: document.getElementById('btn-close-mcp'),
  mcpUrlCode: document.getElementById('mcp-url-code'),
  mcpCliCode: document.getElementById('mcp-cli-code'),
  mcpJsonCode: document.getElementById('mcp-json-code'),
  mcpStdioCode: document.getElementById('mcp-stdio-code'),

  toast: document.getElementById('toast'),
};

const glSurface = new FigLensGLSurface({
  canvas: el.glCanvas,
  stage: el.canvasStage,
  figLens,
  onStatusChange({ mode, label, title }) {
    if (!el.gpuModePill) return;
    el.gpuModePill.textContent = label;
    el.gpuModePill.title = title || '';
    el.gpuModePill.classList.toggle('mode-webgl2', mode === 'webgl2');
    el.gpuModePill.classList.toggle('mode-fallback', mode === 'cpu-fallback' || mode === 'cpu-manual');
  },
  onFallback() {
    el.artboardFrame.classList.remove('gl-rendered');
    for (const tileRec of state.screenTiles.values()) {
      tileRec.el.classList.remove('gl-rendered');
    }
    if (state.viewMode === 'canvas') {
      syncVisibleCanvasTiles();
    } else {
      scheduleHdRegionSync();
    }
  },
  onSceneReady(payload) {
    const sc = state.screenMap.get(payload.screenId);
    if (!getCachedBundle(payload.screenId) && payload.hitBoxes) {
      putCachedBundle(payload.screenId, {
        screenId: payload.screenId,
        name: payload.name,
        type: payload.type,
        width: payload.width,
        height: payload.height,
        scale: 1,
        editVersion: payload.editVersion || 0,
        hitBoxes: payload.hitBoxes,
      });
    }
    if (sc) {
      sc.editVersion = payload.editVersion || 0;
    }
    const tileRec = state.screenTiles.get(payload.screenId);
    if (tileRec) {
      tileRec.el.classList.add('gl-rendered');
    }
    if (state.viewMode === 'focus' && state.activeScreenId === payload.screenId) {
      el.artboardFrame.classList.add('gl-rendered');
      if (state.screenBundle?.screenId === payload.screenId && !state.screenBundle.hitBoxes?.length && payload.hitBoxes) {
        state.screenBundle.hitBoxes = payload.hitBoxes;
        renderLayersPanel(state.screenBundle);
      }
      renderWorldOverlay();
    }
    syncGlViewportRender();
  },
});

function getGlVisibleScreens() {
  if (!state.pageCanvas) return [];
  const vb = getViewportWorldBounds(380);
  const candidates = querySpatialScreens(vb);
  const activeScreen = state.activeScreenId ? state.screenMap.get(state.activeScreenId) : null;
  const list = activeScreen && !candidates.includes(activeScreen) ? [...candidates, activeScreen] : candidates;
  const visible = [];
  for (const s of list) {
    const sb = { x0: s.x, y0: s.y, x1: s.x + s.width, y1: s.y + s.height };
    if (s.id === state.activeScreenId || boxesIntersect(vb, sb)) {
      visible.push(s);
    }
  }
  return visible;
}

function syncGlViewportRender() {
  if (!glSurface.isActive() || !state.docStatus?.loaded) return;
  const visibleScreens = state.viewMode === 'canvas' ? getGlVisibleScreens() : [];
  glSurface.scheduleRender({
    panX: state.panX,
    panY: state.panY,
    zoom: state.zoom,
    viewMode: state.viewMode,
    visibleScreens,
    activeScreenId: state.activeScreenId,
    dragPreview: state.dragPreview,
  });
}

function showToast(message) {
  el.toast.textContent = message;
  el.toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.toast.classList.add('hidden'), 2400);
}

function setLoading(visible, title = 'Working...', detail = '', percent = 20) {
  if (!visible) {
    el.loadingOverlay.classList.add('hidden');
    return;
  }
  el.loadingOverlay.classList.remove('hidden');
  el.loadingTitle.textContent = title;
  el.loadingDetail.textContent = detail;
  el.loadingBar.style.width = `${Math.max(5, Math.min(100, percent))}%`;
}

function formatNumber(n) {
  return Number(n || 0).toLocaleString();
}

function formatBytesMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getEffectiveCursorTool() {
  if (state.spaceDown) return 'hand';
  if (state.altDown) return 'measure';
  return state.cursorTool;
}

function updateCursorVisuals() {
  const tool = getEffectiveCursorTool();
  el.canvasStage.classList.remove('cursor-select', 'cursor-hand', 'cursor-measure', 'cursor-marquee', 'cursor-screen');
  el.canvasStage.classList.add(`cursor-${tool}`);
  for (const btn of el.cursorDock.querySelectorAll('.cursor-btn')) {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  }
  if (tool !== 'measure') {
    clearMeasureOverlay();
  }
}

function updateUndoRedoButtons() {
  if (el.btnUndo) el.btnUndo.disabled = !state.canUndo;
  if (el.btnRedo) el.btnRedo.disabled = !state.canRedo;
}

function setCursorTool(tool) {
  state.cursorTool = tool;
  updateCursorVisuals();
}

function getCachedBundle(screenId) {
  if (!screenId) return null;
  const b = state.screenBundles.get(screenId);
  if (b) {
    state.screenBundles.delete(screenId);
    state.screenBundles.set(screenId, b);
  }
  return b || null;
}

function putCachedBundle(screenId, bundle) {
  if (!screenId || !bundle) return;
  if (state.screenBundles.size >= MAX_BUNDLE_LRU && !state.screenBundles.has(screenId)) {
    const oldest = state.screenBundles.keys().next().value;
    state.screenBundles.delete(oldest);
  }
  state.screenBundles.set(screenId, bundle);
}

function getViewportWorldBounds(marginPx = 300) {
  const stageW = el.canvasStage.clientWidth || 800;
  const stageH = el.canvasStage.clientHeight || 600;
  const marginWorld = marginPx / Math.max(0.01, state.zoom);
  return {
    x0: (0 - state.panX) / state.zoom - marginWorld,
    y0: (0 - state.panY) / state.zoom - marginWorld,
    x1: (stageW - state.panX) / state.zoom + marginWorld,
    y1: (stageH - state.panY) / state.zoom + marginWorld,
    centerX: (stageW / 2 - state.panX) / state.zoom,
    centerY: (stageH / 2 - state.panY) / state.zoom,
  };
}

function boxesIntersect(a, b) {
  return a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;
}

const SPATIAL_CELL_SIZE = 1024;
let screenSpatialIndex = { cells: new Map(), oversized: [], screens: [] };
let interactingUntil = 0;
let interactionIdleTimer = 0;

function markCanvasInteracting(durationMs = 125) {
  interactingUntil = Math.max(interactingUntil, Date.now() + durationMs);
  clearTimeout(interactionIdleTimer);
  interactionIdleTimer = setTimeout(() => {
    if (Date.now() >= interactingUntil) {
      if (state.viewMode === 'canvas') {
        syncVisibleCanvasTiles();
        pumpRenderQueue();
      }
      scheduleHdRegionSync();
    }
  }, durationMs + 10);
}

function isCanvasInteracting() {
  return Date.now() < interactingUntil;
}

function rebuildScreenSpatialIndex(screens = []) {
  const cells = new Map();
  const oversized = [];
  for (let idx = 0; idx < screens.length; idx += 1) {
    const s = screens[idx];
    const cx0 = Math.floor(s.x / SPATIAL_CELL_SIZE);
    const cy0 = Math.floor(s.y / SPATIAL_CELL_SIZE);
    const cx1 = Math.floor((s.x + s.width) / SPATIAL_CELL_SIZE);
    const cy1 = Math.floor((s.y + s.height) / SPATIAL_CELL_SIZE);
    const spanCells = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
    if (spanCells > 64) {
      oversized.push({ idx, s });
      continue;
    }
    for (let cx = cx0; cx <= cx1; cx += 1) {
      for (let cy = cy0; cy <= cy1; cy += 1) {
        const key = `${cx},${cy}`;
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = [];
          cells.set(key, bucket);
        }
        bucket.push({ idx, s });
      }
    }
  }
  screenSpatialIndex = { cells, oversized, screens };
}

function querySpatialScreens(rect) {
  if (!screenSpatialIndex.screens.length) return [];
  const cx0 = Math.floor(rect.x0 / SPATIAL_CELL_SIZE);
  const cy0 = Math.floor(rect.y0 / SPATIAL_CELL_SIZE);
  const cx1 = Math.floor(rect.x1 / SPATIAL_CELL_SIZE);
  const cy1 = Math.floor(rect.y1 / SPATIAL_CELL_SIZE);
  const spanCells = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
  if (spanCells > 256) {
    return screenSpatialIndex.screens;
  }

  const seen = new Set();
  const hits = [];
  for (const item of screenSpatialIndex.oversized) {
    seen.add(item.idx);
    hits.push(item);
  }
  for (let cx = cx0; cx <= cx1; cx += 1) {
    for (let cy = cy0; cy <= cy1; cy += 1) {
      const bucket = screenSpatialIndex.cells.get(`${cx},${cy}`);
      if (!bucket) continue;
      for (const item of bucket) {
        if (!seen.has(item.idx)) {
          seen.add(item.idx);
          hits.push(item);
        }
      }
    }
  }
  hits.sort((a, b) => a.idx - b.idx);
  return hits.map((h) => h.s);
}

function applyCanvasTransform() {
  el.canvasWorld.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
  const inv = 1 / Math.max(0.004, state.zoom);
  const labelZoom = Math.max(0.22, Math.min(4, state.zoom));
  const secScale = Math.min(6, 1 / Math.max(0.14, state.zoom));
  const tileScale = Math.min(3.5, 1 / Math.max(0.25, state.zoom));
  el.canvasWorld.style.setProperty('--zoom', `${state.zoom}`);
  el.canvasWorld.style.setProperty('--inv-zoom', `${inv}`);
  el.canvasWorld.style.setProperty('--label-zoom', `${labelZoom}`);
  el.canvasWorld.style.setProperty('--sec-label-scale', `${secScale}`);
  el.canvasWorld.style.setProperty('--tile-label-scale', `${tileScale}`);

  el.canvasStage.classList.toggle('zoom-macro', state.zoom < 0.14);

  const pct = state.zoom < 0.1 ? (state.zoom * 100).toFixed(1) : Math.round(state.zoom * 100);
  el.zoomReadout.textContent = `${pct}%`;

  // Keep SVG overlay stroke widths crisp across zoom levels
  renderWorldOverlay();
  syncGlViewportRender();
  scheduleCanvasSync();
  scheduleHdRegionSync();
}

function fitWorldRectToViewport(rx, ry, rw, rh, { maxZoom = 1, pad = 56 } = {}) {
  const stageW = el.canvasStage.clientWidth || 800;
  const stageH = el.canvasStage.clientHeight || 600;
  const w = Math.max(1, rw);
  const h = Math.max(1, rh);
  const fitScale = Math.min((stageW - pad) / w, (stageH - pad) / h, maxZoom);
  state.zoom = Math.max(0.004, Math.min(4, fitScale));
  state.panX = (stageW - w * state.zoom) / 2 - rx * state.zoom;
  state.panY = (stageH - h * state.zoom) / 2 - ry * state.zoom;
  state.userMovedCanvas = false;
  applyCanvasTransform();
}

function fitPageToViewport() {
  if (state.viewMode === 'focus') {
    fitScreenToViewport();
    return;
  }
  const b = state.pageCanvas?.page?.bounds;
  if (!b) return;
  fitWorldRectToViewport(b.minX, b.minY, b.width, b.height, { maxZoom: 1, pad: 72 });
}

function fitScreenToViewport(targetScreenId = null) {
  if (state.viewMode === 'focus') {
    if (!state.screenBundle) return;
    fitWorldRectToViewport(0, 0, state.screenBundle.width, state.screenBundle.height, { maxZoom: 1, pad: 52 });
    return;
  }

  const sid = targetScreenId || state.activeScreenId;
  const sc = sid ? state.screenMap.get(sid) : null;
  if (!sc) {
    fitPageToViewport();
    return;
  }

  // If fitting a small selection node inside a screen, zoom straight onto it cleanly!
  if (!targetScreenId && state.selectedNodeId && state.selectedNodeId !== sid) {
    const wr = getWorldRectForNodeId(state.selectedNodeId);
    if (wr) {
      fitWorldRectToViewport(wr.x, wr.y, Math.max(wr.w, 80), Math.max(wr.h, 60), { maxZoom: 1.4, pad: 140 });
      return;
    }
  }

  fitWorldRectToViewport(sc.x, sc.y, sc.width, sc.height, { maxZoom: 0.95, pad: 96 });
}

function smartInitialCameraForPage(focusScreenId = null) {
  if (state.viewMode === 'focus') {
    fitScreenToViewport();
    return;
  }
  const canvas = state.pageCanvas;
  if (!canvas?.page?.bounds) return;

  const screens = canvas.screens || [];
  const bounds = canvas.page.bounds;
  if (screens.length <= 16 && bounds.width <= 12000 && bounds.height <= 9000) {
    fitWorldRectToViewport(bounds.minX, bounds.minY, bounds.width, bounds.height, { maxZoom: 0.9, pad: 80 });
    return;
  }

  // Huge multi-section Figma page (e.g. 915 screens): focus cleanly around default screen + neighbors
  const target = (focusScreenId && state.screenMap.get(focusScreenId)) || screens[0];
  if (!target) {
    fitPageToViewport();
    return;
  }

  const sec = target.sectionId ? (canvas.sections || []).find((s) => s.id === target.sectionId) : null;
  if (sec && sec.width <= 12000 && sec.height <= 8000) {
    fitWorldRectToViewport(sec.x, sec.y, sec.width, Math.min(sec.height, 4200), { maxZoom: 0.55, pad: 90 });
  } else {
    fitWorldRectToViewport(target.x - 400, target.y - 250, Math.max(target.width + 1600, 3200), Math.max(target.height + 500, 1800), {
      maxZoom: 0.65,
      pad: 80,
    });
  }
}

function zoomAt(factor, clientX, clientY) {
  state.userMovedCanvas = true;
  markCanvasInteracting(135);
  const rect = el.canvasStage.getBoundingClientRect();
  const cx = (clientX ?? rect.left + rect.width / 2) - rect.left;
  const cy = (clientY ?? rect.top + rect.height / 2) - rect.top;
  const nextZoom = Math.max(0.004, Math.min(16, state.zoom * factor));
  const ratio = nextZoom / state.zoom;
  state.panX = cx - (cx - state.panX) * ratio;
  state.panY = cy - (cy - state.panY) * ratio;
  state.zoom = nextZoom;
  applyCanvasTransform();
}

function clientToWorld(clientX, clientY) {
  const rect = el.canvasStage.getBoundingClientRect();
  return {
    wx: (clientX - rect.left - state.panX) / state.zoom,
    wy: (clientY - rect.top - state.panY) / state.zoom,
    sx: clientX - rect.left,
    sy: clientY - rect.top,
  };
}

async function refreshMemoryBadge() {
  try {
    const mem = await figLens.getMemory();
    if (mem.engine === 'rust-hybrid') {
      el.memoryBadge.textContent = `Rust: ${mem.rustRssMB} MB • Worker: ${mem.workerRssMB} MB`;
    } else {
      el.memoryBadge.textContent = `Worker: ${mem.heapUsedMB}/${mem.rssMB} MB`;
    }
  } catch {
    // Ignore transient worker init
  }
}

async function refreshMcpInfo() {
  state.mcpInfo = await figLens.getMcpInfo();
  el.mcpPillText.textContent = `MCP :${state.mcpInfo.port}`;
  el.mcpUrlCode.textContent = state.mcpInfo.mcpUrl;
  el.mcpCliCode.textContent = state.mcpInfo.claudeCliCommand;
  el.mcpJsonCode.textContent = state.mcpInfo.claudeJson;
  el.mcpStdioCode.textContent = state.mcpInfo.stdioConfig;
}

async function refreshRecentList() {
  const recents = await figLens.getRecent();
  if (!recents.length) {
    el.recentList.innerHTML = '';
    return;
  }
  el.recentList.innerHTML = `
    <div class="group-heading">Recent Files</div>
    ${recents
      .map(
        (r) => `
      <div class="recent-item" data-path="${escapeHtml(r.filePath)}">
        <div>
          <div class="row-title">${escapeHtml(r.fileName)}</div>
          <div class="row-meta">${formatNumber(r.nodeCount)} nodes • ${formatNumber(r.screenCount)} screens • ${formatBytesMB(r.fileSize)}</div>
        </div>
        <span class="btn-mini">Open</span>
      </div>`
      )
      .join('')}
  `;
  for (const row of el.recentList.querySelectorAll('.recent-item')) {
    row.addEventListener('click', () => handleOpenFile(row.dataset.path));
  }
}

async function handleOpenFile(filePath) {
  try {
    setLoading(true, 'Indexing .fig archive...', filePath, 15);
    const status = await figLens.openFile(filePath);
    if (!status) setLoading(false);
  } catch (err) {
    setLoading(false);
    showToast(`Failed to open file: ${err.message}`);
  }
}

async function applyDocumentStatus(status) {
  const sig = status?.loaded ? `${status.filePath}|${status.docKey}|${status.indexedAt}` : '';
  if (sig && state._appliedDocSig === sig && (state.pageCanvas || state.screenBundle)) {
    setLoading(false);
    return;
  }
  state._appliedDocSig = sig;
  state.docStatus = status;
  state.canUndo = Boolean(status?.canUndo);
  state.canRedo = Boolean(status?.canRedo);
  updateUndoRedoButtons();
  state.screenBundles.clear();
  clearCanvasTiles();
  clearHdRegionOverlays();
  renderQueue.length = 0;
  glSurface.setDocumentKey(status?.docKey || null);
  el.artboardFrame.classList.remove('gl-rendered');

  if (!status?.loaded) {
    el.docBadge.textContent = 'No file loaded';
    el.docBadge.classList.add('muted');
    el.cursorDock.classList.add('hidden');
    return;
  }

  el.emptyState.classList.add('hidden');
  el.canvasWorld.classList.remove('hidden');
  el.cursorDock.classList.remove('hidden');
  el.docBadge.classList.remove('muted');
  el.docBadge.textContent = `${status.fileName} • ${formatNumber(status.stats?.totalNodes)} nodes • ${formatNumber(status.stats?.totalScreens)} screens • ${formatNumber(status.stats?.totalImages)} imgs`;

  await renderPagesSidebar();
  state.activePageId = status.activePageId;
  await activatePage(state.activePageId, { focusScreenId: status.selectedScreenId, selectNodeIds: status.selectedNodeIds });
  refreshMemoryBadge();
}

async function renderPagesSidebar() {
  const includeInternal = el.chkInternalPages.checked;
  const pages = await figLens.listPages({ includeInternal });
  el.pagesList.innerHTML = pages
    .map(
      (p) => `
    <div class="page-item ${p.id === state.activePageId ? 'active' : ''}" data-page-id="${escapeHtml(p.id)}">
      <span class="row-title">${escapeHtml(p.name)}</span>
      <span class="page-count">${formatNumber(p.screenCount)}</span>
    </div>`
    )
    .join('');

  for (const item of el.pagesList.querySelectorAll('.page-item')) {
    item.addEventListener('click', async () => {
      const pid = item.dataset.pageId;
      state.activePageId = pid;
      await renderPagesSidebar();
      await activatePage(pid);
    });
  }
}

async function activatePage(pageId, { focusScreenId = null, selectNodeIds = null } = {}) {
  state.activePageId = pageId;
  clearMeasureOverlay();
  renderQueue.length = 0;

  await loadScreensForPage(pageId);
  const canvasData = await figLens.getPageCanvas({ pageId });
  state.pageCanvas = canvasData;
  state.canUndo = Boolean(canvasData.canUndo);
  state.canRedo = Boolean(canvasData.canRedo);
  updateUndoRedoButtons();
  state.screenMap.clear();
  for (const s of canvasData.screens || []) {
    state.screenMap.set(s.id, s);
  }
  rebuildScreenSpatialIndex(canvasData.screens || []);

  const targetScreenId =
    (focusScreenId && state.screenMap.has(focusScreenId) ? focusScreenId : null) ||
    canvasData.screens?.[0]?.id ||
    null;
  state.activeScreenId = targetScreenId;

  if (state.viewMode === 'canvas') {
    buildFullCanvasSections();
    smartInitialCameraForPage(targetScreenId);
    syncVisibleCanvasTiles();
    if (targetScreenId) {
      await ensureScreenBundle(targetScreenId, { priority: true });
      const initialIds = selectNodeIds?.length ? selectNodeIds : [targetScreenId];
      await selectElements(initialIds, { pushToWorker: true });
    }
    setLoading(false);
  } else if (targetScreenId) {
    await loadFocusScreen(targetScreenId, { selectNodeIds: selectNodeIds?.length ? selectNodeIds : [targetScreenId] });
  } else {
    setLoading(false);
  }
}

async function loadScreensForPage(pageId) {
  const res = await figLens.listScreens({ pageId, query: state.searchQuery, limit: 1000 });
  state.screens = res.screens || [];
  renderScreensList();
}

function renderScreensList() {
  if (!state.screens.length) {
    el.panelScreens.innerHTML = '<div class="row-meta" style="padding:12px;">No screens match on this page.</div>';
    return;
  }

  const groups = new Map();
  for (const s of state.screens) {
    const key = s.sectionName || 'Top-Level Frames';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }

  const activeScreenId = state.activeScreenId;
  let html = '';
  for (const [groupName, items] of groups) {
    html += `<div class="group-heading">${escapeHtml(groupName)} (${items.length})</div>`;
    for (const s of items) {
      const active = s.id === activeScreenId ? 'active' : '';
      html += `
        <div class="screen-row ${active}" data-screen-id="${escapeHtml(s.id)}">
          <div class="row-top">
            <span class="row-title">${escapeHtml(s.name)}</span>
            <span class="row-meta">${Math.round(s.width)}×${Math.round(s.height)}</span>
          </div>
          <div class="row-meta">${escapeHtml(s.type)} • ${formatNumber(s.nodeCount)} layers • ${escapeHtml(s.id)}</div>
        </div>`;
    }
  }
  el.panelScreens.innerHTML = html;

  for (const row of el.panelScreens.querySelectorAll('.screen-row')) {
    row.addEventListener('click', () => jumpToScreen(row.dataset.screenId));
    row.addEventListener('dblclick', () => {
      setViewMode('focus');
      jumpToScreen(row.dataset.screenId);
    });
  }
  el.panelScreens.querySelector('.screen-row.active')?.scrollIntoView({ block: 'nearest' });
}

function setViewMode(mode) {
  if (mode !== 'canvas' && mode !== 'focus') return;
  if (state.viewMode === mode) return;
  state.viewMode = mode;
  clearMeasureOverlay();

  for (const btn of el.viewModePills.querySelectorAll('.mode-pill')) {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  }

  if (mode === 'focus') {
    el.sectionsLayer.classList.add('hidden');
    el.screensLayer.classList.add('hidden');
    el.artboardFrame.classList.remove('hidden');
    if (state.activeScreenId) {
      loadFocusScreen(state.activeScreenId, { selectNodeIds: state.selectedNodeIds });
    }
  } else {
    el.artboardFrame.classList.add('hidden');
    el.sectionsLayer.classList.remove('hidden');
    el.screensLayer.classList.remove('hidden');
    buildFullCanvasSections();
    smartInitialCameraForPage(state.activeScreenId);
    syncVisibleCanvasTiles();
    if (state.activeScreenId) {
      ensureScreenBundle(state.activeScreenId, { priority: true }).then(() => {
        updateAllSvgHighlights();
      });
    }
  }
}

async function jumpToScreen(screenId, { selectNodeIds = null, force = false } = {}) {
  if (!screenId) return;
  state.activeScreenId = screenId;
  renderScreensList();

  if (state.viewMode === 'focus') {
    await loadFocusScreen(screenId, { selectNodeIds, force });
    return;
  }

  // Canvas mode: pan smoothly to the screen, mount/render it, and select
  const sc = state.screenMap.get(screenId);
  if (sc) {
    fitWorldRectToViewport(sc.x, sc.y, sc.width, sc.height, { maxZoom: 0.95, pad: 96 });
  }
  const bundle = await ensureScreenBundle(screenId, { priority: true, force });
  if (bundle) {
    state.screenBundle = bundle;
    renderLayersPanel(bundle);
  }
  await selectElements(selectNodeIds?.length ? selectNodeIds : [screenId], { pushToWorker: true });
}

async function loadFocusScreen(screenId, { selectNodeIds = null, force = false } = {}) {
  try {
    setLoading(true, 'Materializing & rendering screen...', `Screen ${screenId}`, 45);
    const scMeta = state.screenMap.get(screenId) || { width: 1200, height: 900 };
    const initialScale = Math.max(1, computeDesiredTileScale(scMeta, { minScale: 1 }));
    const bundle = await figLens.getScreenBundle({ screenId, scale: initialScale, force });
    putCachedBundle(screenId, bundle);
    state.activeScreenId = screenId;
    state.screenBundle = bundle;

    el.sectionsLayer.classList.add('hidden');
    el.screensLayer.classList.add('hidden');
    el.artboardFrame.classList.remove('hidden');
    clearHdRegionOverlays();
    el.artboardFrame.style.width = `${bundle.width}px`;
    el.artboardFrame.style.height = `${bundle.height}px`;
    el.screenImage.src = bundle.renderUrl || bundle.pngDataUrl;

    if (glSurface.isActive()) {
      if (force) glSurface.invalidateScreen(screenId);
      const editVer = scMeta.editVersion || bundle.editVersion || 0;
      el.artboardFrame.classList.toggle('gl-rendered', glSurface.hasScreen(screenId, editVer));
      glSurface.enqueueScreen(screenId, editVer, true);
    } else {
      el.artboardFrame.classList.remove('gl-rendered');
    }

    renderHitboxSvgInto(el.hitboxSvg, bundle);
    renderLayersPanel(bundle);
    renderScreensList();

    fitScreenToViewport();
    setLoading(false);
    scheduleHdRegionSync();

    const targets = selectNodeIds?.length ? selectNodeIds : [bundle.screenId];
    await selectElements(targets, { pushToWorker: true });
    refreshMemoryBadge();
  } catch (err) {
    setLoading(false);
    showToast(`Render error: ${err.message}`);
  }
}

function clearCanvasTiles() {
  el.sectionsLayer.innerHTML = '';
  el.screensLayer.innerHTML = '';
  state.screenTiles.clear();
  el.worldOverlaySvg.innerHTML = '';
}

function buildFullCanvasSections() {
  el.sectionsLayer.innerHTML = '';
  el.screensLayer.innerHTML = '';
  state.screenTiles.clear();
  const sections = state.pageCanvas?.sections || [];
  const frag = document.createDocumentFragment();
  for (const sec of sections) {
    const box = document.createElement('div');
    box.className = 'canvas-section';
    box.style.transform = `translate(${sec.x}px, ${sec.y}px)`;
    box.style.width = `${Math.max(1, sec.width)}px`;
    box.style.height = `${Math.max(1, sec.height)}px`;

    const pill = document.createElement('div');
    pill.className = 'section-label-pill';
    pill.textContent = `${sec.name} (${sec.screenIds?.length || 0})`;
    box.appendChild(pill);
    frag.appendChild(box);
  }
  el.sectionsLayer.appendChild(frag);
}

function createScreenTile(sc) {
  const tile = document.createElement('div');
  tile.className = 'canvas-screen-tile';
  tile.dataset.screenId = sc.id;
  tile.style.transform = `translate(${sc.x}px, ${sc.y}px)`;
  tile.style.width = `${Math.max(1, sc.width)}px`;
  tile.style.height = `${Math.max(1, sc.height)}px`;

  const label = document.createElement('div');
  label.className = 'screen-tile-label';
  label.textContent = `${sc.name} • ${Math.round(sc.width)}×${Math.round(sc.height)}`;
  tile.appendChild(label);

  const ph = document.createElement('div');
  ph.className = 'screen-tile-placeholder';
  ph.innerHTML = `<div class="ph-title">${escapeHtml(sc.name)}</div><div class="ph-meta">${Math.round(sc.width)} × ${Math.round(sc.height)} • ${formatNumber(sc.nodeCount)} layers</div>`;
  tile.appendChild(ph);

  const img = document.createElement('img');
  img.className = 'screen-image hidden';
  img.alt = sc.name;
  img.draggable = false;
  tile.appendChild(img);

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('hitbox-svg');
  tile.appendChild(svg);

  const bundle = getCachedBundle(sc.id);
  const url = bundle?.renderUrl || bundle?.pngDataUrl || sc.renderUrl;
  if (url) {
    applyTileRender(tile, img, ph, svg, sc, url, bundle);
  }

  return { el: tile, img, ph, svg, screen: sc };
}

function applyTileRender(tileEl, imgEl, phEl, svgEl, sc, renderUrl, bundle) {
  if (renderUrl && imgEl.dataset.srcLoaded !== renderUrl) {
    imgEl.dataset.srcLoaded = renderUrl;
    imgEl.src = renderUrl;
  }
  imgEl.classList.remove('hidden');
  phEl.classList.add('hidden');
  tileEl.classList.add('rendered');
  if (bundle) {
    renderHitboxSvgInto(svgEl, bundle);
  }
}

function scheduleCanvasSync() {
  if (state.viewMode !== 'canvas' || !state.pageCanvas) return;
  if (tileSyncRaf) return;
  tileSyncRaf = requestAnimationFrame(() => {
    tileSyncRaf = 0;
    syncVisibleCanvasTiles();
  });
}

let hasMoreVisibleRenderWork = false;

function computeDesiredTileScale(sc, { minScale = 0.25 } = {}) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, sc?.width || 1);
  const h = Math.max(1, sc?.height || 1);
  const maxDim = Math.max(w, h);
  const effZoom = Math.max(0.01, state.zoom * dpr);
  const pixelSpan = maxDim * effZoom;

  let desired;
  if (pixelSpan < 240 && minScale < 1) {
    // Fast crisp thumbnail when zoomed out across many screens
    desired = pixelSpan < 90 ? 0.25 : 0.5;
  } else if (effZoom <= 1.2) {
    desired = 1;
  } else if (effZoom <= 2.4) {
    desired = 2;
  } else {
    desired = 4;
  }

  const maxSideScale = 4096 / maxDim;
  const maxAreaScale = Math.sqrt(16_000_000 / Math.max(1, w * h));
  const safeCap = Math.max(0.25, Math.min(4, maxSideScale, maxAreaScale));

  const tiers = [4, 2, 1, 0.5, 0.25];
  for (const t of tiers) {
    if (t <= desired && t <= safeCap + 0.01) {
      return Math.max(minScale, t);
    }
  }
  return Math.max(minScale, 0.25);
}

function clearHdRegionOverlays(onlyScreenId = null) {
  if (!onlyScreenId) {
    for (const ov of document.querySelectorAll('.hd-region-overlay')) {
      ov.remove();
    }
    return;
  }
  const tileRec = state.screenTiles.get(onlyScreenId);
  tileRec?.el.querySelector('.hd-region-overlay')?.remove();
  if (state.viewMode === 'focus' && state.activeScreenId === onlyScreenId) {
    el.artboardFrame.querySelector('.hd-region-overlay')?.remove();
  }
}

function scheduleHdRegionSync() {
  clearTimeout(hdRegionTimer);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (!state.docStatus?.loaded) return;
  if (state.zoom * dpr <= 1.25) {
    clearHdRegionOverlays();
    return;
  }
  const waitMs = isCanvasInteracting() ? Math.max(95, interactingUntil - Date.now() + 20) : 95;
  hdRegionTimer = setTimeout(() => {
    if (!isCanvasInteracting()) {
      syncHdRegionOverlays();
    }
  }, waitMs);
}

async function syncHdRegionOverlays() {
  if (!state.docStatus?.loaded) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const effScale = Math.min(16, state.zoom * dpr);
  if (effScale <= 1.25) {
    clearHdRegionOverlays();
    return;
  }

  const seq = ++hdRegionSeq;
  const stageW = el.canvasStage.clientWidth || 800;
  const stageH = el.canvasStage.clientHeight || 600;
  const vpWorld = getViewportWorldBounds(120);

  const targets = [];
  if (state.viewMode === 'focus' && state.screenBundle) {
    const sc = state.screenBundle;
    if (glSurface.isActive() && glSurface.hasScreen(sc.screenId, sc.editVersion || 0)) {
      clearHdRegionOverlays();
      return;
    }
    const bundleScale = sc.scale || 1;
    if (effScale > bundleScale * 1.15) {
      const rx0 = Math.max(0, vpWorld.x0);
      const ry0 = Math.max(0, vpWorld.y0);
      const rx1 = Math.min(sc.width, vpWorld.x1);
      const ry1 = Math.min(sc.height, vpWorld.y1);
      if (rx1 > rx0 + 2 && ry1 > ry0 + 2) {
        targets.push({ screenId: sc.screenId, container: el.artboardFrame, rx0, ry0, rx1, ry1 });
      }
    }
  } else if (state.viewMode === 'canvas') {
    const candidates = [];
    const glActive = glSurface.isActive();
    for (const [sid, tileRec] of state.screenTiles) {
      const s = tileRec.screen;
      if (glActive && glSurface.hasScreen(sid, s.editVersion || 0)) continue;
      const sb = { x0: s.x, y0: s.y, x1: s.x + s.width, y1: s.y + s.height };
      if (!boxesIntersect(vpWorld, sb)) continue;
      const bundle = getCachedBundle(sid);
      const curScale = bundle?.scale || s.renderedScale || 1;
      if (effScale <= curScale * 1.15) continue;
      const cx = s.x + s.width / 2;
      const cy = s.y + s.height / 2;
      const distSq = (cx - vpWorld.centerX) ** 2 + (cy - vpWorld.centerY) ** 2;
      candidates.push({ sid, tileRec, s, distSq });
    }
    candidates.sort((a, b) => a.distSq - b.distSq);
    for (const c of candidates.slice(0, 2)) {
      const rx0 = Math.max(0, vpWorld.x0 - c.s.x);
      const ry0 = Math.max(0, vpWorld.y0 - c.s.y);
      const rx1 = Math.min(c.s.width, vpWorld.x1 - c.s.x);
      const ry1 = Math.min(c.s.height, vpWorld.y1 - c.s.y);
      if (rx1 > rx0 + 2 && ry1 > ry0 + 2) {
        targets.push({ screenId: c.sid, container: c.tileRec.el, rx0, ry0, rx1, ry1 });
      }
    }
  }

  if (!targets.length) {
    if (stageW > 0 && stageH > 0) clearHdRegionOverlays();
    return;
  }

  for (const t of targets) {
    try {
      const res = await figLens.getScreenRegion({
        screenId: t.screenId,
        rx0: t.rx0,
        ry0: t.ry0,
        rx1: t.rx1,
        ry1: t.ry1,
        scale: effScale,
      });
      if (seq !== hdRegionSeq) return;
      let ov = t.container.querySelector('.hd-region-overlay');
      if (!ov) {
        ov = document.createElement('img');
        ov.className = 'hd-region-overlay';
        ov.alt = '';
        ov.draggable = false;
        const svgSibling = t.container.querySelector('.hitbox-svg');
        if (svgSibling) t.container.insertBefore(ov, svgSibling);
        else t.container.appendChild(ov);
      }
      ov.style.left = `${res.rx0}px`;
      ov.style.top = `${res.ry0}px`;
      ov.style.width = `${res.rx1 - res.rx0}px`;
      ov.style.height = `${res.ry1 - res.ry0}px`;
      ov.src = `data:${res.mimeType || 'image/png'};base64,${res.base64}`;
    } catch {
      // Non-fatal region overlay fallback
    }
  }
}

function syncVisibleCanvasTiles() {
  if (state.viewMode !== 'canvas' || !state.pageCanvas) return;
  const vb = getViewportWorldBounds(380);
  const candidateScreens = querySpatialScreens(vb);
  const activeScreen = state.activeScreenId ? state.screenMap.get(state.activeScreenId) : null;
  const screens =
    activeScreen && !candidateScreens.includes(activeScreen)
      ? [...candidateScreens, activeScreen]
      : candidateScreens;
  const visibleIds = new Set();
  const visibleUnrendered = [];

  const glActive = glSurface.isActive();
  const glCandidates = [];

  for (const s of screens) {
    const sb = { x0: s.x, y0: s.y, x1: s.x + s.width, y1: s.y + s.height };
    const isSel = s.id === state.activeScreenId;
    if (isSel || boxesIntersect(vb, sb)) {
      visibleIds.add(s.id);
      if (!state.screenTiles.has(s.id)) {
        const created = createScreenTile(s);
        state.screenTiles.set(s.id, created);
        el.screensLayer.appendChild(created.el);
      }
      const tileRec = state.screenTiles.get(s.id);
      tileRec.screen = s;
      tileRec.el.classList.toggle('active-screen', isSel);

      const hasGl = glActive && glSurface.hasScreen(s.id, s.editVersion || 0);
      tileRec.el.classList.toggle('gl-rendered', hasGl);

      const cx = s.x + s.width / 2;
      const cy = s.y + s.height / 2;
      const distSq = (cx - vb.centerX) ** 2 + (cy - vb.centerY) ** 2;

      if (glActive && !hasGl) {
        glCandidates.push({ id: s.id, editVersion: s.editVersion || 0, distSq, isSel });
      }

      const bundle = getCachedBundle(s.id);
      if (bundle && !tileRec.svg.dataset.populated) {
        renderHitboxSvgInto(tileRec.svg, bundle);
      }

      if (hasGl) {
        continue;
      }

      const desiredScale = computeDesiredTileScale(s);
      const currentScale = bundle?.scale || s.renderedScale || 0;
      const hasImg = Boolean(bundle?.renderUrl || bundle?.pngDataUrl || s.renderUrl);
      const editStale = Boolean(bundle && (s.editVersion || 0) > (bundle.editVersion || 0));
      const needsUpgrade = hasImg && desiredScale > currentScale * 1.35 && currentScale < 4;

      if (!hasImg || needsUpgrade || editStale) {
        visibleUnrendered.push({ id: s.id, distSq, scale: desiredScale, force: editStale });
      }
    }
  }

  if (glActive && glCandidates.length > 0 && !isCanvasInteracting()) {
    glCandidates.sort((a, b) => a.distSq - b.distSq);
    for (const c of glCandidates.slice(0, MAX_GL_SCREENS_IN_VIEW)) {
      glSurface.enqueueScreen(c.id, c.editVersion, c.isSel);
    }
  }
  syncGlViewportRender();

  for (const [id, tileRec] of state.screenTiles) {
    if (!visibleIds.has(id)) {
      tileRec.el.remove();
      state.screenTiles.delete(id);
    }
  }

  // Rebuild prioritized background render queue from closest visible screens
  if (visibleUnrendered.length > 0) {
    visibleUnrendered.sort((a, b) => a.distSq - b.distSq);
    const keep = visibleUnrendered.slice(0, 24);
    hasMoreVisibleRenderWork = visibleUnrendered.length > keep.length;
    for (const item of keep) {
      const alreadyQueued = renderQueue.find((q) => q.screenId === item.id);
      if (!renderInFlightIds.has(item.id) && !alreadyQueued) {
        renderQueue.push({ screenId: item.id, scale: item.scale, force: item.force });
      } else if (alreadyQueued && item.scale > alreadyQueued.scale) {
        alreadyQueued.scale = item.scale;
      }
    }
    pumpRenderQueue();
  } else {
    hasMoreVisibleRenderWork = false;
  }
}

async function ensureScreenBundle(screenId, { priority = false, force = false, scale = null } = {}) {
  if (!screenId) return null;
  const sc = state.screenMap.get(screenId);
  const targetScale = scale ?? computeDesiredTileScale(sc || { width: 800, height: 600 }, { minScale: priority ? 1 : 0.25 });

  if (!force) {
    const cached = getCachedBundle(screenId);
    const editOk = !sc || (cached?.editVersion || 0) >= (sc.editVersion || 0);
    if (cached && editOk && (cached.scale || 1) >= targetScale * 0.95) {
      return cached;
    }
  }

  if (priority) {
    const qIdx = renderQueue.findIndex((q) => q.screenId === screenId);
    if (qIdx !== -1) renderQueue.splice(qIdx, 1);
  }

  const tileRec = state.screenTiles.get(screenId);
  if (tileRec && !tileRec.el.classList.contains('rendered')) {
    const phMeta = tileRec.ph.querySelector('.ph-meta');
    if (phMeta) phMeta.textContent = 'Rendering preview...';
  }

  renderInFlightIds.add(screenId);
  try {
    const bundle = await figLens.getScreenBundle({ screenId, scale: targetScale, force });
    putCachedBundle(screenId, bundle);
    if (sc) {
      sc.renderUrl = bundle.renderUrl || bundle.pngDataUrl;
      sc.renderedScale = bundle.scale;
      sc.editVersion = bundle.editVersion || 0;
    }
    const curTile = state.screenTiles.get(screenId);
    if (curTile) {
      applyTileRender(
        curTile.el,
        curTile.img,
        curTile.ph,
        curTile.svg,
        sc || bundle,
        bundle.renderUrl || bundle.pngDataUrl,
        bundle
      );
      updateAllSvgHighlights();
    }
    if (screenId === state.activeScreenId) {
      state.screenBundle = bundle;
    }
    return bundle;
  } finally {
    renderInFlightIds.delete(screenId);
  }
}

async function pumpRenderQueue() {
  if (renderPumpActive || isCanvasInteracting()) return;
  renderPumpActive = true;
  try {
    while (renderQueue.length > 0 && state.viewMode === 'canvas') {
      const job = renderQueue.shift();
      if (!job?.screenId) continue;
      if (!state.screenTiles.has(job.screenId)) continue;
      el.renderQueuePill.textContent = `Rendering visible (${renderQueue.length + 1})...`;
      el.renderQueuePill.classList.remove('hidden');
      try {
        await ensureScreenBundle(job.screenId, { priority: false, scale: job.scale, force: Boolean(job.force) });
      } catch {
        // Ignore non-fatal tile render failure and move on
      }
    }
  } finally {
    renderPumpActive = false;
    el.renderQueuePill.classList.add('hidden');
    if (hasMoreVisibleRenderWork && state.viewMode === 'canvas') {
      setTimeout(() => syncVisibleCanvasTiles(), 16);
    } else {
      scheduleHdRegionSync();
    }
  }
}

function renderHitboxSvgInto(_svgEl, _bundle) {
  // Interactive selection, hover, and redlines are unified in #world-overlay-svg via renderWorldOverlay()
  // keeping DOM node counts tiny even when browsing 900+ screens on Full Design Canvas.
  renderWorldOverlay();
}

function updateAllSvgHighlights() {
  if (state.viewMode === 'canvas') {
    for (const tileRec of state.screenTiles.values()) {
      tileRec.el.classList.toggle('active-screen', tileRec.screen.id === state.activeScreenId);
    }
  }
  renderWorldOverlay();
}

function renderLayersPanel(bundle) {
  const boxes = bundle?.hitBoxes || [];
  if (!boxes.length) {
    el.panelLayers.innerHTML = '<div class="row-meta" style="padding:12px;">Click a screen to view its layers.</div>';
    return;
  }

  const selSet = new Set(state.selectedNodeIds);
  const limit = 1200;
  const visibleBoxes = boxes.slice(0, limit);
  el.panelLayers.innerHTML = visibleBoxes
    .map((b) => {
      const pad = Math.min(8, b.depth) * 11;
      const active = selSet.has(b.id) ? 'active' : '';
      return `
        <div class="layer-row ${active}" data-node-id="${escapeHtml(b.id)}" style="padding-left:${8 + pad}px">
          <span class="layer-type">${escapeHtml(b.type.slice(0, 4))}</span>
          <span class="row-title">${escapeHtml(b.name)}</span>
          <span class="row-meta">${Math.round(b.w)}×${Math.round(b.h)}</span>
        </div>`;
    })
    .join('');

  for (const row of el.panelLayers.querySelectorAll('.layer-row')) {
    row.addEventListener('click', (e) => {
      if (e.shiftKey) {
        toggleMultiSelectId(row.dataset.nodeId);
      } else {
        selectElements([row.dataset.nodeId]);
      }
    });
  }
}

async function runGlobalSearch(query) {
  if (!state.docStatus?.loaded) return;
  const q = String(query || '').trim();
  if (!q) {
    state.searchMatches = [];
    el.panelSearch.innerHTML = '<div class="row-meta" style="padding:12px;">Type text/layer name &amp; press Enter.</div>';
    return;
  }
  const matches = await figLens.findNodes({ query: q, limit: 60 });
  state.searchMatches = matches;
  if (!matches.length) {
    el.panelSearch.innerHTML = `<div class="row-meta" style="padding:12px;">No matches for "${escapeHtml(q)}".</div>`;
    return;
  }

  el.panelSearch.innerHTML = matches
    .map(
      (m) => `
    <div class="search-row" data-node-id="${escapeHtml(m.id)}" data-screen-id="${escapeHtml(m.screenId)}" data-page-id="${escapeHtml(m.pageId || '')}">
      <div class="row-top">
        <span class="row-title">${escapeHtml(m.name)}</span>
        <span class="layer-type">${escapeHtml(m.type)}</span>
      </div>
      <div class="row-meta">${escapeHtml(m.pageName || '')} › ${escapeHtml(m.screenName || m.screenId)}</div>
      ${m.text ? `<div class="row-meta">"${escapeHtml(m.text.slice(0, 70))}"</div>` : ''}
    </div>`
    )
    .join('');

  for (const row of el.panelSearch.querySelectorAll('.search-row')) {
    row.addEventListener('click', async () => {
      const nodeId = row.dataset.nodeId;
      const screenId = row.dataset.screenId;
      const pageId = row.dataset.pageId;
      if (pageId && pageId !== state.activePageId) {
        state.activePageId = pageId;
        await renderPagesSidebar();
        await activatePage(pageId, { focusScreenId: screenId, selectNodeIds: [nodeId] });
      } else {
        await jumpToScreen(screenId, { selectNodeIds: [nodeId] });
      }
    });
  }
}

let selectReqSeq = 0;

function toggleMultiSelectId(nodeId) {
  if (!nodeId) return;
  const cur = new Set(state.selectedNodeIds);
  if (cur.has(nodeId) && cur.size > 1) {
    cur.delete(nodeId);
  } else {
    cur.add(nodeId);
  }
  selectElements([...cur]);
}

async function selectElements(nodeIds, { pushToWorker = true } = {}) {
  const cleanIds = [...new Set((Array.isArray(nodeIds) ? nodeIds : [nodeIds]).filter(Boolean))];
  if (!cleanIds.length) return;
  const primaryId = cleanIds[0];
  const reqId = ++selectReqSeq;

  state.selectedNodeIds = cleanIds;
  state.selectedNodeId = primaryId;
  updateAllSvgHighlights();

  const selSet = new Set(cleanIds);
  for (const row of el.panelLayers.querySelectorAll('.layer-row.active')) {
    row.classList.remove('active');
  }
  for (const id of selSet) {
    const activeLayerRow = el.panelLayers.querySelector(`.layer-row[data-node-id="${CSS.escape(id)}"]`);
    if (activeLayerRow) activeLayerRow.classList.add('active');
  }
  if (state.sidebarTab === 'layers') {
    el.panelLayers.querySelector(`.layer-row[data-node-id="${CSS.escape(primaryId)}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  const boxHint = getCachedBundle(state.activeScreenId)?.hitBoxes?.find((b) => b.id === primaryId);
  if (cleanIds.length > 1) {
    el.selTypeBadge.textContent = `MULTI (${cleanIds.length})`;
    el.selName.textContent = `${cleanIds.length} Elements Selected`;
    el.selId.textContent = cleanIds.slice(0, 2).join(', ') + (cleanIds.length > 2 ? '…' : '');
    el.selDims.textContent = 'Loading multi-context...';
  } else if (boxHint) {
    el.selTypeBadge.textContent = boxHint.type;
    el.selName.textContent = boxHint.name;
    el.selId.textContent = boxHint.id;
    el.selDims.textContent = `${Math.round(boxHint.w)} × ${Math.round(boxHint.h)} px • Loading context...`;
  }

  try {
    if (pushToWorker) {
      await figLens.selectNodes({
        nodeIds: cleanIds,
        screenId: state.activeScreenId || undefined,
        pageId: state.activePageId || undefined,
      });
    }

    const ctx =
      cleanIds.length > 1
        ? await figLens.getMultiNodeContext({
            nodeIds: cleanIds,
            includeJsx: true,
            includeTokens: true,
            maxJsxChars: 60000,
          })
        : await figLens.getNodeContext({
            nodeId: primaryId,
            includeJsx: true,
            includeTokens: true,
            includeMetadata: false,
            maxJsxChars: 60000,
          });

    if (reqId !== selectReqSeq) return;
    state.nodeContext = ctx;
    renderInspector(ctx);
  } catch (err) {
    if (reqId === selectReqSeq) {
      showToast(`Inspect failed: ${err.message}`);
    }
  }
}

function renderInspector(ctx) {
  if (!ctx || !ctx.node) return;
  const n = ctx.node;
  const crumbs = ctx.breadcrumbs || [];

  el.breadcrumbs.innerHTML = crumbs
    .map(
      (c, i) =>
        `${i > 0 ? '<span>›</span>' : ''}<button class="crumb-btn" data-crumb-id="${escapeHtml(c.id)}" type="button">${escapeHtml(c.name)}</button>`
    )
    .join('');
  for (const btn of el.breadcrumbs.querySelectorAll('.crumb-btn')) {
    btn.addEventListener('click', () => selectElements([btn.dataset.crumbId]));
  }

  el.selTypeBadge.textContent = ctx.multiSelect ? `MULTI (${ctx.count})` : n.type;
  el.selName.textContent = n.name;
  el.selId.textContent = ctx.multiSelect ? `${ctx.count} IDs` : n.id;
  el.selDims.textContent = `${n.bounds.width} × ${n.bounds.height} px`;
  el.btnCopyPrompt.disabled = false;
  if (el.btnCopySvg) el.btnCopySvg.disabled = false;
  if (el.btnCopyTokensCss) el.btnCopyTokensCss.disabled = false;
  el.btnSelectParent.disabled = ctx.multiSelect || crumbs.length < 2;
  el.btnSelectParent.dataset.parentId = !ctx.multiSelect && crumbs.length >= 2 ? crumbs[crumbs.length - 2].id : '';

  renderInspectorProperties(ctx);
  renderInspectorCode(ctx);
  renderInspectorTokens(ctx);
}

function renderInspectorProperties(ctx) {
  const n = ctx.node;
  const sections = [];

  if (ctx.multiSelect && ctx.nodes?.length) {
    sections.push(`
      <div class="prop-section">
        <h4>Selected Elements (${ctx.nodes.length})</h4>
        ${ctx.nodes
          .map(
            (item) => `
          <div class="layer-row child-jump" data-node-id="${escapeHtml(item.id)}">
            <span class="layer-type">${escapeHtml(item.type.slice(0, 4))}</span>
            <span class="row-title">${escapeHtml(item.name)}</span>
            <span class="row-meta">${item.bounds.width}×${item.bounds.height}</span>
          </div>`
          )
          .join('')}
      </div>
    `);
  }

  sections.push(`
    <div class="prop-section">
      <h4>${ctx.multiSelect ? 'Combined Bounds' : 'Geometry'}</h4>
      <div class="kv-grid">
        <div class="kv-box"><div class="kv-label">Position</div><div class="kv-val">${n.bounds.x}, ${n.bounds.y}</div></div>
        <div class="kv-box"><div class="kv-label">Size</div><div class="kv-val">${n.bounds.width} × ${n.bounds.height}</div></div>
        <div class="kv-box"><div class="kv-label">Opacity</div><div class="kv-val">${Math.round((n.opacity ?? 1) * 100)}%</div></div>
        <div class="kv-box"><div class="kv-label">Radius</div><div class="kv-val">${n.corners?.independentCorners ? `${n.corners.topLeft}/${n.corners.topRight}/${n.corners.bottomRight}/${n.corners.bottomLeft}` : `${n.corners?.cornerRadius || 0}px`}</div></div>
      </div>
    </div>
  `);

  if (!ctx.multiSelect && n.layout) {
    sections.push(`
      <div class="prop-section">
        <h4>Auto Layout (${escapeHtml(n.layout.mode)})</h4>
        <div class="kv-grid">
          <div class="kv-box"><div class="kv-label">Gap</div><div class="kv-val">${n.layout.itemSpacing}px</div></div>
          <div class="kv-box"><div class="kv-label">Align</div><div class="kv-val">${escapeHtml(n.layout.primaryAxisAlign)} / ${escapeHtml(n.layout.counterAxisAlign)}</div></div>
          <div class="kv-box" style="grid-column:span 2"><div class="kv-label">Padding (T R B L)</div><div class="kv-val">${n.layout.padding.top} ${n.layout.padding.right} ${n.layout.padding.bottom} ${n.layout.padding.left} px</div></div>
        </div>
      </div>
    `);
  }

  if (!ctx.multiSelect && n.typography) {
    sections.push(`
      <div class="prop-section">
        <h4>Typography</h4>
        <div class="kv-grid">
          <div class="kv-box"><div class="kv-label">Font</div><div class="kv-val">${escapeHtml(n.typography.fontFamily)} (${n.typography.fontWeight})</div></div>
          <div class="kv-box"><div class="kv-label">Size</div><div class="kv-val">${n.typography.fontSize}px</div></div>
          <div class="kv-box" style="grid-column:span 2"><div class="kv-label">Text Content</div><div class="kv-val">${escapeHtml(n.typography.text)}</div></div>
        </div>
      </div>
    `);
  }

  if (!ctx.multiSelect && n.fills?.length) {
    sections.push(`
      <div class="prop-section">
        <h4>Fills (${n.fills.length})</h4>
        ${n.fills
          .map((f) => {
            if (f.type === 'SOLID') {
              return `<div class="swatch-row copy-val" data-copy="${escapeHtml(f.hex)}">
                <div class="swatch-left"><span class="swatch-dot" style="background:${escapeHtml(f.css)}"></span><span>${escapeHtml(f.hex)}</span></div>
                <span class="row-meta">${Math.round((f.opacity ?? 1) * 100)}%</span>
              </div>`;
            }
            if (f.type === 'IMAGE') {
              return `<div class="swatch-row copy-val" data-copy="${escapeHtml(f.assetUrl || f.imageHash || '')}">
                <div class="swatch-left"><span class="type-badge">IMG</span><span>${escapeHtml((f.imageHash || '').slice(0, 14))}</span></div>
                <span class="row-meta">${escapeHtml(f.scaleMode)}</span>
              </div>`;
            }
            return `<div class="swatch-row"><span class="row-meta">${escapeHtml(f.type)}</span></div>`;
          })
          .join('')}
      </div>
    `);
  }

  if (n.assets?.length) {
    sections.push(`
      <div class="prop-section">
        <h4>Subtree Image Assets (${n.assets.length})</h4>
        ${n.assets
          .slice(0, 12)
          .map(
            (a) => `
          <div class="asset-thumb-row">
            ${a.url ? `<img class="asset-thumb" src="${escapeHtml(a.url)}" alt="asset"/>` : ''}
            <div style="min-width:0;flex:1">
              <div class="row-title">${escapeHtml(a.nodeName)}</div>
              <div class="row-meta">${escapeHtml(a.hash.slice(0, 18))}</div>
            </div>
            ${a.url ? `<button class="btn-mini copy-val" data-copy="${escapeHtml(a.url)}" type="button">Copy URL</button>` : ''}
          </div>`
          )
          .join('')}
      </div>
    `);
  }

  if (!ctx.multiSelect && n.children?.length) {
    sections.push(`
      <div class="prop-section">
        <h4>Direct Children (${n.children.length})</h4>
        ${n.children
          .slice(0, 30)
          .map(
            (c) => `
          <div class="layer-row child-jump" data-node-id="${escapeHtml(c.id)}">
            <span class="layer-type">${escapeHtml(c.type.slice(0, 4))}</span>
            <span class="row-title">${escapeHtml(c.name)}</span>
            <span class="row-meta">${c.width}×${c.height}</span>
          </div>`
          )
          .join('')}
      </div>
    `);
  }

  el.panelProps.innerHTML = sections.join('');

  for (const item of el.panelProps.querySelectorAll('.copy-val')) {
    item.addEventListener('click', async () => {
      await figLens.copyText(item.dataset.copy);
      showToast(`Copied: ${item.dataset.copy}`);
    });
  }
  for (const row of el.panelProps.querySelectorAll('.child-jump')) {
    row.addEventListener('click', () => selectElements([row.dataset.nodeId]));
  }
}

function renderInspectorCode(ctx) {
  const idLabel = ctx.multiSelect ? `${ctx.count} selected nodes` : ctx.node.id;
  el.panelJsx.innerHTML = `
    <div class="code-header-bar">
      <span class="row-meta">Focused JSX for <code>${escapeHtml(idLabel)}</code></span>
      <button id="btn-copy-jsx" class="btn-mini" type="button">Copy JSX</button>
    </div>
    <pre class="code-box">${escapeHtml(ctx.jsx || '/* No JSX generated */')}</pre>
  `;
  document.getElementById('btn-copy-jsx')?.addEventListener('click', async () => {
    await figLens.copyText(ctx.jsx || '');
    showToast('Copied component JSX');
  });

  el.panelCss.innerHTML = `
    <div class="code-header-bar">
      <span class="row-meta">Computed CSS for <code>${escapeHtml(ctx.node.name)}</code></span>
      <button id="btn-copy-css" class="btn-mini" type="button">Copy CSS</button>
    </div>
    <pre class="code-box">${escapeHtml(ctx.node.css || '/* No CSS declarations */')}</pre>
  `;
  document.getElementById('btn-copy-css')?.addEventListener('click', async () => {
    await figLens.copyText(ctx.node.css || '');
    showToast('Copied CSS rules');
  });
}

function renderInspectorTokens(ctx) {
  const t = ctx.tokens;
  if (!t) {
    el.panelTokens.innerHTML = '<div class="row-meta" style="padding:10px;">No tokens extracted.</div>';
    return;
  }
  el.panelTokens.innerHTML = `
    <div class="prop-section">
      <h4>Colors in Selection (${t.colors.length})</h4>
      ${t.colors
        .map(
          (c) => `
        <div class="swatch-row copy-token" data-copy="${escapeHtml(c.hex)}">
          <div class="swatch-left"><span class="swatch-dot" style="background:${escapeHtml(c.hex)}"></span><span>${escapeHtml(c.hex)}</span></div>
          <span class="row-meta">${c.count}×</span>
        </div>`
        )
        .join('')}
    </div>
    <div class="prop-section">
      <h4>Spacing &amp; Radii</h4>
      <div class="kv-grid">
        <div class="kv-box"><div class="kv-label">Gaps (px)</div><div class="kv-val">${t.spacing.join(', ') || '--'}</div></div>
        <div class="kv-box"><div class="kv-label">Radii (px)</div><div class="kv-val">${t.radii.join(', ') || '--'}</div></div>
      </div>
    </div>
    <div class="prop-section">
      <h4>Typography Scale (${t.typography.length})</h4>
      ${t.typography
        .map(
          (ty) => `
        <div class="kv-box" style="margin-bottom:5px;">
          <div class="kv-val">${escapeHtml(ty.fontFamily)} • ${ty.fontSize}px / ${ty.fontWeight}</div>
          <div class="kv-label">Used ${ty.count}×</div>
        </div>`
        )
        .join('')}
    </div>
  `;
  for (const row of el.panelTokens.querySelectorAll('.copy-token')) {
    row.addEventListener('click', async () => {
      await figLens.copyText(row.dataset.copy);
      showToast(`Copied color ${row.dataset.copy}`);
    });
  }
}

function switchTab(groupEl, tabName, panelsMap) {
  for (const btn of groupEl.querySelectorAll('.seg-tab')) {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  }
  for (const [k, panelEl] of Object.entries(panelsMap)) {
    panelEl.classList.toggle('hidden', k !== tabName);
  }
}

// ---------- Spatial Hit-Testing, Redline Measuring & Marquee Box ----------

function toWorldRect(box, screenId) {
  if (state.viewMode === 'focus') {
    return { id: box.id, pid: box.pid, name: box.name, x: box.x, y: box.y, w: box.w, h: box.h, screenId };
  }
  const sc = state.screenMap.get(screenId);
  const ox = sc ? sc.x : 0;
  const oy = sc ? sc.y : 0;
  return { id: box.id, pid: box.pid, name: box.name, x: ox + box.x, y: oy + box.y, w: box.w, h: box.h, screenId };
}

function getWorldRectForNodeId(nodeId) {
  if (!nodeId) return null;
  if (state.viewMode === 'focus') {
    const b = state.screenBundle?.hitBoxes?.find((x) => x.id === nodeId);
    return b ? toWorldRect(b, state.screenBundle.screenId) : null;
  }
  const activeBundle = getCachedBundle(state.activeScreenId);
  const b = activeBundle?.hitBoxes?.find((x) => x.id === nodeId);
  if (b) return toWorldRect(b, state.activeScreenId);

  for (const [sid, bundle] of state.screenBundles) {
    const found = bundle.hitBoxes?.find((x) => x.id === nodeId);
    if (found) return toWorldRect(found, sid);
  }
  const sc = state.screenMap.get(nodeId);
  if (sc) return { id: sc.id, pid: null, name: sc.name, x: sc.x, y: sc.y, w: sc.width, h: sc.height, screenId: sc.id };
  return null;
}

function findHitsAtWorldPoint(wx, wy) {
  if (state.viewMode === 'focus') {
    if (!state.screenBundle?.hitBoxes) return { hits: [], screenId: state.screenBundle?.screenId || null };
    if (wx < 0 || wy < 0 || wx > state.screenBundle.width || wy > state.screenBundle.height) {
      return { hits: [], screenId: state.screenBundle.screenId };
    }
    const matches = [];
    for (let i = state.screenBundle.hitBoxes.length - 1; i >= 0; i -= 1) {
      const b = state.screenBundle.hitBoxes[i];
      if (wx >= b.x && wx <= b.x + b.w && wy >= b.y && wy <= b.y + b.h) {
        matches.push(b);
      }
    }
    return { hits: matches, screenId: state.screenBundle.screenId };
  }

  // Canvas mode: query spatial index at point (front-most last -> reverse iterate)
  const candidateScreens = querySpatialScreens({ x0: wx, y0: wy, x1: wx, y1: wy });
  for (let sIdx = candidateScreens.length - 1; sIdx >= 0; sIdx -= 1) {
    const sc = candidateScreens[sIdx];
    if (wx >= sc.x && wx <= sc.x + sc.width && wy >= sc.y && wy <= sc.y + sc.height) {
      const bundle = getCachedBundle(sc.id);
      if (!bundle?.hitBoxes) {
        return {
          hits: [{ id: sc.id, pid: null, name: sc.name, type: sc.type, x: 0, y: 0, w: sc.width, h: sc.height }],
          screenId: sc.id,
          unmaterialized: true,
        };
      }
      const lx = wx - sc.x;
      const ly = wy - sc.y;
      const matches = [];
      for (let i = bundle.hitBoxes.length - 1; i >= 0; i -= 1) {
        const b = bundle.hitBoxes[i];
        if (lx >= b.x && lx <= b.x + b.w && ly >= b.y && ly <= b.y + b.h) {
          matches.push(b);
        }
      }
      return { hits: matches, screenId: sc.id, unmaterialized: false };
    }
  }
  return { hits: [], screenId: null };
}

function clearMeasureOverlay() {
  renderWorldOverlay();
}

function drawMeasureLine(parts, x1, y1, x2, y2, labelText, inv) {
  const sw = Math.max(0.4, inv * 1.4);
  const tick = inv * 4;
  parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#f43f5e" stroke-width="${sw}" />`);

  if (Math.abs(y1 - y2) < 0.5) {
    parts.push(`<line x1="${x1}" y1="${y1 - tick}" x2="${x1}" y2="${y1 + tick}" stroke="#f43f5e" stroke-width="${sw}" />`);
    parts.push(`<line x1="${x2}" y1="${y2 - tick}" x2="${x2}" y2="${y2 + tick}" stroke="#f43f5e" stroke-width="${sw}" />`);
  } else if (Math.abs(x1 - x2) < 0.5) {
    parts.push(`<line x1="${x1 - tick}" y1="${y1}" x2="${x1 + tick}" y2="${y1}" stroke="#f43f5e" stroke-width="${sw}" />`);
    parts.push(`<line x1="${x2 - tick}" y1="${y2}" x2="${x2 + tick}" y2="${y2}" stroke="#f43f5e" stroke-width="${sw}" />`);
  }

  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const fontSize = inv * 10.5;
  const padX = inv * 4.5;
  const bh = inv * 15;
  const bw = Math.max(inv * 22, labelText.length * inv * 6.4 + padX * 2);
  parts.push(
    `<rect x="${mx - bw / 2}" y="${my - bh / 2}" width="${bw}" height="${bh}" rx="${inv * 3.5}" fill="#f43f5e" />`
  );
  parts.push(
    `<text x="${mx}" y="${my + inv * 3.5}" text-anchor="middle" fill="#ffffff" font-family="ui-monospace,monospace" font-weight="600" font-size="${fontSize}">${escapeHtml(labelText)}</text>`
  );
}

function renderWorldOverlay() {
  if (!state.docStatus?.loaded) {
    el.worldOverlaySvg.innerHTML = '';
    return;
  }

  const parts = [];
  const invRaw = 1 / Math.max(0.004, state.zoom);
  const strokeW = Math.max(0.4, Math.min(36, invRaw * 1.6));
  const tool = getEffectiveCursorTool();

  if (state.showBoxes) {
    for (const id of state.selectedNodeIds) {
      const r = getWorldRectForNodeId(id);
      if (!r || r.w <= 0 || r.h <= 0) continue;
      parts.push(
        `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" fill="rgba(56, 189, 248, 0.14)" stroke="#0ea5e9" stroke-width="${strokeW}" />`
      );
    }

    if (state.hoverBox?.worldRect) {
      const hr = state.hoverBox.worldRect;
      if (tool === 'measure') {
        parts.push(
          `<rect x="${hr.x}" y="${hr.y}" width="${hr.w}" height="${hr.h}" fill="rgba(244, 63, 94, 0.09)" stroke="#f43f5e" stroke-width="${strokeW}" />`
        );
      } else {
        const dash = `${strokeW * 3} ${strokeW * 2.2}`;
        parts.push(
          `<rect x="${hr.x}" y="${hr.y}" width="${hr.w}" height="${hr.h}" fill="rgba(56, 189, 248, 0.08)" stroke="#38bdf8" stroke-width="${strokeW}" stroke-dasharray="${dash}" />`
        );
      }
    }
  }

  if (tool === 'measure' && state.hoverBox) {
    appendMeasureOverlayParts(parts);
  }

  if (state.dragPreview) {
    const dp = state.dragPreview;
    if (dp.dropTarget?.worldRect) {
      const tr = dp.dropTarget.worldRect;
      const dSw = Math.max(0.5, invRaw * 2.2);
      parts.push(
        `<rect x="${tr.x}" y="${tr.y}" width="${tr.w}" height="${tr.h}" fill="rgba(16, 185, 129, 0.1)" stroke="#10b981" stroke-width="${dSw}" />`
      );
      const label = `Drop into → ${dp.dropTarget.label}`;
      const fs = invRaw * 11;
      const bh = invRaw * 18;
      const bw = Math.max(invRaw * 80, label.length * invRaw * 6.5 + invRaw * 12);
      const lx = tr.x;
      const ly = tr.y - bh - invRaw * 4;
      parts.push(`<rect x="${lx}" y="${ly}" width="${bw}" height="${bh}" rx="${invRaw * 4}" fill="#10b981" />`);
      parts.push(
        `<text x="${lx + invRaw * 6}" y="${ly + invRaw * 12.5}" fill="#052e16" font-family="ui-sans-serif,sans-serif" font-weight="700" font-size="${fs}">${escapeHtml(label)}</text>`
      );
    }
    if (dp.ghostWorldRect) {
      const gr = dp.ghostWorldRect;
      const gSw = Math.max(0.5, invRaw * 1.8);
      const gDash = `${gSw * 3} ${gSw * 2}`;
      parts.push(
        `<rect x="${gr.x}" y="${gr.y}" width="${gr.w}" height="${gr.h}" fill="rgba(56, 189, 248, 0.2)" stroke="#38bdf8" stroke-width="${gSw}" stroke-dasharray="${gDash}" />`
      );
    }
  }

  el.worldOverlaySvg.innerHTML = parts.join('');
}

function drawMeasureOverlay() {
  renderWorldOverlay();
}

function appendMeasureOverlayParts(parts) {
  if (!state.hoverBox) return;
  const target = state.hoverBox.worldRect;
  let ref = getWorldRectForNodeId(state.selectedNodeId);
  if (!ref || ref.id === target.id) {
    const bParentId = state.hoverBox.box.pid;
    const bundle = getCachedBundle(state.hoverBox.screenId);
    const parentBox = bParentId ? bundle?.hitBoxes?.find((x) => x.id === bParentId) : null;
    if (parentBox) {
      ref = toWorldRect(parentBox, state.hoverBox.screenId);
    }
  }
  if (!ref || ref.id === target.id) return;

  const inv = 1 / Math.max(0.05, state.zoom);
  const sw = Math.max(0.4, inv * 1.2);
  const dash = `${inv * 3} ${inv * 3}`;

  const aInsideB = target.x >= ref.x && target.y >= ref.y && target.x + target.w <= ref.x + ref.w && target.y + target.h <= ref.y + ref.h;
  const bInsideA = ref.x >= target.x && ref.y >= target.y && ref.x + ref.w <= target.x + target.w && ref.y + ref.h <= target.y + target.h;

  if (aInsideB || bInsideA) {
    const inner = aInsideB ? target : ref;
    const outer = aInsideB ? ref : target;
    const dTop = Math.round((inner.y - outer.y) * 10) / 10;
    const dBottom = Math.round(((outer.y + outer.h) - (inner.y + inner.h)) * 10) / 10;
    const dLeft = Math.round((inner.x - outer.x) * 10) / 10;
    const dRight = Math.round(((outer.x + outer.w) - (inner.x + inner.w)) * 10) / 10;
    const cx = inner.x + inner.w / 2;
    const cy = inner.y + inner.h / 2;
    if (dTop > 0) drawMeasureLine(parts, cx, outer.y, cx, inner.y, `${dTop}`, inv);
    if (dBottom > 0) drawMeasureLine(parts, cx, inner.y + inner.h, cx, outer.y + outer.h, `${dBottom}`, inv);
    if (dLeft > 0) drawMeasureLine(parts, outer.x, cy, inner.x, cy, `${dLeft}`, inv);
    if (dRight > 0) drawMeasureLine(parts, inner.x + inner.w, cy, outer.x + outer.w, cy, `${dRight}`, inv);
  } else {
    const aR = ref.x + ref.w;
    const bR = target.x + target.w;
    const aB = ref.y + ref.h;
    const bB = target.y + target.h;

    if (bR <= ref.x) {
      const gap = Math.round((ref.x - bR) * 10) / 10;
      const y = (Math.max(ref.y, target.y) + Math.min(aB, bB)) / 2 || target.y + target.h / 2;
      drawMeasureLine(parts, bR, y, ref.x, y, `${gap}`, inv);
      parts.push(`<line x1="${ref.x}" y1="${Math.min(ref.y, y)}" x2="${ref.x}" y2="${Math.max(aB, y)}" stroke="#f43f5e" stroke-width="${sw}" stroke-dasharray="${dash}" opacity="0.65" />`);
    } else if (aR <= target.x) {
      const gap = Math.round((target.x - aR) * 10) / 10;
      const y = (Math.max(ref.y, target.y) + Math.min(aB, bB)) / 2 || target.y + target.h / 2;
      drawMeasureLine(parts, aR, y, target.x, y, `${gap}`, inv);
      parts.push(`<line x1="${aR}" y1="${Math.min(ref.y, y)}" x2="${aR}" y2="${Math.max(aB, y)}" stroke="#f43f5e" stroke-width="${sw}" stroke-dasharray="${dash}" opacity="0.65" />`);
    }

    if (bB <= ref.y) {
      const gap = Math.round((ref.y - bB) * 10) / 10;
      const x = (Math.max(ref.x, target.x) + Math.min(aR, bR)) / 2 || target.x + target.w / 2;
      drawMeasureLine(parts, x, bB, x, ref.y, `${gap}`, inv);
      parts.push(`<line x1="${Math.min(ref.x, x)}" y1="${ref.y}" x2="${Math.max(aR, x)}" y2="${ref.y}" stroke="#f43f5e" stroke-width="${sw}" stroke-dasharray="${dash}" opacity="0.65" />`);
    } else if (aB <= target.y) {
      const gap = Math.round((target.y - aB) * 10) / 10;
      const x = (Math.max(ref.x, target.x) + Math.min(aR, bR)) / 2 || target.x + target.w / 2;
      drawMeasureLine(parts, x, aB, x, target.y, `${gap}`, inv);
      parts.push(`<line x1="${Math.min(ref.x, x)}" y1="${aB}" x2="${Math.max(aR, x)}" y2="${aB}" stroke="#f43f5e" stroke-width="${sw}" stroke-dasharray="${dash}" opacity="0.65" />`);
    }
  }
}

function collectMarqueeSelection(wx0, wy0, wx1, wy1) {
  const mRect = { x0: Math.min(wx0, wx1), y0: Math.min(wy0, wy1), x1: Math.max(wx0, wx1), y1: Math.max(wy0, wy1) };
  if (mRect.x1 - mRect.x0 < 3 || mRect.y1 - mRect.y0 < 3) return null;

  if (state.viewMode === 'focus' && state.screenBundle?.hitBoxes) {
    const innerIds = pickMarqueeNodesInScreen(state.screenBundle, 0, 0, mRect);
    return innerIds.length > 0 ? { screenId: state.screenBundle.screenId, nodeIds: innerIds } : null;
  }

  // Canvas mode: check intersecting materialized screens
  const visibleScreens = [...state.screenTiles.values()].map((t) => t.screen);
  const matchedScreens = visibleScreens.filter((sc) =>
    boxesIntersect(mRect, { x0: sc.x, y0: sc.y, x1: sc.x + sc.width, y1: sc.y + sc.height })
  );

  if (matchedScreens.length === 1) {
    const sc = matchedScreens[0];
    const bundle = getCachedBundle(sc.id);
    if (bundle?.hitBoxes) {
      const innerIds = pickMarqueeNodesInScreen(bundle, sc.x, sc.y, mRect);
      if (innerIds.length > 0) {
        return { screenId: sc.id, nodeIds: innerIds };
      }
    }
    return { screenId: sc.id, nodeIds: [sc.id] };
  }

  if (matchedScreens.length > 1) {
    return { screenId: matchedScreens[0].id, nodeIds: matchedScreens.map((s) => s.id) };
  }
  return null;
}

function pickMarqueeNodesInScreen(bundle, ox, oy, mRect) {
  const boxes = bundle.hitBoxes || [];
  const intersecting = [];
  for (const b of boxes) {
    if (b.depth === 0) continue; // skip root wrapper itself unless fallback
    const bx0 = ox + b.x;
    const by0 = oy + b.y;
    const bx1 = bx0 + b.w;
    const by1 = by0 + b.h;
    if (boxesIntersect(mRect, { x0: bx0, y0: by0, x1: bx1, y1: by1 })) {
      intersecting.push(b);
    }
  }
  if (!intersecting.length) return [];

  // Keep highest-level elements fully/mostly enclosed or smallest focused leaves if marquee only clips edges
  const enclosed = intersecting.filter((b) => {
    const bx0 = ox + b.x;
    const by0 = oy + b.y;
    return bx0 >= mRect.x0 - 2 && by0 >= mRect.y0 - 2 && bx0 + b.w <= mRect.x1 + 2 && by0 + b.h <= mRect.y1 + 2;
  });
  const pool = enclosed.length > 0 ? enclosed : intersecting;
  const poolSet = new Set(pool.map((b) => b.id));
  // Keep outermost nodes within the marquee (exclude children if parent is ALSO fully enclosed!)
  const roots = pool.filter((b) => !b.pid || !poolSet.has(b.pid));
  return (roots.length > 0 ? roots : pool).slice(0, 20).map((b) => b.id);
}

const CONTAINER_NODE_TYPES = new Set(['FRAME', 'GROUP', 'COMPONENT', 'COMPONENT_SET', 'SECTION']);

function collectSubtreeIdsFromBundle(bundle, rootId) {
  const excluded = new Set([rootId]);
  if (!bundle?.hitBoxes) return excluded;
  let added = true;
  while (added) {
    added = false;
    for (const b of bundle.hitBoxes) {
      if (!excluded.has(b.id) && b.pid && excluded.has(b.pid)) {
        excluded.add(b.id);
        added = true;
      }
    }
  }
  return excluded;
}

function findDropTargetAtWorldPoint(wx, wy, draggedNodeId, excludeSet) {
  const pickInScreen = (sc, bundle, ox, oy) => {
    const boxes = bundle?.hitBoxes || [];
    for (let i = boxes.length - 1; i >= 0; i -= 1) {
      const b = boxes[i];
      if (excludeSet.has(b.id)) continue;
      if (b.depth > 0 && !CONTAINER_NODE_TYPES.has(b.type)) continue;
      const lx = wx - ox;
      const ly = wy - oy;
      if (lx >= b.x && lx <= b.x + b.w && ly >= b.y && ly <= b.y + b.h) {
        return {
          screenId: sc.id,
          parentId: b.id,
          label: b.depth === 0 ? sc.name : `${b.name} (${sc.name})`,
          worldRect: { x: ox + b.x, y: oy + b.y, w: b.w, h: b.h },
        };
      }
    }
    return {
      screenId: sc.id,
      parentId: sc.id,
      label: sc.name,
      worldRect: { x: ox, y: oy, w: sc.width, h: sc.height },
    };
  };

  if (state.viewMode === 'focus' && state.screenBundle) {
    const sc = state.screenMap.get(state.screenBundle.screenId) || {
      id: state.screenBundle.screenId,
      name: state.screenBundle.name,
      width: state.screenBundle.width,
      height: state.screenBundle.height,
    };
    return pickInScreen(sc, state.screenBundle, 0, 0);
  }

  const visibleScreens = [...state.screenTiles.values()].map((t) => t.screen);
  for (let i = visibleScreens.length - 1; i >= 0; i -= 1) {
    const sc = visibleScreens[i];
    if (wx >= sc.x && wx <= sc.x + sc.width && wy >= sc.y && wy <= sc.y + sc.height) {
      return pickInScreen(sc, getCachedBundle(sc.id), sc.x, sc.y);
    }
  }
  return null;
}

async function applyLiveDocumentMutation(res, { focusNodeIds = null } = {}) {
  if (!res) return;
  if (typeof res.canUndo === 'boolean') state.canUndo = res.canUndo;
  if (typeof res.canRedo === 'boolean') state.canRedo = res.canRedo;
  updateUndoRedoButtons();

  if (res.pageCanvas) {
    state.pageCanvas = res.pageCanvas;
    state.screenMap.clear();
    for (const s of res.pageCanvas.screens || []) {
      state.screenMap.set(s.id, s);
    }
    rebuildScreenSpatialIndex(res.pageCanvas.screens || []);
  }

  await loadScreensForPage(state.activePageId);

  const affected = new Set(res.affectedScreenIds || []);
  if (res.screen?.id) affected.add(res.screen.id);
  if (res.targetScreenId) affected.add(res.targetScreenId);
  if (res.fromScreenId) affected.add(res.fromScreenId);

  for (const sid of affected) {
    state.screenBundles.delete(sid);
    glSurface.invalidateScreen(sid);
    clearHdRegionOverlays(sid);
    const tileRec = state.screenTiles.get(sid);
    if (tileRec && !state.screenMap.has(sid)) {
      tileRec.el.remove();
      state.screenTiles.delete(sid);
    }
  }

  if (state.viewMode === 'canvas') {
    syncVisibleCanvasTiles();
    for (const sid of affected) {
      if (state.screenMap.has(sid)) {
        const sc = state.screenMap.get(sid);
        if (glSurface.isActive()) {
          glSurface.enqueueScreen(sid, sc.editVersion || 0, true);
        }
        const targetScale = computeDesiredTileScale(sc, { minScale: sid === state.activeScreenId ? 1 : 0.25 });
        await ensureScreenBundle(sid, { priority: true, force: true, scale: targetScale });
      }
    }
  } else if (state.activeScreenId && affected.has(state.activeScreenId)) {
    const targetSid = res.targetScreenId || state.activeScreenId;
    await loadFocusScreen(targetSid, { selectNodeIds: focusNodeIds || state.selectedNodeIds, force: true });
    return;
  }

  const nextActiveScreen = res.targetScreenId || res.screen?.id || state.activeScreenId;
  if (nextActiveScreen && state.screenMap.has(nextActiveScreen)) {
    state.activeScreenId = nextActiveScreen;
    const activeBundle = getCachedBundle(nextActiveScreen);
    if (activeBundle) {
      state.screenBundle = activeBundle;
      renderLayersPanel(activeBundle);
    }
    renderScreensList();
  }

  if (focusNodeIds?.length) {
    await selectElements(focusNodeIds, { pushToWorker: false });
  } else if (res.selection?.selectedNodeIds?.length) {
    await selectElements(res.selection.selectedNodeIds, { pushToWorker: false });
  }
  renderWorldOverlay();
}

function setupViewportInteractions() {
  let panning = false;
  let marqueeDragging = false;
  let screenDrawing = false;
  let componentDragging = null;
  let suppressNextClick = false;
  let dragStartClientX = 0;
  let dragStartClientY = 0;
  let origPanX = 0;
  let origPanY = 0;

  for (const btn of el.cursorDock.querySelectorAll('.cursor-btn')) {
    btn.addEventListener('click', () => setCursorTool(btn.dataset.tool));
  }

  window.addEventListener('keydown', async (e) => {
    const inInput = document.activeElement?.tagName === 'INPUT' || document.activeElement?.tagName === 'TEXTAREA';
    if (inInput) return;

    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      if (e.shiftKey) {
        const res = await figLens.redoEdit();
        if (res?.changed) {
          await applyLiveDocumentMutation(res);
          showToast(`Redo: ${res.label}`);
        }
      } else {
        const res = await figLens.undoEdit();
        if (res?.changed) {
          await applyLiveDocumentMutation(res);
          showToast(`Undo: ${res.label}`);
        }
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
      e.preventDefault();
      const res = await figLens.redoEdit();
      if (res?.changed) {
        await applyLiveDocumentMutation(res);
        showToast(`Redo: ${res.label}`);
      }
      return;
    }

    if (e.code === 'Space') {
      state.spaceDown = true;
      updateCursorVisuals();
    } else if (e.key === 'Alt') {
      state.altDown = true;
      updateCursorVisuals();
    } else if (e.key === 'v' || e.key === 'V') {
      setCursorTool('select');
    } else if (e.key === 's' || e.key === 'S') {
      setCursorTool('screen');
    } else if (e.key === 'h' || e.key === 'H') {
      setCursorTool('hand');
    } else if (e.key === 'i' || e.key === 'I') {
      setCursorTool('measure');
    } else if (e.key === 'm' || e.key === 'M') {
      setCursorTool('marquee');
    } else if (e.key === '!') {
      fitPageToViewport();
    } else if (e.key === 'f' || e.key === 'F') {
      fitScreenToViewport();
    } else if (e.key === '1' && !e.shiftKey) {
      state.userMovedCanvas = true;
      state.zoom = 1;
      applyCanvasTransform();
    } else if (e.key === 'Escape') {
      el.mcpModal.classList.add('hidden');
      state.dragPreview = null;
      componentDragging = null;
      screenDrawing = false;
      el.drawScreenBox.classList.add('hidden');
      setCursorTool('select');
      glSurface.clearDragPreview();
      syncGlViewportRender();
      renderWorldOverlay();
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') {
      state.spaceDown = false;
      updateCursorVisuals();
    } else if (e.key === 'Alt') {
      state.altDown = false;
      updateCursorVisuals();
    }
  });

  el.canvasStage.addEventListener('mousedown', (e) => {
    if (e.target.closest('.cursor-dock')) return;
    if (!state.docStatus?.loaded) return;

    const tool = getEffectiveCursorTool();
    if (e.button === 1 || e.button === 2 || (e.button === 0 && tool === 'hand')) {
      e.preventDefault();
      state.userMovedCanvas = true;
      panning = true;
      dragStartClientX = e.clientX;
      dragStartClientY = e.clientY;
      origPanX = state.panX;
      origPanY = state.panY;
      el.canvasStage.classList.add('panning');
      return;
    }

    if (e.button === 0 && tool === 'marquee') {
      e.preventDefault();
      marqueeDragging = true;
      dragStartClientX = e.clientX;
      dragStartClientY = e.clientY;
      const stageRect = el.canvasStage.getBoundingClientRect();
      el.marqueeBox.style.left = `${e.clientX - stageRect.left}px`;
      el.marqueeBox.style.top = `${e.clientY - stageRect.top}px`;
      el.marqueeBox.style.width = '0px';
      el.marqueeBox.style.height = '0px';
      el.marqueeBox.classList.remove('hidden');
      return;
    }

    if (e.button === 0 && tool === 'screen') {
      e.preventDefault();
      screenDrawing = true;
      dragStartClientX = e.clientX;
      dragStartClientY = e.clientY;
      const stageRect = el.canvasStage.getBoundingClientRect();
      el.drawScreenBox.style.left = `${e.clientX - stageRect.left}px`;
      el.drawScreenBox.style.top = `${e.clientY - stageRect.top}px`;
      el.drawScreenBox.style.width = '0px';
      el.drawScreenBox.style.height = '0px';
      el.drawScreenDims.textContent = 'Drag to size screen';
      el.drawScreenBox.classList.remove('hidden');
      return;
    }

    if (e.button === 0 && tool === 'select') {
      const { wx, wy } = clientToWorld(e.clientX, e.clientY);
      const hitRes = findHitsAtWorldPoint(wx, wy);
      if (hitRes.hits.length > 0 && !hitRes.unmaterialized) {
        const chosen = hitRes.hits.find((h) => state.selectedNodeIds.includes(h.id)) || hitRes.hits[0];
        if (chosen && !state.screenMap.has(chosen.id) && chosen.depth > 0) {
          const bundle = state.viewMode === 'focus' ? state.screenBundle : getCachedBundle(hitRes.screenId);
          componentDragging = {
            active: false,
            nodeId: chosen.id,
            name: chosen.name,
            screenId: hitRes.screenId,
            startClientX: e.clientX,
            startClientY: e.clientY,
            startWx: wx,
            startWy: wy,
            origWorldRect: toWorldRect(chosen, hitRes.screenId),
            excludeSet: collectSubtreeIdsFromBundle(bundle, chosen.id),
          };
        }
      }
    }
  });

  el.canvasStage.addEventListener('contextmenu', (e) => e.preventDefault());

  window.addEventListener('mousemove', (e) => {
    if (panning) {
      markCanvasInteracting(120);
      state.panX = origPanX + (e.clientX - dragStartClientX);
      state.panY = origPanY + (e.clientY - dragStartClientY);
      applyCanvasTransform();
      return;
    }

    if (marqueeDragging) {
      const stageRect = el.canvasStage.getBoundingClientRect();
      const x0 = Math.min(dragStartClientX, e.clientX) - stageRect.left;
      const y0 = Math.min(dragStartClientY, e.clientY) - stageRect.top;
      const w = Math.abs(e.clientX - dragStartClientX);
      const h = Math.abs(e.clientY - dragStartClientY);
      el.marqueeBox.style.left = `${x0}px`;
      el.marqueeBox.style.top = `${y0}px`;
      el.marqueeBox.style.width = `${w}px`;
      el.marqueeBox.style.height = `${h}px`;
      return;
    }

    if (screenDrawing) {
      const stageRect = el.canvasStage.getBoundingClientRect();
      const x0 = Math.min(dragStartClientX, e.clientX) - stageRect.left;
      const y0 = Math.min(dragStartClientY, e.clientY) - stageRect.top;
      const w = Math.abs(e.clientX - dragStartClientX);
      const h = Math.abs(e.clientY - dragStartClientY);
      const p0 = clientToWorld(dragStartClientX, dragStartClientY);
      const p1 = clientToWorld(e.clientX, e.clientY);
      const ww = Math.max(1, Math.round(Math.abs(p1.wx - p0.wx)));
      const wh = Math.max(1, Math.round(Math.abs(p1.wy - p0.wy)));
      el.drawScreenBox.style.left = `${x0}px`;
      el.drawScreenBox.style.top = `${y0}px`;
      el.drawScreenBox.style.width = `${w}px`;
      el.drawScreenBox.style.height = `${h}px`;
      el.drawScreenDims.textContent = `${ww} × ${wh}`;
      return;
    }

    if (componentDragging) {
      const dist = Math.hypot(e.clientX - componentDragging.startClientX, e.clientY - componentDragging.startClientY);
      if (dist >= 5) {
        componentDragging.active = true;
      }
      if (componentDragging.active) {
        const { wx, wy } = clientToWorld(e.clientX, e.clientY);
        const dx = wx - componentDragging.startWx;
        const dy = wy - componentDragging.startWy;
        const ghostWorldRect = {
          x: componentDragging.origWorldRect.x + dx,
          y: componentDragging.origWorldRect.y + dy,
          w: componentDragging.origWorldRect.w,
          h: componentDragging.origWorldRect.h,
        };
        const dropTarget = findDropTargetAtWorldPoint(wx, wy, componentDragging.nodeId, componentDragging.excludeSet);
        state.dragPreview = {
          nodeId: componentDragging.nodeId,
          sourceScreenId: componentDragging.screenId,
          name: componentDragging.name,
          ghostWorldRect,
          dropTarget,
        };
        el.hoverTooltip.classList.add('hidden');
        syncGlViewportRender();
        renderWorldOverlay();
        return;
      }
    }

    if (!state.docStatus?.loaded) return;
    if (e.target.closest('.cursor-dock')) {
      el.hoverTooltip.classList.add('hidden');
      return;
    }

    const { wx, wy, sx, sy } = clientToWorld(e.clientX, e.clientY);
    const { hits, screenId } = findHitsAtWorldPoint(wx, wy);
    if (!hits.length) {
      state.hoverBox = null;
      el.hoverTooltip.classList.add('hidden');
      renderWorldOverlay();
      return;
    }

    const top = hits[0];
    state.hoverBox = {
      box: top,
      screenId,
      worldRect: toWorldRect(top, screenId),
    };

    const stageRect = el.canvasStage.getBoundingClientRect();
    el.hoverTooltip.textContent = `${top.name} • ${Math.round(top.w)}×${Math.round(top.h)}`;
    el.hoverTooltip.style.left = `${Math.min(stageRect.width - 190, Math.max(8, sx + 14))}px`;
    el.hoverTooltip.style.top = `${Math.max(8, sy - 28)}px`;
    el.hoverTooltip.classList.remove('hidden');

    renderWorldOverlay();
  });

  window.addEventListener('mouseup', async (e) => {
    if (panning) {
      panning = false;
      el.canvasStage.classList.remove('panning');
      if (Math.hypot(e.clientX - dragStartClientX, e.clientY - dragStartClientY) >= 5) {
        suppressNextClick = true;
        setTimeout(() => {
          suppressNextClick = false;
        }, 60);
      }
      return;
    }

    if (marqueeDragging) {
      marqueeDragging = false;
      el.marqueeBox.classList.add('hidden');
      const moved = Math.hypot(e.clientX - dragStartClientX, e.clientY - dragStartClientY);
      if (moved >= 6) {
        suppressNextClick = true;
        setTimeout(() => {
          suppressNextClick = false;
        }, 60);
        const p0 = clientToWorld(dragStartClientX, dragStartClientY);
        const p1 = clientToWorld(e.clientX, e.clientY);
        const pick = collectMarqueeSelection(p0.wx, p0.wy, p1.wx, p1.wy);
        if (pick && pick.nodeIds.length > 0) {
          state.activeScreenId = pick.screenId;
          const b = getCachedBundle(pick.screenId);
          if (b) {
            state.screenBundle = b;
            renderLayersPanel(b);
          }
          renderScreensList();
          await selectElements(pick.nodeIds);
          showToast(`Box selected ${pick.nodeIds.length} element${pick.nodeIds.length > 1 ? 's' : ''}`);
        }
        return;
      }
      // Fall through as normal click if user didn't drag
    }

    if (screenDrawing) {
      screenDrawing = false;
      el.drawScreenBox.classList.add('hidden');
      suppressNextClick = true;
      setTimeout(() => {
        suppressNextClick = false;
      }, 60);
      const p0 = clientToWorld(dragStartClientX, dragStartClientY);
      const p1 = clientToWorld(e.clientX, e.clientY);
      const draggedPx = Math.hypot(e.clientX - dragStartClientX, e.clientY - dragStartClientY);
      const x = draggedPx >= 12 ? Math.round(Math.min(p0.wx, p1.wx)) : Math.round(p1.wx - 195);
      const y = draggedPx >= 12 ? Math.round(Math.min(p0.wy, p1.wy)) : Math.round(p1.wy - 422);
      const width = draggedPx >= 12 ? Math.max(40, Math.round(Math.abs(p1.wx - p0.wx))) : 390;
      const height = draggedPx >= 12 ? Math.max(40, Math.round(Math.abs(p1.wy - p0.wy))) : 844;

      try {
        const res = await figLens.createScreen({ pageId: state.activePageId, x, y, width, height });
        setCursorTool('select');
        await applyLiveDocumentMutation(res, { focusNodeIds: [res.screen.id] });
        showToast(`Created ${res.screen.name} (${width}×${height})`);
      } catch (err) {
        showToast(`Create screen failed: ${err.message}`);
      }
      return;
    }

    if (componentDragging) {
      const drag = componentDragging;
      const preview = state.dragPreview;
      componentDragging = null;
      state.dragPreview = null;
      glSurface.clearDragPreview();
      syncGlViewportRender();
      renderWorldOverlay();

      if (drag.active && preview?.dropTarget) {
        suppressNextClick = true;
        setTimeout(() => {
          suppressNextClick = false;
        }, 60);
        const dt = preview.dropTarget;
        const gr = preview.ghostWorldRect;
        const localX = Math.round(gr.x - dt.worldRect.x);
        const localY = Math.round(gr.y - dt.worldRect.y);
        try {
          const res = await figLens.moveNode({
            nodeId: drag.nodeId,
            targetParentId: dt.parentId,
            targetScreenId: dt.screenId,
            x: localX,
            y: localY,
          });
          await applyLiveDocumentMutation(res, { focusNodeIds: [drag.nodeId] });
          showToast(`Moved "${drag.name}" → ${dt.label}`);
        } catch (err) {
          showToast(`Move failed: ${err.message}`);
        }
        return;
      }
    }
  });

  el.canvasStage.addEventListener('click', async (e) => {
    if (suppressNextClick) {
      suppressNextClick = false;
      return;
    }
    if (!state.docStatus?.loaded) return;
    if (e.target.closest('.cursor-dock')) return;
    const tool = getEffectiveCursorTool();
    if (e.button !== 0 || tool === 'hand' || tool === 'screen') return;

    const { wx, wy } = clientToWorld(e.clientX, e.clientY);
    let hitRes = findHitsAtWorldPoint(wx, wy);

    // Clicking an unrendered/unmaterialized tile on the full canvas materializes & selects right where clicked!
    if (hitRes.unmaterialized && hitRes.screenId) {
      state.activeScreenId = hitRes.screenId;
      renderScreensList();
      const bundle = await ensureScreenBundle(hitRes.screenId, { priority: true });
      if (bundle) {
        state.screenBundle = bundle;
        renderLayersPanel(bundle);
      }
      hitRes = findHitsAtWorldPoint(wx, wy);
    }

    if (!hitRes.hits.length) return;
    if (hitRes.screenId && hitRes.screenId !== state.activeScreenId) {
      state.activeScreenId = hitRes.screenId;
      const b = getCachedBundle(hitRes.screenId);
      if (b) {
        state.screenBundle = b;
        renderLayersPanel(b);
      }
      renderScreensList();
    }

    const sameSpot =
      state.lastClickPoint &&
      Math.hypot(e.clientX - state.lastClickPoint.x, e.clientY - state.lastClickPoint.y) < 5;

    if (sameSpot && hitRes.hits.length > 1) {
      state.lastClickCycleIdx = (state.lastClickCycleIdx + 1) % hitRes.hits.length;
    } else {
      state.lastClickCycleIdx = 0;
      state.lastClickPoint = { x: e.clientX, y: e.clientY };
    }
    const chosen = hitRes.hits[state.lastClickCycleIdx];
    if (e.shiftKey) {
      toggleMultiSelectId(chosen.id);
    } else {
      selectElements([chosen.id]);
    }
  });

  el.canvasStage.addEventListener('mouseleave', () => {
    state.hoverBox = null;
    el.hoverTooltip.classList.add('hidden');
    renderWorldOverlay();
  });

  el.canvasStage.addEventListener(
    'wheel',
    (e) => {
      if (!state.docStatus?.loaded) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.14 : 0.87;
      zoomAt(factor, e.clientX, e.clientY);
    },
    { passive: false }
  );
}

function wireEvents() {
  const openTrigger = async () => {
    try {
      const res = await figLens.openDialog();
      if (res) await applyDocumentStatus(res);
    } catch (err) {
      setLoading(false);
      showToast(`Open error: ${err.message}`);
    }
  };

  el.btnOpen.addEventListener('click', openTrigger);
  el.btnOpenHero.addEventListener('click', openTrigger);

  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    const filePath = figLens.getFilePathForDrop(file);
    if (filePath) handleOpenFile(filePath);
  });

  el.chkInternalPages.addEventListener('change', () => renderPagesSidebar());

  el.searchInput.addEventListener('input', () => {
    state.searchQuery = el.searchInput.value;
    if (state.sidebarTab === 'screens') {
      loadScreensForPage(state.activePageId);
    }
  });
  el.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && el.searchInput.value.trim()) {
      state.sidebarTab = 'search';
      switchTab(el.sidebarTabs, 'search', {
        screens: el.panelScreens,
        layers: el.panelLayers,
        search: el.panelSearch,
      });
      runGlobalSearch(el.searchInput.value);
    }
  });

  el.sidebarTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-tab');
    if (!btn) return;
    state.sidebarTab = btn.dataset.tab;
    switchTab(el.sidebarTabs, state.sidebarTab, {
      screens: el.panelScreens,
      layers: el.panelLayers,
      search: el.panelSearch,
    });
    if (state.sidebarTab === 'search' && el.searchInput.value.trim()) {
      runGlobalSearch(el.searchInput.value);
    }
  });

  el.inspectorTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-tab');
    if (!btn) return;
    state.inspectorTab = btn.dataset.tab;
    switchTab(el.inspectorTabs, state.inspectorTab, {
      props: el.panelProps,
      jsx: el.panelJsx,
      css: el.panelCss,
      tokens: el.panelTokens,
    });
  });

  el.viewModePills.addEventListener('click', (e) => {
    const btn = e.target.closest('.mode-pill');
    if (btn) setViewMode(btn.dataset.mode);
  });

  el.btnZoomIn.addEventListener('click', () => zoomAt(1.22));
  el.btnZoomOut.addEventListener('click', () => zoomAt(0.82));
  el.btnZoomFitPage.addEventListener('click', () => fitPageToViewport());
  el.btnZoomFit.addEventListener('click', () => fitScreenToViewport());
  el.btnZoom100.addEventListener('click', () => {
    state.userMovedCanvas = true;
    const sc = state.viewMode === 'canvas' ? state.screenMap.get(state.activeScreenId) : null;
    state.zoom = 1;
    if (sc) {
      const stageW = el.canvasStage.clientWidth || 800;
      const stageH = el.canvasStage.clientHeight || 600;
      state.panX = stageW / 2 - (sc.x + sc.width / 2);
      state.panY = Math.max(24, stageH / 2 - (sc.y + sc.height / 2));
    } else {
      state.panX = 24;
      state.panY = 24;
    }
    applyCanvasTransform();
  });

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (state.docStatus?.loaded && !state.userMovedCanvas) {
        if (state.viewMode === 'focus') fitScreenToViewport();
        else smartInitialCameraForPage(state.activeScreenId);
      } else {
        syncGlViewportRender();
        scheduleCanvasSync();
      }
    });
    ro.observe(el.canvasStage);
  }

  el.chkShowBoxes.addEventListener('change', () => {
    state.showBoxes = el.chkShowBoxes.checked;
    renderWorldOverlay();
  });

  el.gpuModePill?.addEventListener('click', () => {
    if (!glSurface.probe?.ok) {
      showToast(glSurface.probe?.reason || 'Hardware WebGL2 unavailable — using CPU PNG fallback');
      return;
    }
    const nextDisabled = glSurface.isActive();
    glSurface.setManualCpuMode(nextDisabled);
    showToast(nextDisabled ? 'Switched to Worker CPU PNG pipeline' : 'Enabled Hybrid WebGL2 CanvasKit rendering');
    if (!nextDisabled && state.docStatus?.loaded) {
      if (state.viewMode === 'focus') {
        loadFocusScreen(state.activeScreenId, { selectNodeIds: state.selectedNodeIds });
      } else {
        syncVisibleCanvasTiles();
      }
    }
  });

  el.btnRerender.addEventListener('click', async () => {
    if (!state.activeScreenId) return;
    glSurface.invalidateScreen(state.activeScreenId);
    if (state.viewMode === 'focus') {
      await loadFocusScreen(state.activeScreenId, { selectNodeIds: state.selectedNodeIds, force: true });
    } else {
      await jumpToScreen(state.activeScreenId, { selectNodeIds: state.selectedNodeIds, force: true });
    }
  });

  el.btnUndo.addEventListener('click', async () => {
    const res = await figLens.undoEdit();
    if (res?.changed) {
      await applyLiveDocumentMutation(res);
      showToast(`Undo: ${res.label}`);
    }
  });

  el.btnRedo.addEventListener('click', async () => {
    const res = await figLens.redoEdit();
    if (res?.changed) {
      await applyLiveDocumentMutation(res);
      showToast(`Redo: ${res.label}`);
    }
  });

  el.btnSelectParent.addEventListener('click', () => {
    const pid = el.btnSelectParent.dataset.parentId;
    if (pid) selectElements([pid]);
  });

  el.btnCopyPrompt.addEventListener('click', async () => {
    if (!state.nodeContext) return;
    const c = state.nodeContext;
    const headerLines = c.multiSelect
      ? [
          `Figma Multi-Selection from FigLens (${c.fileName || 'document'}) — ${c.count} items`,
          `- Node IDs: ${(state.selectedNodeIds || []).join(', ')}`,
          `- Combined Bounds: ${c.node.bounds.width}×${c.node.bounds.height}px`,
        ]
      : [
          `Figma Element Selection from FigLens (${c.fileName || 'document'})`,
          `- Node: ${c.node.name} (${c.node.type}, ID: "${c.node.id}")`,
          `- Screen: "${c.screenId}" | Bounds: ${c.node.bounds.width}×${c.node.bounds.height}px`,
          `- Breadcrumb: ${(c.breadcrumbs || []).map((b) => b.name).join(' > ')}`,
        ];
    const summary = [
      ...headerLines,
      '',
      'To fetch fresh screenshot or tokens via MCP, call `get_design_context`:',
      c.multiSelect ? '`{}` (reads all currently selected elements)' : `\`{ "nodeId": "${c.node.id}" }\``,
      '',
      '### JSX',
      '```tsx',
      c.jsx || '',
      '```',
      '',
      '### CSS',
      '```css',
      c.node.css || '',
      '```',
    ].join('\n');
    await figLens.copyText(summary);
    showToast(`Copied agent prompt for "${c.node.name}"`);
  });

  el.btnCopySvg?.addEventListener('click', async () => {
    const targetId = state.selectedNodeId || state.activeScreenId;
    if (!targetId) return;
    try {
      const res = await figLens.getNodeSvg({ nodeId: targetId, layerIds: true, xmlDeclaration: false });
      await figLens.copyText(res.svg);
      showToast(`Copied SVG (${res.width}×${res.height})`);
    } catch (err) {
      showToast(`SVG export failed: ${err.message}`);
    }
  });

  el.btnCopyTokensCss?.addEventListener('click', async () => {
    const targetId = state.selectedNodeId || state.activeScreenId;
    if (!targetId) return;
    try {
      const res = await figLens.exportTokens({ nodeId: targetId, format: 'css' });
      await figLens.copyText(res.css);
      showToast(`Copied CSS tokens (${res.counts?.colors || 0} colors, ${res.counts?.variables || 0} vars)`);
    } catch (err) {
      showToast(`Token export failed: ${err.message}`);
    }
  });

  el.btnMcpStatus.addEventListener('click', async () => {
    await refreshMcpInfo();
    el.mcpModal.classList.remove('hidden');
  });
  el.btnCloseMcp.addEventListener('click', () => el.mcpModal.classList.add('hidden'));
  el.mcpModal.addEventListener('click', (e) => {
    if (e.target === el.mcpModal) el.mcpModal.classList.add('hidden');
  });
  for (const btn of document.querySelectorAll('.copy-trigger')) {
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.dataset.copyTarget);
      if (target) {
        await figLens.copyText(target.textContent);
        showToast('Copied MCP configuration');
      }
    });
  }

  figLens.onProgress((p) => {
    setLoading(true, 'Processing .fig file...', p.message || p.stage, p.percent || 20);
  });

  figLens.onDocumentOpened((status) => {
    applyDocumentStatus(status);
  });

  figLens.onDocumentEdited((res) => {
    applyLiveDocumentMutation(res);
  });

  figLens.onSelectionChanged(async (sel) => {
    const screenId = sel?.screen?.id;
    const nodeIds = sel?.selectedNodeIds?.length ? sel.selectedNodeIds : screenId ? [screenId] : [];
    const pageId = sel?.page?.id;
    if (!nodeIds.length) return;

    if (pageId && pageId !== state.activePageId) {
      state.activePageId = pageId;
      await renderPagesSidebar();
      await activatePage(pageId, { focusScreenId: screenId, selectNodeIds: nodeIds });
      return;
    }

    if (screenId && screenId !== state.activeScreenId) {
      await jumpToScreen(screenId, { selectNodeIds: nodeIds });
    } else if (JSON.stringify(state.selectedNodeIds) !== JSON.stringify(nodeIds)) {
      await selectElements(nodeIds, { pushToWorker: false });
    }
  });

  figLens.onWorkerError((err) => {
    setLoading(false);
    showToast(`Worker error: ${err?.message || 'Unknown error'}`);
  });
}

async function init() {
  wireEvents();
  setupViewportInteractions();
  updateCursorVisuals();
  await refreshMcpInfo();
  const mcpOrigin = state.mcpInfo?.mcpUrl ? new URL(state.mcpInfo.mcpUrl).origin : '';
  await glSurface.init(mcpOrigin).catch(() => false);
  await refreshRecentList();
  const status = await figLens.getStatus();
  if (status?.loaded) {
    await applyDocumentStatus(status);
  }
  setInterval(refreshMemoryBadge, 6000);
}

init();
