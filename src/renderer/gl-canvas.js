/**
 * Hybrid Hardware WebGL2 CanvasKit Surface controller for FigLens.
 *
 * Uses SkiaRenderer backed by WebGL2 (supporting discrete GPUs as well as integrated
 * Intel/AMD iGPUs via Mesa with bounded GPU cache budgets), while automatically
 * falling back to the Worker CPU PNG + HD region crop pipeline whenever WebGL2 is
 * unsupported, resolved to a software rasterizer (SwiftShader/llvmpipe), or loses context.
 */

const MAX_GL_SCREEN_SCENES = 20;
const MAX_GL_IN_FLIGHT = 2;
const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render/i;
const INTEGRATED_GPU_RE = /intel|uhd|iris|hd graphics|vega|radeon.*graphics|amdgpu|mesa|apple/i;

function base64ToUint8Array(b64) {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function decodeBinaryValue(val) {
  if (!val || typeof val !== 'object') return val;
  if (val.__figBin === 'u8') {
    return base64ToUint8Array(val.b64);
  }
  if (val.__figBin === 'f32') {
    const u8 = base64ToUint8Array(val.b64);
    return new Float32Array(u8.buffer, u8.byteOffset, Math.floor(u8.byteLength / 4));
  }
  if (Array.isArray(val)) {
    let changed = false;
    const mapped = val.map((item) => {
      const next = decodeBinaryValue(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : val;
  }
  let out = null;
  for (const k of Object.keys(val)) {
    const orig = val[k];
    const next = decodeBinaryValue(orig);
    if (next !== orig) {
      if (!out) out = { ...val };
      out[k] = next;
    }
  }
  return out || val;
}

export function probeHardwareWebGL2() {
  const testCanvas = document.createElement('canvas');
  testCanvas.width = 8;
  testCanvas.height = 8;

  let gl = null;
  try {
    gl = testCanvas.getContext('webgl2', {
      alpha: true,
      antialias: true,
      stencil: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
    });
  } catch {
    gl = null;
  }

  if (!gl) {
    return {
      ok: false,
      isSoftware: true,
      isIntegrated: false,
      renderer: 'none',
      vendor: 'none',
      maxTextureSize: 0,
      reason: 'WebGL2 context unavailable',
    };
  }

  let renderer = String(gl.getParameter(gl.RENDERER) || '');
  let vendor = String(gl.getParameter(gl.VENDOR) || '');
  const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
  if (debugInfo) {
    const unmaskedRenderer = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL);
    const unmaskedVendor = gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL);
    if (unmaskedRenderer) renderer = String(unmaskedRenderer);
    if (unmaskedVendor) vendor = String(unmaskedVendor);
  }
  const maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE) || 0);

  try {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    // Ignore cleanup errors
  }

  const isSoftware = SOFTWARE_RENDERER_RE.test(renderer);
  const isIntegrated = !isSoftware && INTEGRATED_GPU_RE.test(renderer);

  if (isSoftware) {
    return {
      ok: false,
      isSoftware: true,
      isIntegrated: false,
      renderer,
      vendor,
      maxTextureSize,
      reason: `Software WebGL (${renderer}) — using Worker CPU PNG pipeline`,
    };
  }

  if (maxTextureSize < 2048) {
    return {
      ok: false,
      isSoftware: false,
      isIntegrated,
      renderer,
      vendor,
      maxTextureSize,
      reason: `GPU maxTextureSize (${maxTextureSize}) too small`,
    };
  }

  return {
    ok: true,
    isSoftware: false,
    isIntegrated,
    renderer,
    vendor,
    maxTextureSize,
    reason: isIntegrated ? `Integrated GPU (${renderer})` : `Hardware GPU (${renderer})`,
  };
}

export class FigLensGLSurface {
  constructor({ canvas, stage, figLens, onStatusChange, onFallback, onSceneReady }) {
    this.canvas = canvas;
    this.stage = stage;
    this.figLens = figLens;
    this.onStatusChange = onStatusChange;
    this.onFallback = onFallback;
    this.onSceneReady = onSceneReady;

    this.probe = null;
    this.enabled = false;
    this.initializing = false;
    this.ready = false;
    this.userDisabled = false;
    this.docKey = null;

    this.mod = null;
    this.ck = null;
    this.glHandle = 0;
    this.grContext = null;
    this.surface = null;
    this.renderer = null;
    this.pxWidth = 0;
    this.pxHeight = 0;
    this.dpr = 1;
    this.lastSurfaceCreateError = null;

    this.sceneCache = new Map(); // screenId -> { editVersion, width, height, originX, originY, pageId, rootGraphId, graph, sources, picture }
    this.sceneInFlight = new Map(); // screenId -> Promise
    this.screenEpochs = new Map(); // screenId -> monotonic invalidation epoch
    this.pendingQueue = [];
    this.pumpScheduled = false;

    this.dragPic = null;
    this.dragPicKey = null;
    this.dragAlphaPaint = null;

    this.frameRaf = 0;
    this.lastFrameArgs = null;

    this._onContextLost = (e) => {
      e.preventDefault();
      this.handleFatalError('WebGL2 context lost — switched to CPU fallback');
    };
    this.canvas.addEventListener('webglcontextlost', this._onContextLost);
  }

  reportStatus(mode, label, title) {
    this.onStatusChange?.({
      mode,
      label,
      title,
      probe: this.probe,
      cachedScenes: this.sceneCache.size,
    });
  }

  async init(mcpBaseUrl) {
    if (this.ready) return true;
    if (this.initializing) return false;
    if (this.userDisabled) {
      this.reportStatus('cpu-manual', 'CPU Mode', 'Switched to Worker CPU PNG pipeline manually');
      return false;
    }

    this.probe = probeHardwareWebGL2();
    if (!this.probe.ok) {
      this.enabled = false;
      this.reportStatus('cpu-fallback', 'CPU Fallback', this.probe.reason);
      return false;
    }

    if (!mcpBaseUrl) {
      this.reportStatus('cpu-fallback', 'CPU Fallback', 'Local asset bridge unavailable');
      return false;
    }

    this.initializing = true;
    this.reportStatus('probing', 'GPU: Init...', `Initializing WebGL2 CanvasKit on ${this.probe.renderer}`);

    try {
      const entryUrl = `${mcpBaseUrl}/renderer-esm/entry.js`;
      this.mod = await import(entryUrl);
      const { getCanvasKit, setCanvasKitLocator, SkiaRenderer, fontManager } = this.mod;

      setCanvasKitLocator((file) => `${mcpBaseUrl}/renderer-esm/${file}`);
      this.ck = await getCanvasKit();

      // Wire Renderer FontManager to Worker Linux fontconfig + org fonts + cached web fonts
      if (!fontManager._figLensRendererWired) {
        fontManager._figLensRendererWired = true;
        const catalog = await this.figLens.getFontCatalog().catch(() => []);
        if (Array.isArray(catalog) && catalog.length > 0) {
          fontManager.setHostFontCatalog(catalog);
        }
        fontManager.setHostFontLoader(async (family, style = 'Regular') => {
          const bytes = await this.figLens.loadFontBytes({ family, style }).catch(() => null);
          if (!bytes) return null;
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        });
      }

      if (!this.recreateSurface()) {
        throw new Error(this.lastSurfaceCreateError || 'Failed to allocate hardware WebGL2 SkSurface');
      }

      this.renderer = new SkiaRenderer(this.ck, this.surface);
      await this.renderer.loadFonts().catch(() => {});

      this.dragAlphaPaint = new this.ck.Paint();
      this.dragAlphaPaint.setAlphaf(0.84);

      this.ready = true;
      this.enabled = true;
      this.canvas.classList.remove('hidden');

      const shortGpu = this.probe.isIntegrated ? 'WebGL2 iGPU' : 'WebGL2 GPU';
      this.reportStatus(
        'webgl2',
        `GPU: ${shortGpu}`,
        `${this.probe.reason} • Max Texture: ${this.probe.maxTextureSize}px`
      );
      return true;
    } catch (err) {
      this.handleFatalError(err?.message || String(err));
      return false;
    } finally {
      this.initializing = false;
    }
  }

  recreateSurface() {
    if (!this.ck || !this.canvas || !this.stage) return false;
    const cssW = Math.max(1, this.stage.clientWidth || 800);
    const cssH = Math.max(1, this.stage.clientHeight || 600);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pxW = Math.max(1, Math.round(cssW * dpr));
    const pxH = Math.max(1, Math.round(cssH * dpr));

    if (this.surface && this.pxWidth === pxW && this.pxHeight === pxH && this.dpr === dpr) {
      return true;
    }

    this.dpr = dpr;
    this.pxWidth = pxW;
    this.pxHeight = pxH;
    this.canvas.width = pxW;
    this.canvas.height = pxH;

    if (!this.grContext) {
      const handle = this.ck.GetWebGLContext(this.canvas, {
        alpha: 1,
        depth: 1,
        stencil: 8,
        antialias: 1,
        premultipliedAlpha: 1,
        preserveDrawingBuffer: 0,
        majorVersion: 2,
      });
      if (!handle || handle <= 0) {
        this.lastSurfaceCreateError = 'CanvasKit GetWebGLContext failed';
        return false;
      }
      const gr = this.ck.MakeWebGLContext(handle);
      if (!gr) {
        this.lastSurfaceCreateError = 'CanvasKit MakeWebGLContext failed';
        return false;
      }
      this.glHandle = handle;
      this.grContext = gr;

      // Keep VRAM/RAM usage safe on integrated Intel/AMD iGPUs sharing system RAM
      const devMemGb = Number(navigator.deviceMemory || 4);
      const cacheLimitBytes = this.probe?.isIntegrated || devMemGb <= 4 ? 64 * 1024 * 1024 : 128 * 1024 * 1024;
      try {
        this.grContext.setResourceCacheLimitBytes?.(cacheLimitBytes);
      } catch {
        // Ignore if unsupported
      }
    }

    const oldSurface = this.surface;
    const newSurface = this.ck.MakeOnScreenGLSurface(this.grContext, pxW, pxH, this.ck.ColorSpace.SRGB);
    if (!newSurface) {
      this.lastSurfaceCreateError = 'CanvasKit MakeOnScreenGLSurface returned null';
      return false;
    }

    this.surface = newSurface;
    if (this.renderer) {
      this.renderer.surface = newSurface;
      this.renderer.viewportWidth = cssW;
      this.renderer.viewportHeight = cssH;
      this.renderer.dpr = dpr;
    }

    if (oldSurface && oldSurface !== newSurface) {
      try {
        oldSurface.dispose();
      } catch {
        // Ignore disposal error
      }
    }
    return true;
  }

  handleFatalError(reason) {
    this.enabled = false;
    this.ready = false;
    this.canvas.classList.add('hidden');
    this.clearAllScenes();
    this.destroySurfaceOnly();
    this.reportStatus('cpu-fallback', 'CPU Fallback', reason);
    this.onFallback?.(reason);
  }

  setManualCpuMode(disabled) {
    this.userDisabled = Boolean(disabled);
    if (this.userDisabled) {
      this.enabled = false;
      this.canvas.classList.add('hidden');
      this.reportStatus('cpu-manual', 'CPU Mode', 'Worker CPU PNG + HD region crops active');
      this.onFallback?.('Manual CPU mode');
    } else if (this.ready && this.surface) {
      this.enabled = true;
      this.canvas.classList.remove('hidden');
      const shortGpu = this.probe?.isIntegrated ? 'WebGL2 iGPU' : 'WebGL2 GPU';
      this.reportStatus('webgl2', `GPU: ${shortGpu}`, this.probe?.reason || 'Hardware WebGL2 active');
      if (this.lastFrameArgs) this.scheduleRender(this.lastFrameArgs);
    }
  }

  isActive() {
    return Boolean(this.enabled && this.ready && this.surface && this.renderer && !this.userDisabled);
  }

  hasScreen(screenId, editVersion = 0) {
    const rec = this.sceneCache.get(screenId);
    return Boolean(rec && rec.editVersion >= (editVersion || 0));
  }

  clearDragPreview() {
    if (this.dragPic) {
      try {
        this.dragPic.delete();
      } catch {
        // Ignore
      }
      this.dragPic = null;
      this.dragPicKey = null;
    }
  }

  invalidateScreen(screenId) {
    if (!screenId) return;
    this.screenEpochs.set(screenId, (this.screenEpochs.get(screenId) || 0) + 1);
    const rec = this.sceneCache.get(screenId);
    if (rec) {
      try {
        rec.picture?.delete();
      } catch {
        // Ignore
      }
      this.sceneCache.delete(screenId);
    }
    if (this.dragPicKey && this.dragPicKey.startsWith(`${screenId}|`)) {
      this.clearDragPreview();
    }
  }

  clearAllScenes() {
    this.clearDragPreview();
    this.pendingQueue.length = 0;
    for (const rec of this.sceneCache.values()) {
      try {
        rec.picture?.delete();
      } catch {
        // Ignore
      }
    }
    this.sceneCache.clear();
    if (this.renderer) {
      try {
        this.renderer.nodePaths?.clear?.();
        this.renderer.invalidateAllPictures?.();
        this.renderer.images?.cache?.clear?.();
      } catch {
        // Ignore
      }
    }
  }

  destroySurfaceOnly() {
    if (this.dragAlphaPaint) {
      try {
        this.dragAlphaPaint.delete();
      } catch {}
      this.dragAlphaPaint = null;
    }
    if (this.renderer) {
      try {
        this.renderer.destroy();
      } catch {}
      this.renderer = null;
    }
    if (this.grContext) {
      try {
        this.grContext.releaseResourcesAndAbandonContext?.();
        this.grContext.delete?.();
      } catch {}
      this.grContext = null;
    }
    this.surface = null;
  }

  setDocumentKey(docKey) {
    if (this.docKey !== docKey) {
      this.docKey = docKey;
      this.clearAllScenes();
    }
  }

  enqueueScreen(screenId, editVersion = 0, priority = false) {
    if (!this.isActive() || !screenId) return;
    if (this.hasScreen(screenId, editVersion)) return;
    if (this.sceneInFlight.has(screenId)) return;

    const existingIdx = this.pendingQueue.findIndex((q) => q.screenId === screenId);
    if (existingIdx !== -1) {
      this.pendingQueue[existingIdx].editVersion = Math.max(this.pendingQueue[existingIdx].editVersion, editVersion || 0);
      if (priority && existingIdx > 0) {
        const [item] = this.pendingQueue.splice(existingIdx, 1);
        this.pendingQueue.unshift(item);
      }
    } else if (priority) {
      this.pendingQueue.unshift({ screenId, editVersion: editVersion || 0 });
    } else {
      this.pendingQueue.push({ screenId, editVersion: editVersion || 0 });
    }

    if (!this.pumpScheduled) {
      this.pumpScheduled = true;
      setTimeout(() => this.pumpSceneQueue(), 0);
    }
  }

  async pumpSceneQueue() {
    this.pumpScheduled = false;
    if (!this.isActive()) return;

    while (this.sceneInFlight.size < MAX_GL_IN_FLIGHT && this.pendingQueue.length > 0) {
      const job = this.pendingQueue.shift();
      if (!job || this.hasScreen(job.screenId, job.editVersion)) continue;
      const p = this.loadAndRecordScreen(job.screenId)
        .catch(() => null)
        .finally(() => {
          this.sceneInFlight.delete(job.screenId);
          if (this.pendingQueue.length > 0 && !this.pumpScheduled) {
            this.pumpScheduled = true;
            setTimeout(() => this.pumpSceneQueue(), 0);
          }
        });
      this.sceneInFlight.set(job.screenId, p);
    }
  }

  async loadAndRecordScreen(screenId) {
    if (!this.isActive()) return null;
    const expectedDocKey = this.docKey;
    const epochAtStart = this.screenEpochs.get(screenId) || 0;
    const payload = await this.figLens.getScreenScene({ screenId, includeHitBoxes: true });
    if (
      !payload ||
      !this.isActive() ||
      this.docKey !== expectedDocKey ||
      (this.screenEpochs.get(screenId) || 0) !== epochAtStart
    ) {
      return null;
    }

    const { SceneGraph } = this.mod;
    const sc = payload.scene;
    const graph = new SceneGraph();
    graph.rootId = sc.rootId;
    graph.nodes = new Map(
      sc.nodes.map(([id, rawNode]) => {
        const node = decodeBinaryValue(rawNode);
        return [
          id,
          {
            ...node,
            guides: Array.isArray(node.guides) ? node.guides : [],
            variableBindingScales: { ...(node.variableBindingScales || {}) },
            variableAssignmentScales: { ...(node.variableAssignmentScales || {}) },
            componentScale: node.componentScale ?? 1,
          },
        ];
      })
    );
    graph.images = new Map(sc.images.map(([hash, b64]) => [hash, base64ToUint8Array(b64)]));
    graph.variables = new Map(sc.variables || []);
    graph.variableCollections = new Map(sc.variableCollections || []);
    graph.instanceIndex = new Map((sc.instanceIndex || []).map(([id, ids]) => [id, new Set(ids)]));
    for (const [id, node] of graph.nodes) {
      if (node.type === 'CONNECTOR') graph.connectorIds.add(id);
    }
    graph.figKiwiVersion = sc.figKiwiVersion;
    graph.figSchemaDeflated = sc.figSchemaDeflated ? base64ToUint8Array(sc.figSchemaDeflated) : null;
    graph.documentColorSpace = sc.documentColorSpace;
    graph.documentKind = sc.documentKind;
    graph.enabledLibraries = sc.enabledLibraries ? new Map(sc.enabledLibraries) : new Map();

    // Clear per-screen node pictures/paths before recording so node IDs never collide across subtrees,
    // while retaining renderer.images cache so shared Figma images stay decoded.
    this.renderer.nodePaths.clear();
    this.renderer.invalidateAllPictures();

    await this.renderer.prepareForExport(graph, payload.pageId, [payload.rootGraphId]);
    if (
      !this.isActive() ||
      this.docKey !== expectedDocKey ||
      (this.screenEpochs.get(screenId) || 0) !== epochAtStart
    ) {
      return null;
    }

    const pad = 64;
    const bounds = this.ck.LTRBRect(
      -pad,
      -pad,
      Math.max(1, payload.width) + pad,
      Math.max(1, payload.height) + pad
    );
    const recorder = new this.ck.PictureRecorder();
    let picture = null;
    try {
      const recCanvas = recorder.beginRecording(bounds);
      recCanvas.translate(-payload.originX, -payload.originY);
      this.renderer.renderSceneToCanvas(recCanvas, graph, payload.pageId);
      picture = recorder.finishRecordingAsPicture();
    } finally {
      recorder.delete();
      // Drop transient per-screen node pictures now that full screen SkPicture is baked
      this.renderer.nodePaths.clear();
      this.renderer.invalidateAllPictures();
    }

    if (!picture) return null;

    // Replace or evict LRU cleanly with explicit WASM .delete()
    const prev = this.sceneCache.get(screenId);
    if (prev) {
      try {
        prev.picture?.delete();
      } catch {}
      this.sceneCache.delete(screenId);
    }

    const sources = new Map(payload.sources || []);
    const record = {
      screenId,
      editVersion: payload.editVersion || 0,
      width: payload.width,
      height: payload.height,
      originX: payload.originX,
      originY: payload.originY,
      pageId: payload.pageId,
      rootGraphId: payload.rootGraphId,
      graph,
      sources,
      picture,
    };
    this.sceneCache.set(screenId, record);

    while (this.sceneCache.size > MAX_GL_SCREEN_SCENES) {
      const oldestKey = this.sceneCache.keys().next().value;
      if (oldestKey === screenId) break;
      const evicted = this.sceneCache.get(oldestKey);
      this.sceneCache.delete(oldestKey);
      try {
        evicted?.picture?.delete();
      } catch {}
    }

    this.onSceneReady?.(payload, record);
    if (this.lastFrameArgs) this.scheduleRender(this.lastFrameArgs);
    return record;
  }

  getOrBuildDragPicture(screenId, nodeId) {
    const key = `${screenId}|${nodeId}`;
    if (this.dragPicKey === key && this.dragPic) return this.dragPic;
    this.clearDragPreview();

    const rec = this.sceneCache.get(screenId);
    if (!rec || !this.ck || !this.renderer) return null;
    const gid = rec.sources.get(nodeId) || nodeId;
    const node = rec.graph.getNode(gid);
    if (!node) return null;

    const abs = rec.graph.getAbsoluteBounds(gid);
    const pad = 32;
    const bounds = this.ck.LTRBRect(
      -pad,
      -pad,
      Math.max(1, abs.width) + pad,
      Math.max(1, abs.height) + pad
    );
    const recorder = new this.ck.PictureRecorder();
    let pic = null;
    try {
      const recCanvas = recorder.beginRecording(bounds);
      recCanvas.translate(-abs.x, -abs.y);
      this.renderer.renderNode(recCanvas, rec.graph, gid, {});
      pic = recorder.finishRecordingAsPicture();
    } catch {
      pic = null;
    } finally {
      recorder.delete();
      this.renderer.nodePaths.clear();
      this.renderer.invalidateAllPictures();
    }

    if (pic) {
      this.dragPic = pic;
      this.dragPicKey = key;
    }
    return pic;
  }

  touchScreen(screenId) {
    const rec = this.sceneCache.get(screenId);
    if (!rec) return null;
    this.sceneCache.delete(screenId);
    this.sceneCache.set(screenId, rec);
    return rec;
  }

  scheduleRender(frameArgs) {
    this.lastFrameArgs = frameArgs;
    if (!this.isActive()) return;
    if (this.frameRaf) return;
    this.frameRaf = requestAnimationFrame(() => {
      this.frameRaf = 0;
      if (this.lastFrameArgs) this.renderFrame(this.lastFrameArgs);
    });
  }

  renderFrame(args) {
    if (!this.isActive()) return;
    if (!this.recreateSurface()) {
      this.handleFatalError(this.lastSurfaceCreateError || 'WebGL2 resize surface failed');
      return;
    }

    const { panX, panY, zoom, viewMode, visibleScreens = [], activeScreenId, dragPreview } = args;
    const canvas = this.surface.getCanvas();
    canvas.clear(this.ck.TRANSPARENT);

    canvas.save();
    canvas.scale(this.dpr, this.dpr);
    canvas.translate(panX, panY);
    canvas.scale(zoom, zoom);

    if (viewMode === 'focus') {
      if (activeScreenId) {
        const rec = this.touchScreen(activeScreenId);
        if (rec?.picture) {
          canvas.drawPicture(rec.picture);
        }
      }
    } else {
      for (const s of visibleScreens) {
        const rec = this.touchScreen(s.id);
        if (!rec?.picture) continue;
        canvas.save();
        canvas.translate(s.x, s.y);
        canvas.drawPicture(rec.picture);
        canvas.restore();
      }
    }

    if (dragPreview?.nodeId && dragPreview?.ghostWorldRect && dragPreview?.sourceScreenId) {
      const dragPic = this.getOrBuildDragPicture(dragPreview.sourceScreenId, dragPreview.nodeId);
      if (dragPic) {
        canvas.save();
        canvas.translate(dragPreview.ghostWorldRect.x, dragPreview.ghostWorldRect.y);
        if (this.dragAlphaPaint) {
          canvas.saveLayer(this.dragAlphaPaint);
          canvas.drawPicture(dragPic);
          canvas.restore();
        } else {
          canvas.drawPicture(dragPic);
        }
        canvas.restore();
      }
    } else if (!dragPreview && this.dragPic) {
      this.clearDragPreview();
    }

    canvas.restore();
    this.surface.flush();
  }
}
