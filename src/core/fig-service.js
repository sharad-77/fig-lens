import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { SceneGraph } from '@open-pencil/scene-graph';
import { loadFigDataDecompressor } from '@open-pencil/kiwi/fig/container';
import { parseFigBuffer, materializeDocument } from '@open-pencil/fig';
import { decodeWhole } from '@open-pencil/kiwi/schema-runtime';
import { sceneNodeToJSX } from '@open-pencil/design-jsx';
import {
  headlessRenderNodes,
  withHeadlessExport,
  exportBounds,
} from '@open-pencil/core/io/formats/raster';
import { renderNodesToSVG } from '@open-pencil/core/io/formats/svg';
import { prepareGraphFonts, DocumentFontUses, fontManager } from '@open-pencil/core/text';

import {
  INDEX_SCHEMA_VERSION,
  computeDocKey,
  getCacheRoot,
  getDocCachePaths,
  ensureDocCacheDirs,
  writeJsonAtomic,
  readJsonIfExists,
  loadCacheMetadataIfValid,
  writeExtractedImagesToCache,
  getRenderCachePath,
  getScreenDetailCachePath,
  listRecentDocuments,
  recordRecentDocument,
} from './cache.js';

import { RustCoreBridge } from './rust-bridge.js';
import { LiveEditStore, graftSubtreeToGraph, collectSubtreeSourceIds } from './live-edits.js';
import {
  initializeFigLensFonts,
  applyMissingFontRenderFallbacks,
  getHostFontCatalogSnapshot,
  readHostFontBytes,
} from './font-host.js';

import {
  inspectSceneNode,
  collectSubtreeTokens,
  buildNodeMetadataXml,
  sourceIdOf,
} from './inspector.js';

export const HEADER_FIELDS = [
  'guid',
  'parentIndex',
  'type',
  'phase',
  'name',
  'internalOnly',
  'key',
  'version',
  'styleType',
  'overrideKey',
  'size',
  'transform',
  'visible',
  'textData',
];

const MAX_MATERIALIZED_LRU = 2;
const MAX_CLOSURE_NODES = 65000;

function guidKey(guid) {
  if (!guid || typeof guid !== 'object') return '';
  if (typeof guid.sessionID !== 'number' || typeof guid.localID !== 'number') return '';
  return `${guid.sessionID}:${guid.localID}`;
}

function comparePosition(aPos = '', bPos = '') {
  if (aPos < bPos) return -1;
  if (aPos > bPos) return 1;
  return 0;
}

function makeMatrixIdentity(t) {
  if (!t) return true;
  return (
    Math.abs((t.m00 ?? 1) - 1) < 1e-6 &&
    Math.abs(t.m01 ?? 0) < 1e-6 &&
    Math.abs(t.m10 ?? 0) < 1e-6 &&
    Math.abs((t.m11 ?? 1) - 1) < 1e-6
  );
}

/**
 * Core FigLens document indexer, closure materializer, renderer, and inspector service.
 * Uses the static Rust core (`figlens-core`) for .fig archive extraction, binary mmap caching,
 * fast search, and sub-archive dependency extraction, paired with CanvasKit WASM + @open-pencil/design-jsx.
 * Falls back cleanly to pure-JS parsing when FIG_LENS_NO_RUST=1 or binary is absent.
 */
export class FigDocumentService {
  constructor(options = {}) {
    this.cacheRoot = options.cacheRoot || getCacheRoot();
    this.assetBaseUrl = options.assetBaseUrl || null;
    this.rust = options.disableRust ? null : new RustCoreBridge();
    this.useRust = Boolean(this.rust && this.rust.isAvailable());

    this.filePath = null;
    this.docKey = null;
    this.cachePaths = null;
    this.meta = null;
    this.summary = null;
    this.nodesById = Object.create(null);
    this.childrenById = Object.create(null);
    this.imagesManifest = Object.create(null);
    this.screenIdSet = new Set();
    this.screenMetaById = new Map();

    // Legacy JS archive fallback (only used when useRust === false)
    this.archive = null;
    this.archiveLoadPromise = null;

    // LRU of materialized pristine AssemblyState (never mutated by Yoga layout pass!)
    this.materializedLru = new Map();
    this.renderInFlight = new Map();
    this.edits = new LiveEditStore();
    this.editRenderCache = new Map();
    this.fontHostInfo = null;
    this.codeConnectConfig = null;

    // Active viewer/MCP selection state
    this.activePageId = null;
    this.selectedScreenId = null;
    this.selectedNodeIds = [];
    this.selectedNodesBrief = [];
    this.decompressorReady = false;
    this.openInFlight = null;
  }

  shutdown() {
    this.rust?.stop();
  }

  setAssetBaseUrl(baseUrl) {
    this.assetBaseUrl = baseUrl ? baseUrl.replace(/\/$/, '') : null;
  }

  buildAssetUrl(hash) {
    if (!hash || !this.docKey || !this.assetBaseUrl) return null;
    return `${this.assetBaseUrl}/assets/${encodeURIComponent(this.docKey)}/${encodeURIComponent(hash)}`;
  }

  buildRenderUrl(screenId, scale = 1) {
    if (!this.docKey || !this.assetBaseUrl || !this.cachePaths) return null;
    if (this.edits.hasScreenEdits(screenId)) return null;
    const renderPath = getRenderCachePath(this.cachePaths, screenId, scale);
    if (!fs.existsSync(renderPath)) return null;
    const fileName = path.basename(renderPath);
    return `${this.assetBaseUrl}/renders/${encodeURIComponent(this.docKey)}/${encodeURIComponent(fileName)}`;
  }

  buildBestCachedRender(screenId) {
    if (this.edits.hasScreenEdits(screenId)) return null;
    for (const scale of [2, 1, 0.5, 0.25]) {
      const url = this.buildRenderUrl(screenId, scale);
      if (url) return { renderUrl: url, renderedScale: scale };
    }
    return null;
  }

  async ensureDecompressor() {
    if (!this.decompressorReady) {
      await loadFigDataDecompressor();
      this.decompressorReady = true;
    }
  }

  async ensureFontsReady() {
    if (!this.fontHostInfo) {
      this.fontHostInfo = await initializeFigLensFonts(this.cacheRoot);
    }
    return this.fontHostInfo;
  }

  async prepareRenderGraphWithFonts(renderGraph, rootGraphId) {
    await this.ensureFontsReady();
    try {
      await prepareGraphFonts(renderGraph, [rootGraphId]);
    } catch {
      // Never block render if remote font provider fails
    }
    return applyMissingFontRenderFallbacks(renderGraph, rootGraphId);
  }

  async loadCodeConnectConfig() {
    if (this.codeConnectConfig !== null) return this.codeConnectConfig;
    const candidates = [];
    if (this.filePath) {
      const dir = path.dirname(this.filePath);
      candidates.push(path.join(dir, 'figlens.config.json'), path.join(dir, '.figlens.json'));
    }
    candidates.push(path.join(process.cwd(), 'figlens.config.json'), path.join(process.cwd(), '.figlens.json'));
    for (const p of candidates) {
      const parsed = await readJsonIfExists(p);
      if (parsed && typeof parsed === 'object') {
        this.codeConnectConfig = parsed;
        return parsed;
      }
    }
    this.codeConnectConfig = {};
    return this.codeConnectConfig;
  }

  matchCodeConnect(config, node) {
    const map = config?.components;
    if (!map || !node) return null;
    if (map[node.id]) return map[node.id];
    if (map[node.name]) return map[node.name];
    const baseName = String(node.name || '').split('/')[0]?.trim();
    if (baseName && map[baseName]) return map[baseName];
    return null;
  }

  async getEngineMemory() {
    const mem = process.memoryUsage();
    let rustRssMB = 0;
    if (this.useRust && this.rust?.child) {
      try {
        const rm = await this.rust.call('get_memory');
        rustRssMB = rm.rssMB || 0;
      } catch {
        // Ignore transient
      }
    }
    const workerRssMB = Math.round(mem.rss / 1048576);
    return {
      rssMB: workerRssMB + rustRssMB,
      workerRssMB,
      rustRssMB,
      heapUsedMB: Math.round(mem.heapUsed / 1048576),
      heapTotalMB: Math.round(mem.heapTotal / 1048576),
      engine: this.useRust ? 'rust-hybrid' : 'js',
    };
  }

  /**
   * Open and index a .fig file (using Rust mmap binary cache when available).
   */
  async openFile(filePath, onProgress = () => {}, options = {}) {
    const resolvedPath = path.resolve(filePath);
    if (this.openInFlight) {
      if (this.openInFlight.filePath === resolvedPath) {
        return this.openInFlight.promise;
      }
      await this.openInFlight.promise.catch(() => {});
    }

    const promise = this.openFileInternal(resolvedPath, onProgress, options).finally(() => {
      if (this.openInFlight?.promise === promise) {
        this.openInFlight = null;
      }
    });
    this.openInFlight = { filePath: resolvedPath, promise };
    return promise;
  }

  async openFileInternal(resolvedPath, onProgress = () => {}, options = {}) {
    const stat = await fsp.stat(resolvedPath);

    if (
      options.keepSelectionIfSame &&
      this.filePath === resolvedPath &&
      this.meta &&
      this.meta.fileSize === stat.size &&
      Math.trunc(this.meta.mtimeMs) === Math.trunc(stat.mtimeMs)
    ) {
      return { ...this.getStatus(), fromCache: true, unchanged: true };
    }

    this.resetDocumentState();
    this.filePath = resolvedPath;

    if (this.useRust) {
      try {
        onProgress({ stage: 'checking-cache', percent: 15, message: `Indexing ${path.basename(resolvedPath)} in Rust core...` });
        const docKey = computeDocKey(resolvedPath, stat);
        const paths = getDocCachePaths(docKey, this.cacheRoot);
        const res = await this.rust.call('open', {
          filePath: resolvedPath,
          cacheRoot: this.cacheRoot,
          docKey,
          fileSize: stat.size,
          mtimeMs: Math.trunc(stat.mtimeMs),
        });

        this.docKey = res.docKey || docKey;
        this.cachePaths = paths;
        this.meta = {
          ...(res.meta || {}),
          engine: 'rust-core',
          openElapsedMs: res.elapsedMs,
        };
        this.summary = res.summary;
        this.imagesManifest = res.imagesManifest || Object.create(null);

        this.rebuildScreenLookup();
        await this.initializeDefaultSelectionAsync();
        await this.updateRecentList();
        onProgress({
          stage: 'ready',
          percent: 100,
          message: res.fromCache ? `Loaded mmap index (${res.elapsedMs} ms)` : `Indexed in Rust (${res.elapsedMs} ms)`,
        });
        return { ...this.getStatus(), fromCache: Boolean(res.fromCache) };
      } catch (rustErr) {
        console.error('[fig-lens] Rust open failed, falling back to JS parser:', rustErr);
        this.useRust = false;
      }
    }

    // Legacy JS fallback path
    onProgress({ stage: 'checking-cache', percent: 5, message: 'Checking disk cache...' });
    const cached = await loadCacheMetadataIfValid(resolvedPath, stat, this.cacheRoot);

    if (cached) {
      onProgress({ stage: 'loading-cache', percent: 30, message: 'Loading index from disk cache...' });
      this.docKey = cached.docKey;
      this.cachePaths = cached.paths;
      this.meta = cached.meta;

      const [summary, nodesBundle, imagesManifest] = await Promise.all([
        readJsonIfExists(cached.paths.summaryPath),
        readJsonIfExists(cached.paths.nodesPath),
        readJsonIfExists(cached.paths.imagesManifestPath),
      ]);

      if (summary && nodesBundle) {
        this.summary = summary;
        this.nodesById = nodesBundle.nodes || Object.create(null);
        this.childrenById = nodesBundle.children || Object.create(null);
        this.imagesManifest = imagesManifest || Object.create(null);
        this.rebuildScreenLookup();
        await this.initializeDefaultSelectionAsync();
        await this.updateRecentList();
        onProgress({ stage: 'ready', percent: 100, message: 'Loaded from disk cache' });
        return { ...this.getStatus(), fromCache: true };
      }
    }

    await this.ensureDecompressor();
    onProgress({ stage: 'reading-file', percent: 15, message: `Reading ${path.basename(resolvedPath)}...` });
    const parsed = await this.parseArchiveHeaders(resolvedPath);

    this.docKey = computeDocKey(resolvedPath, stat);
    this.cachePaths = getDocCachePaths(this.docKey, this.cacheRoot);
    await ensureDocCacheDirs(this.cachePaths);

    if (parsed.thumbnailPNG && parsed.thumbnailPNG.byteLength > 0) {
      await fsp.writeFile(this.cachePaths.thumbnailPath, parsed.thumbnailPNG);
    }

    onProgress({ stage: 'extracting-images', percent: 50, message: `Caching ${parsed.images.length} image assets...` });
    this.imagesManifest = await writeExtractedImagesToCache(this.cachePaths, parsed.images);

    onProgress({ stage: 'building-index', percent: 70, message: `Indexing ${parsed.nodeChanges.length.toLocaleString()} nodes...` });
    this.installArchiveRecords(parsed);
    const { summary, nodes, children, stats } = this.buildIndexFromRecords(parsed.nodeChanges);
    this.summary = summary;
    this.nodesById = nodes;
    this.childrenById = children;
    this.meta = {
      schemaVersion: INDEX_SCHEMA_VERSION,
      docKey: this.docKey,
      filePath: resolvedPath,
      fileName: path.basename(resolvedPath),
      fileSize: stat.size,
      mtimeMs: stat.mtimeMs,
      indexedAt: new Date().toISOString(),
      figKiwiVersion: parsed.figKiwiVersion ?? null,
      stats,
    };

    parsed.images = [];

    this.rebuildScreenLookup();
    await this.initializeDefaultSelectionAsync();

    onProgress({ stage: 'saving-cache', percent: 90, message: 'Writing index cache to disk...' });
    await Promise.all([
      writeJsonAtomic(this.cachePaths.summaryPath, this.summary),
      writeJsonAtomic(this.cachePaths.nodesPath, { nodes: this.nodesById, children: this.childrenById }),
      writeJsonAtomic(this.cachePaths.metaPath, this.meta),
    ]);
    await this.updateRecentList();

    onProgress({ stage: 'ready', percent: 100, message: 'Indexed and ready' });
    return { ...this.getStatus(), fromCache: false };
  }

  resetDocumentState() {
    this.filePath = null;
    this.docKey = null;
    this.cachePaths = null;
    this.meta = null;
    this.summary = null;
    this.nodesById = Object.create(null);
    this.childrenById = Object.create(null);
    this.imagesManifest = Object.create(null);
    this.screenIdSet.clear();
    this.screenMetaById.clear();
    this.archive = null;
    this.archiveLoadPromise = null;
    this.materializedLru.clear();
    this.renderInFlight.clear();
    this.edits.reset();
    this.editRenderCache.clear();
    this.codeConnectConfig = null;
    this.activePageId = null;
    this.selectedScreenId = null;
    this.selectedNodeIds = [];
    this.selectedNodesBrief = [];
  }

  async parseArchiveHeaders(filePath) {
    const buf = await fsp.readFile(filePath);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return parseFigBuffer(ab, undefined, { NodeChange: HEADER_FIELDS });
  }

  installArchiveRecords(parsed) {
    const byId = new Map();
    const children = new Map();
    const byKey = new Map();

    for (const nc of parsed.nodeChanges) {
      const id = guidKey(nc.guid);
      if (!id) continue;
      byId.set(id, nc);
      if (nc.key) byKey.set(String(nc.key), id);
      const pid = guidKey(nc.parentIndex?.guid);
      if (pid) {
        let arr = children.get(pid);
        if (!arr) {
          arr = [];
          children.set(pid, arr);
        }
        arr.push({ id, pos: nc.parentIndex?.position || '' });
      }
    }

    for (const [pid, arr] of children) {
      arr.sort((a, b) => comparePosition(a.pos, b.pos));
      children.set(pid, arr.map((item) => item.id));
    }

    this.archive = {
      byId,
      children,
      byKey,
      blobs: parsed.blobs || [],
    };
  }

  async ensureArchiveLoaded() {
    if (this.archive) return this.archive;
    if (!this.filePath) throw new Error('No .fig document is currently loaded.');
    if (!this.archiveLoadPromise) {
      this.archiveLoadPromise = (async () => {
        await this.ensureDecompressor();
        const parsed = await this.parseArchiveHeaders(this.filePath);
        parsed.images = [];
        this.installArchiveRecords(parsed);
        return this.archive;
      })().finally(() => {
        this.archiveLoadPromise = null;
      });
    }
    return this.archiveLoadPromise;
  }

  buildIndexFromRecords(nodeChanges) {
    const nodes = Object.create(null);
    const rawChildren = new Map();

    for (const nc of nodeChanges) {
      if (nc.phase === 'REMOVED') continue;
      const id = guidKey(nc.guid);
      if (!id) continue;
      const pid = guidKey(nc.parentIndex?.guid) || null;
      const t = nc.transform;
      const compact = {
        id,
        pid,
        type: nc.type || 'UNKNOWN',
        name: typeof nc.name === 'string' && nc.name.trim() ? nc.name.trim() : nc.type || id,
        vis: nc.visible !== false ? 1 : 0,
        int: nc.internalOnly ? 1 : 0,
        x: Math.round((t?.m02 ?? 0) * 100) / 100,
        y: Math.round((t?.m12 ?? 0) * 100) / 100,
        w: Math.round((nc.size?.x ?? 0) * 100) / 100,
        h: Math.round((nc.size?.y ?? 0) * 100) / 100,
      };
      if (!makeMatrixIdentity(t)) {
        compact.m = [t.m00 ?? 1, t.m01 ?? 0, t.m10 ?? 0, t.m11 ?? 1];
      }
      const txt = nc.textData?.characters;
      if (typeof txt === 'string' && txt.length > 0) {
        compact.txt = txt.slice(0, 140);
      }
      nodes[id] = compact;

      if (pid) {
        let arr = rawChildren.get(pid);
        if (!arr) {
          arr = [];
          rawChildren.set(pid, arr);
        }
        arr.push({ id, pos: nc.parentIndex?.position || '' });
      }
    }

    const children = Object.create(null);
    for (const [pid, arr] of rawChildren) {
      arr.sort((a, b) => comparePosition(a.pos, b.pos));
      children[pid] = arr.map((item) => item.id);
    }

    const descCount = new Map();
    const countSubtree = (rootId) => {
      if (descCount.has(rootId)) return descCount.get(rootId);
      const stack = [rootId];
      const order = [];
      const visited = new Set();
      while (stack.length > 0) {
        const cur = stack.pop();
        if (visited.has(cur)) continue;
        visited.add(cur);
        order.push(cur);
        const ch = children[cur];
        if (ch) {
          for (const cid of ch) stack.push(cid);
        }
      }
      for (let i = order.length - 1; i >= 0; i -= 1) {
        const id = order[i];
        let total = 1;
        const ch = children[id];
        if (ch) {
          for (const cid of ch) total += descCount.get(cid) || 1;
        }
        descCount.set(id, total);
      }
      return descCount.get(rootId) || 1;
    };

    const docChildren = children['0:0'] || [];
    const pages = [];
    let totalScreens = 0;

    for (const pageId of docChildren) {
      const pageNode = nodes[pageId];
      if (!pageNode || pageNode.type !== 'CANVAS') continue;
      const topIds = children[pageId] || [];
      const screens = [];
      const sections = [];
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;

      for (const tid of topIds) {
        const tnode = nodes[tid];
        if (!tnode || tnode.vis === 0) continue;
        const childCount = Math.max(0, countSubtree(tid) - 1);

        if (tnode.type === 'SECTION') {
          const sectionChildren = children[tid] || [];
          const sectionScreens = [];
          for (const sid of sectionChildren) {
            const snode = nodes[sid];
            if (!snode || snode.vis === 0) continue;
            const sx = Math.round((tnode.x + snode.x) * 100) / 100;
            const sy = Math.round((tnode.y + snode.y) * 100) / 100;
            minX = Math.min(minX, sx);
            minY = Math.min(minY, sy);
            maxX = Math.max(maxX, sx + snode.w);
            maxY = Math.max(maxY, sy + snode.h);
            const item = {
              id: sid,
              name: snode.name,
              type: snode.type,
              pageId,
              pageName: pageNode.name,
              sectionId: tid,
              sectionName: tnode.name,
              x: sx,
              y: sy,
              width: snode.w,
              height: snode.h,
              nodeCount: countSubtree(sid),
              directChildren: (children[sid] || []).length,
            };
            screens.push(item);
            sectionScreens.push(item.id);
          }
          minX = Math.min(minX, tnode.x);
          minY = Math.min(minY, tnode.y);
          maxX = Math.max(maxX, tnode.x + tnode.w);
          maxY = Math.max(maxY, tnode.y + tnode.h);
          sections.push({
            id: tid,
            name: tnode.name,
            x: tnode.x,
            y: tnode.y,
            width: tnode.w,
            height: tnode.h,
            screenIds: sectionScreens,
          });
          if (sectionScreens.length === 0) {
            screens.push({
              id: tid,
              name: tnode.name,
              type: tnode.type,
              pageId,
              pageName: pageNode.name,
              sectionId: null,
              sectionName: null,
              x: tnode.x,
              y: tnode.y,
              width: tnode.w,
              height: tnode.h,
              nodeCount: childCount + 1,
              directChildren: sectionChildren.length,
            });
          }
        } else {
          minX = Math.min(minX, tnode.x);
          minY = Math.min(minY, tnode.y);
          maxX = Math.max(maxX, tnode.x + tnode.w);
          maxY = Math.max(maxY, tnode.y + tnode.h);
          screens.push({
            id: tid,
            name: tnode.name,
            type: tnode.type,
            pageId,
            pageName: pageNode.name,
            sectionId: null,
            sectionName: null,
            x: tnode.x,
            y: tnode.y,
            width: tnode.w,
            height: tnode.h,
            nodeCount: countSubtree(tid),
            directChildren: (children[tid] || []).length,
          });
        }
      }

      const bounds =
        Number.isFinite(minX) && Number.isFinite(maxX)
          ? {
              minX,
              minY,
              maxX,
              maxY,
              width: Math.round((maxX - minX) * 100) / 100,
              height: Math.round((maxY - minY) * 100) / 100,
            }
          : null;

      totalScreens += screens.length;
      pages.push({
        id: pageId,
        name: pageNode.name,
        internalOnly: Boolean(pageNode.int),
        nodeCount: countSubtree(pageId),
        topLevelCount: topIds.length,
        screenCount: screens.length,
        bounds,
        sections,
        screens,
      });
    }

    const totalNodes = Object.keys(nodes).length;
    const stats = {
      totalNodes,
      totalPages: pages.length,
      visiblePages: pages.filter((p) => !p.internalOnly).length,
      totalScreens,
      totalImages: Object.keys(this.imagesManifest).length,
    };

    return { summary: { pages }, nodes, children, stats };
  }

  rebuildScreenLookup() {
    this.screenIdSet.clear();
    this.screenMetaById.clear();
    if (!this.summary?.pages) return;
    for (const page of this.summary.pages) {
      // Backfill bounds if loaded from an older v1 summary.json
      if (!page.bounds && page.screens?.length) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const s of page.screens) {
          minX = Math.min(minX, s.x || 0);
          minY = Math.min(minY, s.y || 0);
          maxX = Math.max(maxX, (s.x || 0) + (s.width || 0));
          maxY = Math.max(maxY, (s.y || 0) + (s.height || 0));
        }
        for (const sec of page.sections || []) {
          minX = Math.min(minX, sec.x || 0);
          minY = Math.min(minY, sec.y || 0);
          maxX = Math.max(maxX, (sec.x || 0) + (sec.width || 0));
          maxY = Math.max(maxY, (sec.y || 0) + (sec.height || 0));
        }
        if (Number.isFinite(minX)) {
          page.bounds = {
            minX,
            minY,
            maxX,
            maxY,
            width: Math.round((maxX - minX) * 100) / 100,
            height: Math.round((maxY - minY) * 100) / 100,
          };
        }
      }
      for (const screen of page.screens) {
        this.screenIdSet.add(screen.id);
        this.screenMetaById.set(screen.id, screen);
      }
    }
    for (const screen of this.edits.createdScreens.values()) {
      this.screenIdSet.add(screen.id);
      this.screenMetaById.set(screen.id, screen);
    }
  }

  async initializeDefaultSelectionAsync() {
    const pages = this.summary?.pages || [];
    const defaultPage = pages.find((p) => !p.internalOnly && p.screens.length > 0) || pages.find((p) => !p.internalOnly) || pages[0];
    this.activePageId = defaultPage ? defaultPage.id : null;
    const defaultScreen = defaultPage?.screens?.find((s) => s.width >= 200 && s.height >= 200) || defaultPage?.screens?.[0] || null;
    if (defaultScreen) {
      await this.selectNodes({ nodeIds: [defaultScreen.id], screenId: defaultScreen.id, pageId: this.activePageId });
    } else {
      this.selectedScreenId = null;
      this.selectedNodeIds = [];
      this.selectedNodesBrief = [];
    }
  }

  async updateRecentList() {
    if (!this.filePath || !this.meta) return;
    await recordRecentDocument(
      {
        filePath: this.filePath,
        fileName: this.meta.fileName,
        docKey: this.docKey,
        fileSize: this.meta.fileSize,
        nodeCount: this.meta.stats?.totalNodes || 0,
        screenCount: this.meta.stats?.totalScreens || 0,
        pageCount: this.meta.stats?.visiblePages || 0,
      },
      this.cacheRoot
    );
  }

  async getRecentDocuments() {
    return listRecentDocuments(this.cacheRoot);
  }

  getStatus() {
    return {
      loaded: Boolean(this.filePath && this.summary),
      filePath: this.filePath,
      fileName: this.meta?.fileName || null,
      docKey: this.docKey,
      engine: this.useRust ? 'rust-core' : 'js',
      stats: this.meta?.stats || null,
      indexedAt: this.meta?.indexedAt || null,
      activePageId: this.activePageId,
      selectedScreenId: this.selectedScreenId,
      selectedNodeIds: this.selectedNodeIds,
      canUndo: this.edits.canUndo(),
      canRedo: this.edits.canRedo(),
      editVersion: this.edits.version,
      pages: (this.summary?.pages || []).map((p) => {
        const extraScreens = [...this.edits.createdScreens.values()].filter((s) => s.pageId === p.id);
        return {
          id: p.id,
          name: p.name,
          internalOnly: p.internalOnly,
          nodeCount: p.nodeCount + extraScreens.length,
          screenCount: p.screenCount + extraScreens.length,
          bounds: p.bounds || null,
        };
      }),
    };
  }

  listPages({ includeInternal = false } = {}) {
    if (!this.summary) return [];
    return this.summary.pages
      .filter((p) => includeInternal || !p.internalOnly)
      .map((p) => {
        const extraScreens = [...this.edits.createdScreens.values()].filter((s) => s.pageId === p.id);
        return {
          id: p.id,
          name: p.name,
          internalOnly: p.internalOnly,
          nodeCount: p.nodeCount + extraScreens.length,
          screenCount: p.screenCount + extraScreens.length,
          bounds: p.bounds || null,
          sections: p.sections,
        };
      });
  }

  /**
   * Returns complete spatial layout data for a single page (sections + all screens + cached render URLs)
   * to power the Figma-style Full Design Canvas view.
   */
  getPageCanvasData({ pageId = null } = {}) {
    if (!this.summary) throw new Error('No document is currently loaded.');
    const pages = this.summary.pages || [];
    const targetId = pageId || this.activePageId;
    const page = pages.find((p) => p.id === targetId) || pages.find((p) => !p.internalOnly) || pages[0];
    if (!page) throw new Error('No pages found in document.');

    this.activePageId = page.id;

    const created = [...this.edits.createdScreens.values()].filter((s) => s.pageId === page.id);
    const allScreens = [...(page.screens || []), ...created].map((s) => {
      const cached = this.buildBestCachedRender(s.id);
      return {
        ...s,
        renderUrl: cached?.renderUrl || null,
        renderedScale: cached?.renderedScale || 0,
        editVersion: this.edits.getScreenEditVersion(s.id),
      };
    });

    let bounds = page.bounds ? { ...page.bounds } : null;
    for (const s of created) {
      if (!bounds) {
        bounds = { minX: s.x, minY: s.y, maxX: s.x + s.width, maxY: s.y + s.height, width: s.width, height: s.height };
      } else {
        bounds.minX = Math.min(bounds.minX, s.x);
        bounds.minY = Math.min(bounds.minY, s.y);
        bounds.maxX = Math.max(bounds.maxX, s.x + s.width);
        bounds.maxY = Math.max(bounds.maxY, s.y + s.height);
        bounds.width = Math.round((bounds.maxX - bounds.minX) * 100) / 100;
        bounds.height = Math.round((bounds.maxY - bounds.minY) * 100) / 100;
      }
    }

    return {
      docKey: this.docKey,
      page: {
        id: page.id,
        name: page.name,
        internalOnly: page.internalOnly,
        nodeCount: page.nodeCount + created.length,
        screenCount: page.screenCount + created.length,
        bounds,
      },
      sections: page.sections || [],
      screens: allScreens,
      canUndo: this.edits.canUndo(),
      canRedo: this.edits.canRedo(),
    };
  }

  listScreens({ pageId = null, query = '', offset = 0, limit = 200 } = {}) {
    if (!this.summary) return { total: 0, screens: [] };
    const pages = pageId
      ? this.summary.pages.filter((p) => p.id === pageId)
      : this.summary.pages.filter((p) => !p.internalOnly);

    const q = String(query || '').trim().toLowerCase();
    const collected = [];
    for (const p of pages) {
      const created = [...this.edits.createdScreens.values()].filter((s) => s.pageId === p.id);
      for (const s of [...p.screens, ...created]) {
        if (q) {
          const hay = `${s.name} ${s.sectionName || ''} ${s.id}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        collected.push(s);
      }
    }

    const start = Math.max(0, Number(offset) || 0);
    const maxCount = Math.min(2000, Math.max(1, Number(limit) || 200));
    return {
      total: collected.length,
      screens: collected.slice(start, start + maxCount).map((s) => {
        const cached = this.buildBestCachedRender(s.id);
        return {
          ...s,
          renderUrl: cached?.renderUrl || null,
          renderedScale: cached?.renderedScale || 0,
          editVersion: this.edits.getScreenEditVersion(s.id),
        };
      }),
    };
  }

  findPageForNode(nodeId) {
    const smeta = this.screenMetaById.get(nodeId);
    if (smeta) return smeta.pageId;
    let cur = nodeId;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const node = this.nodesById[cur];
      if (!node) break;
      if (node.type === 'CANVAS') return node.id;
      cur = node.pid;
    }
    return null;
  }

  findEnclosingScreen(nodeId) {
    if (this.screenIdSet.has(nodeId)) return nodeId;
    let cur = nodeId;
    const seen = new Set();
    let topCandidate = null;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (this.screenIdSet.has(cur)) return cur;
      const node = this.nodesById[cur];
      if (!node) break;
      if (node.type !== 'CANVAS' && node.type !== 'DOCUMENT') {
        topCandidate = cur;
      }
      cur = node.pid;
    }
    return topCandidate || nodeId;
  }

  async resolveArchiveLocationForNode(nodeId) {
    if (this.screenMetaById.has(nodeId)) {
      const m = this.screenMetaById.get(nodeId);
      return { screenId: m.id, pageId: m.pageId };
    }
    if (this.useRust) {
      const info = await this.rust.call('get_breadcrumbs', { nodeId });
      return { screenId: info.screenId || nodeId, pageId: info.pageId || this.activePageId };
    }
    const screenId = this.findEnclosingScreen(nodeId);
    const pageId = this.findPageForNode(screenId);
    return { screenId, pageId };
  }

  async resolveLocationForNode(nodeId) {
    const movedOverride = this.edits.nodeScreenOverride.get(nodeId);
    if (movedOverride) {
      const m = this.screenMetaById.get(movedOverride);
      return { screenId: movedOverride, pageId: m?.pageId || this.activePageId };
    }
    return this.resolveArchiveLocationForNode(nodeId);
  }

  buildGraphBreadcrumbs(graph, graphNodeId) {
    const chain = [];
    let cur = graphNodeId;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const n = graph.getNode(cur);
      if (!n || n.type === 'DOCUMENT') break;
      chain.push({ id: sourceIdOf(graph, cur), name: n.name, type: n.type });
      cur = n.parentId;
    }
    return chain.reverse();
  }

  async getNodeBreadcrumbsAsync(nodeId) {
    const overrideScreenId = this.edits.nodeScreenOverride.get(nodeId) || (this.edits.isCreatedScreen(nodeId) ? nodeId : null);
    const targetScreenId = overrideScreenId || (this.edits.hasScreenEdits(nodeId) ? nodeId : null);
    if (targetScreenId) {
      try {
        const entry = await this.materializeTarget(targetScreenId);
        const gid = entry.state.sources.get(nodeId) || nodeId;
        if (entry.state.graph.getNode(gid)) {
          return this.buildGraphBreadcrumbs(entry.state.graph, gid);
        }
      } catch {
        // Fallback below
      }
    }
    if (this.useRust) {
      const info = await this.rust.call('get_breadcrumbs', { nodeId });
      return info.breadcrumbs || [];
    }
    return this.getNodeBreadcrumbs(nodeId);
  }

  getNodeBreadcrumbs(nodeId) {
    const chain = [];
    let cur = nodeId;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const n = this.nodesById[cur];
      if (!n || n.type === 'DOCUMENT') break;
      chain.push({ id: n.id, name: n.name, type: n.type });
      cur = n.pid;
    }
    return chain.reverse();
  }

  async getPageTree({ rootId = null, pageId = null, depth = 2, maxChildren = 120 } = {}) {
    if (!this.summary) return null;
    const maxDepth = Math.min(8, Math.max(0, Number(depth) || 2));
    const overrideScreenId = rootId
      ? this.edits.nodeScreenOverride.get(rootId) || (this.edits.createdScreens.has(rootId) ? rootId : null)
      : null;

    if (overrideScreenId || (rootId && this.edits.hasScreenEdits(rootId))) {
      const sid = overrideScreenId || rootId;
      const entry = await this.materializeTarget(sid);
      const graph = entry.state.graph;
      const startGid = entry.state.sources.get(rootId) || rootId;
      const buildGraphTree = (gid, level) => {
        const node = graph.getNode(gid);
        if (!node) return null;
        const cids = node.childIds || [];
        const srcId = sourceIdOf(graph, gid);
        const out = {
          id: srcId,
          name: node.name,
          type: node.type,
          visible: node.visible !== false,
          width: Math.round(node.width * 100) / 100,
          height: Math.round(node.height * 100) / 100,
          x: Math.round(node.x * 100) / 100,
          y: Math.round(node.y * 100) / 100,
          childCount: cids.length,
          isScreen: this.screenIdSet.has(srcId),
        };
        if (node.type === 'TEXT' && node.text) out.text = node.text.slice(0, 140);
        if (level < maxDepth && cids.length > 0) {
          out.children = cids.slice(0, maxChildren).map((cid) => buildGraphTree(cid, level + 1)).filter(Boolean);
        }
        return out;
      };
      return buildGraphTree(startGid, 0);
    }

    if (this.useRust) {
      const tree = await this.rust.call('get_page_tree', { rootId, pageId: pageId || this.activePageId, depth, maxChildren });
      const targetPageId = pageId || this.activePageId;
      if (tree && (!rootId || rootId === targetPageId) && Array.isArray(tree.children)) {
        for (const sc of this.edits.createdScreens.values()) {
          if (sc.pageId === targetPageId) {
            tree.children.push({
              id: sc.id,
              name: sc.name,
              type: sc.type,
              visible: true,
              width: sc.width,
              height: sc.height,
              x: sc.x,
              y: sc.y,
              childCount: 0,
              isScreen: true,
            });
          }
        }
      }
      return tree;
    }
    const startId = rootId || pageId || this.activePageId || this.summary.pages[0]?.id;

    const buildNode = (id, level) => {
      const node = this.nodesById[id];
      if (!node) return null;
      const childIds = this.childrenById[id] || [];
      const out = {
        id: node.id,
        name: node.name,
        type: node.type,
        visible: node.vis !== 0,
        width: node.w,
        height: node.h,
        x: node.x,
        y: node.y,
        childCount: childIds.length,
        isScreen: this.screenIdSet.has(node.id),
      };
      if (node.txt) out.text = node.txt;
      if (level < maxDepth && childIds.length > 0) {
        out.children = childIds
          .slice(0, maxChildren)
          .map((cid) => buildNode(cid, level + 1))
          .filter(Boolean);
        if (childIds.length > maxChildren) {
          out.truncatedChildren = childIds.length - maxChildren;
        }
      }
      return out;
    };

    return buildNode(startId, 0);
  }

  async findNodes({ query = '', type = null, pageId = null, rootId = null, includeHidden = false, limit = 50 } = {}) {
    if (!this.summary) return [];
    const q = String(query || '').trim().toLowerCase();
    const typeFilter = type ? String(type).toUpperCase() : null;
    const maxResults = Math.min(200, Math.max(1, Number(limit) || 50));
    const extraMatches = [];

    for (const sc of this.edits.createdScreens.values()) {
      if (pageId && sc.pageId !== pageId) continue;
      if (rootId && sc.id !== rootId) continue;
      const matchesType = !typeFilter || sc.type === typeFilter;
      const matchesQuery = !q || sc.id.toLowerCase() === q || sc.name.toLowerCase().includes(q);
      if (matchesType && matchesQuery) {
        extraMatches.push({
          id: sc.id,
          name: sc.name,
          type: sc.type,
          width: sc.width,
          height: sc.height,
          screenId: sc.id,
          screenName: sc.name,
          pageId: sc.pageId,
          pageName: sc.pageName,
        });
      }
    }

    if (this.useRust) {
      if (rootId && this.edits.createdScreens.has(rootId)) {
        return extraMatches.slice(0, maxResults);
      }
      const rustMatches = await this.rust.call('find_nodes', { query, type, pageId, rootId, includeHidden, limit });
      const remapped = rustMatches.map((m) => {
        const overrideSid = this.edits.nodeScreenOverride.get(m.id);
        if (!overrideSid) return m;
        const sm = this.screenMetaById.get(overrideSid);
        return {
          ...m,
          screenId: overrideSid,
          screenName: sm?.name || m.screenName,
          pageId: sm?.pageId || m.pageId,
          pageName: sm?.pageName || m.pageName,
        };
      });
      return [...extraMatches, ...remapped].slice(0, maxResults);
    }

    const results = [...extraMatches].slice(0, maxResults);

    const visitId = (id) => {
      if (results.length >= maxResults) return;
      const node = this.nodesById[id];
      if (!node) return;
      if (!includeHidden && node.vis === 0) return;

      const matchesType = !typeFilter || node.type === typeFilter;
      const matchesQuery =
        !q ||
        node.id.toLowerCase() === q ||
        node.name.toLowerCase().includes(q) ||
        (node.txt && node.txt.toLowerCase().includes(q));

      if (matchesType && matchesQuery && node.type !== 'DOCUMENT' && node.type !== 'CANVAS') {
        const screenId = this.findEnclosingScreen(node.id);
        const screenMeta = this.screenMetaById.get(screenId);
        results.push({
          id: node.id,
          name: node.name,
          type: node.type,
          width: node.w,
          height: node.h,
          text: node.txt || undefined,
          screenId,
          screenName: screenMeta?.name || this.nodesById[screenId]?.name || null,
          pageId: screenMeta?.pageId || this.findPageForNode(node.id),
          pageName: screenMeta?.pageName || null,
        });
      }
    };

    if (rootId && this.nodesById[rootId]) {
      const stack = [rootId];
      while (stack.length > 0 && results.length < maxResults) {
        const id = stack.pop();
        visitId(id);
        const ch = this.childrenById[id];
        if (ch) {
          for (let i = ch.length - 1; i >= 0; i -= 1) stack.push(ch[i]);
        }
      }
      return results;
    }

    const pagesToScan = pageId
      ? [pageId]
      : this.summary.pages.filter((p) => !p.internalOnly).map((p) => p.id);

    for (const pid of pagesToScan) {
      const stack = [pid];
      while (stack.length > 0 && results.length < maxResults) {
        const id = stack.pop();
        visitId(id);
        const ch = this.childrenById[id];
        if (ch) {
          for (let i = ch.length - 1; i >= 0; i -= 1) stack.push(ch[i]);
        }
      }
      if (results.length >= maxResults) break;
    }

    return results;
  }

  async readReferencedImagesMap(nodeChanges) {
    const referencedHashes = new Set();
    const scanImageHashes = (val) => {
      if (!val || typeof val !== 'object') return;
      if (Array.isArray(val)) {
        for (const item of val) scanImageHashes(item);
        return;
      }
      if (val instanceof Uint8Array) return;
      if (val.hash && (val.hash instanceof Uint8Array || Array.isArray(val.hash))) {
        const hex = Buffer.from(val.hash).toString('hex');
        if (hex) referencedHashes.add(hex);
        return;
      }
      for (const k of Object.keys(val)) {
        if (k === 'derivedSymbolData') continue;
        scanImageHashes(val[k]);
      }
    };

    for (const nc of nodeChanges) {
      scanImageHashes(nc);
    }

    const imagesMap = new Map();
    if (this.cachePaths) {
      await Promise.all(
        [...referencedHashes].map(async (hash) => {
          const safeHash = hash.replace(/[^a-zA-Z0-9_-]/g, '');
          if (!safeHash) return;
          const imgPath = path.join(this.cachePaths.imagesDir, safeHash);
          try {
            const bytes = await fsp.readFile(imgPath);
            imagesMap.set(hash, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          } catch {
            // Optional external image
          }
        })
      );
    }
    return imagesMap;
  }

  /**
   * Collect minimal Kiwi NodeChange dependency closure and materialize a raw untouched SceneGraph.
   */
  async materializeRawCopy(targetNodeId) {
    let subset;
    let blobs;

    if (this.useRust) {
      await this.ensureDecompressor();
      const res = await this.rust.call('extract_subset', {
        targetNodeId,
        maxClosureNodes: MAX_CLOSURE_NODES,
      });
      const buf = Buffer.from(res.figKiwiBase64, 'base64');
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const parsed = parseFigBuffer(ab);
      subset = parsed.nodeChanges;
      blobs = parsed.blobs || [];
    } else {
      const archive = await this.ensureArchiveLoaded();
      const { byId, children, byKey } = archive;
      blobs = archive.blobs;
      if (!byId.has(targetNodeId)) {
        throw new Error(`Node "${targetNodeId}" not found in archive.`);
      }

      const needed = new Set(['0:0']);
      const addAncestorsOnly = (id) => {
        let cur = guidKey(byId.get(id)?.parentIndex?.guid);
        while (cur && byId.has(cur) && !needed.has(cur)) {
          needed.add(cur);
          cur = guidKey(byId.get(cur)?.parentIndex?.guid);
        }
      };

      for (const [id, nc] of byId) {
        if (nc.type === 'VARIABLE' || nc.type === 'VARIABLE_SET' || nc.styleType) {
          needed.add(id);
          addAncestorsOnly(id);
        }
      }

      const collectRefs = (val, out) => {
        if (!val || typeof val !== 'object') return;
        if (Array.isArray(val)) {
          for (const item of val) collectRefs(item, out);
          return;
        }
        if (typeof val.sessionID === 'number' && typeof val.localID === 'number') {
          out.push(`${val.sessionID}:${val.localID}`);
          return;
        }
        if (typeof val.key === 'string' && byKey.has(val.key)) {
          out.push(byKey.get(val.key));
        }
        for (const k of Object.keys(val)) {
          if (k === 'parentIndex' || k === 'guid') continue;
          collectRefs(val[k], out);
        }
      };

      needed.add(targetNodeId);
      addAncestorsOnly(targetNodeId);
      const queue = [targetNodeId];
      const expanded = new Set();

      while (queue.length > 0) {
        const id = queue.pop();
        if (expanded.has(id)) continue;
        expanded.add(id);
        if (needed.size > MAX_CLOSURE_NODES) {
          throw new Error(
            `Selection "${targetNodeId}" exceeds safe isolated closure limit (${MAX_CLOSURE_NODES} nodes). Select a smaller screen or section.`
          );
        }
        const hdr = byId.get(id);
        if (!hdr) continue;
        const full = decodeWhole(hdr);

        const ch = children.get(id);
        if (ch) {
          for (const cid of ch) {
            needed.add(cid);
            queue.push(cid);
          }
        }

        const refs = [];
        collectRefs(full, refs);
        for (const refId of refs) {
          if (byId.has(refId)) {
            needed.add(refId);
            addAncestorsOnly(refId);
            if (!expanded.has(refId)) queue.push(refId);
          }
        }
      }

      subset = [];
      for (const id of needed) {
        const hdr = byId.get(id);
        if (!hdr) continue;
        subset.push(decodeWhole(hdr));
      }
    }

    const imagesMap = await this.readReferencedImagesMap(subset);
    const matOpts = {
      images: imagesMap,
      onUnresolvedBinding: () => {},
      onUnsupportedResource: () => {},
      onUnsupportedVariableExpression: () => {},
    };
    const state = materializeDocument(subset, blobs, matOpts);

    return {
      targetNodeId,
      state,
      subsetCount: subset.length,
      builtAt: Date.now(),
    };
  }

  async applyLiveEditsToMaterialized(screenId, entry) {
    if (this.edits.movedNodes.size === 0) return entry;
    const { leaving, arriving, localMoves } = this.edits.getMovesForScreen(screenId);
    if (!leaving.length && !arriving.length && !localMoves.length) return entry;

    const graph = entry.state.graph;
    const sources = entry.state.sources;
    const rootGid = sources.get(screenId) || screenId;

    const removeSourceSubtree = (sourceId) => {
      const gid = sources.get(sourceId);
      if (!gid || !graph.getNode(gid)) return;
      for (const sid of collectSubtreeSourceIds(graph, gid)) {
        sources.delete(sid);
      }
      graph.deleteNode(gid);
    };

    for (const m of leaving) {
      removeSourceSubtree(m.nodeId);
    }

    const rawCache = new Map();
    const combinedTargetMoves = [...arriving, ...localMoves].sort((a, b) => a.order - b.order);

    for (const m of combinedTargetMoves) {
      let gid = sources.get(m.nodeId);
      const dstParentGid = sources.get(m.targetParentId) || rootGid;
      if (!dstParentGid || !graph.getNode(dstParentGid)) continue;

      if (!gid && m.originScreenId !== screenId) {
        let raw = rawCache.get(m.originScreenId);
        if (!raw) {
          raw = await this.materializeRawCopy(m.originScreenId);
          rawCache.set(m.originScreenId, raw);
        }
        const srcRootGid = raw.state.sources.get(m.nodeId) || m.nodeId;
        if (raw.state.graph.getNode(srcRootGid)) {
          const { root, graftedSourceIds } = graftSubtreeToGraph(
            raw.state.graph,
            srcRootGid,
            graph,
            dstParentGid,
            sources,
            { x: m.x, y: m.y }
          );
          gid = root?.id || null;
          entry.subsetCount += graftedSourceIds.length;
          // Prune any grafted descendant that was subsequently moved away to another screen or handled earlier
          for (const gSid of graftedSourceIds) {
            if (gSid === m.nodeId) continue;
            const descMove = this.edits.movedNodes.get(gSid);
            if (descMove && (descMove.targetScreenId !== screenId || descMove.order < m.order)) {
              removeSourceSubtree(gSid);
            }
          }
          continue;
        }
      }

      if (!gid) continue;
      const node = graph.getNode(gid);
      if (!node || gid === dstParentGid || graph.isDescendant(dstParentGid, gid)) continue;

      if (node.parentId !== dstParentGid) {
        const oldParent = node.parentId ? graph.getNode(node.parentId) : null;
        if (oldParent) {
          oldParent.childIds = oldParent.childIds.filter((cid) => cid !== gid);
        }
        const newParent = graph.getNode(dstParentGid);
        if (newParent && !newParent.childIds.includes(gid)) {
          newParent.childIds.push(gid);
        }
        node.parentId = dstParentGid;
      }
      graph.updateNode(gid, { x: m.x, y: m.y });
    }

    graph.clearAbsPosCache();
    return entry;
  }

  /**
   * Collect minimal Kiwi NodeChange dependency closure (plus any live edits) and materialize a fresh SceneGraph.
   * Returned object holds no closure references to raw blobs once consumed.
   */
  async materializeFreshCopy(targetNodeId) {
    const createdScreen = this.edits.createdScreens.get(targetNodeId);
    if (createdScreen) {
      const graph = new SceneGraph();
      const [page] = graph.getPages();
      const screenNode = graph.createNodeWithId(createdScreen.id, 'FRAME', page.id, {
        name: createdScreen.name,
        x: createdScreen.x,
        y: createdScreen.y,
        width: createdScreen.width,
        height: createdScreen.height,
        fills: structuredClone(createdScreen.fills),
        strokes: structuredClone(createdScreen.strokes),
        clipsContent: true,
      });
      const sources = new Map([
        [page.id, page.id],
        [createdScreen.id, screenNode.id],
      ]);
      const result = {
        targetNodeId,
        state: { graph, sources },
        subsetCount: 1,
        builtAt: Date.now(),
      };
      return this.applyLiveEditsToMaterialized(targetNodeId, result);
    }

    const result = await this.materializeRawCopy(targetNodeId);
    if (this.screenIdSet.has(targetNodeId)) {
      await this.applyLiveEditsToMaterialized(targetNodeId, result);
    }
    return result;
  }

  /**
   * Cached pristine materialized SceneGraph (unmutated by Yoga rendering).
   */
  async materializeTarget(targetNodeId) {
    if (this.materializedLru.has(targetNodeId)) {
      const cached = this.materializedLru.get(targetNodeId);
      this.materializedLru.delete(targetNodeId);
      this.materializedLru.set(targetNodeId, cached);
      return cached;
    }

    const entry = await this.materializeFreshCopy(targetNodeId);

    if (this.materializedLru.size >= MAX_MATERIALIZED_LRU) {
      const oldestKey = this.materializedLru.keys().next().value;
      this.materializedLru.delete(oldestKey);
    }
    this.materializedLru.set(targetNodeId, entry);
    return entry;
  }

  /**
   * Ensure the enclosing screen for nodeId is materialized, falling back to nodeId itself.
   */
  async ensureContextForNode(nodeId) {
    const loc = await this.resolveLocationForNode(nodeId);
    const screenId = loc.screenId || nodeId;
    const entry = await this.materializeTarget(screenId);
    let graphNodeId = entry.state.sources.get(nodeId);
    if (!graphNodeId && screenId !== nodeId) {
      const directEntry = await this.materializeTarget(nodeId);
      graphNodeId = directEntry.state.sources.get(nodeId) || nodeId;
      return {
        entry: directEntry,
        screenId: nodeId,
        graphNodeId,
        rootGraphId: directEntry.state.sources.get(nodeId) || nodeId,
      };
    }
    return {
      entry,
      screenId,
      graphNodeId: graphNodeId || nodeId,
      rootGraphId: entry.state.sources.get(screenId) || screenId,
    };
  }

  /**
   * Build calibrated interactive hit-box list from pristine Figma bounds BEFORE Yoga mutation,
   * clipping descendants properly to enclosing `clipsContent` containers and root screen edges.
   */
  buildScreenHitBoxes(graph, rootGraphId) {
    const rootNode = graph.getNode(rootGraphId);
    if (!rootNode) return [];
    const rootAbs = graph.getAbsoluteBounds(rootGraphId);
    const rootW = Math.max(0, Math.round(rootNode.width * 100) / 100);
    const rootH = Math.max(0, Math.round(rootNode.height * 100) / 100);
    const rootClip = rootW > 0 && rootH > 0 ? { x0: 0, y0: 0, x1: rootW, y1: rootH } : null;
    const boxes = [];

    const walk = (graphId, depth = 0, clip = rootClip) => {
      const n = graph.getNode(graphId);
      if (!n || n.visible === false || depth > 30) return;

      const abs = graph.getAbsoluteBounds(graphId);
      let rx = abs.x - rootAbs.x;
      let ry = abs.y - rootAbs.y;
      let rw = abs.width;
      let rh = abs.height;

      // Prevent 0-size rotated hairlines from producing huge axis-aligned bounds
      if ((n.width === 0 || n.height === 0) && n.rotation) {
        rw = Math.max(2, rw);
        rh = Math.max(2, rh);
      }

      if (clip) {
        const cx0 = Math.max(rx, clip.x0);
        const cy0 = Math.max(ry, clip.y0);
        const cx1 = Math.min(rx + rw, clip.x1);
        const cy1 = Math.min(ry + rh, clip.y1);
        if (cx1 <= cx0 || cy1 <= cy0) return;
        // Clip box visually onto ancestor bounds unless root itself
        if (depth > 0) {
          rx = cx0;
          ry = cy0;
          rw = cx1 - cx0;
          rh = cy1 - cy0;
        }
      }

      const w = Math.round(rw * 100) / 100;
      const h = Math.round(rh * 100) / 100;
      if (w > 0 && h > 0) {
        boxes.push({
          id: sourceIdOf(graph, graphId),
          gid: graphId,
          pid: n.parentId ? sourceIdOf(graph, n.parentId) : null,
          name: n.name,
          type: n.type,
          depth,
          x: Math.round(rx * 100) / 100,
          y: Math.round(ry * 100) / 100,
          w,
          h,
          txt: n.type === 'TEXT' ? (n.text || '').slice(0, 100) : undefined,
        });
      }

      let nextClip = clip;
      if (n.clipsContent && w > 0 && h > 0) {
        const nodeClip = { x0: rx, y0: ry, x1: rx + rw, y1: ry + rh };
        nextClip = clip
          ? {
              x0: Math.max(clip.x0, nodeClip.x0),
              y0: Math.max(clip.y0, nodeClip.y0),
              x1: Math.min(clip.x1, nodeClip.x1),
              y1: Math.min(clip.y1, nodeClip.y1),
            }
          : nodeClip;
      }

      for (const cid of n.childIds || []) {
        walk(cid, depth + 1, nextClip);
      }
    };

    walk(rootGraphId, 0, rootClip);
    return boxes;
  }

  /**
   * Render PNG preview + calibrated interactive hit-box map for a screen/frame, cached to disk
   * (or in-memory when live-edited so the immutable `.fig` disk cache stays untouched).
   */
  async getScreenBundle(screenId, { scale = 1, force = false } = {}) {
    const normScale = Math.max(0.1, Math.min(8, Math.round((Number(scale) || 1) * 100) / 100));
    const editVer = this.edits.getScreenEditVersion(screenId);
    const hasEdits = this.edits.hasScreenEdits(screenId);
    const key = `${screenId}@v${editVer}@${normScale}`;

    if (!force && this.renderInFlight.has(key)) {
      return this.renderInFlight.get(key);
    }

    const run = (async () => {
      if (hasEdits) {
        const memCached = !force ? this.editRenderCache.get(key) : null;
        if (memCached) {
          return {
            ...memCached.detail,
            pngPath: null,
            pngBuffer: Buffer.from(memCached.pngBytes),
            scale: normScale,
            editVersion: editVer,
            fromCache: true,
          };
        }

        const entry = await this.materializeTarget(screenId);
        const graphNodeId = entry.state.sources.get(screenId) || screenId;
        const pristineGraph = entry.state.graph;
        const node = pristineGraph.getNode(graphNodeId);
        if (!node) throw new Error(`Screen "${screenId}" did not materialize into SceneGraph.`);

        const hitBoxes = this.buildScreenHitBoxes(pristineGraph, graphNodeId);

        const renderEntry = await this.materializeFreshCopy(screenId);
        const rGraphNodeId = renderEntry.state.sources.get(screenId) || screenId;
        const rPageId = renderEntry.state.graph.pageOf(rGraphNodeId);
        await this.prepareRenderGraphWithFonts(renderEntry.state.graph, rGraphNodeId);
        const pngBytes = await headlessRenderNodes(renderEntry.state.graph, rPageId, [rGraphNodeId], {
          format: 'PNG',
          scale: normScale,
        });
        if (!pngBytes || pngBytes.byteLength === 0) {
          throw new Error(`CanvasKit returned empty PNG for "${screenId}".`);
        }

        const detail = {
          hitBoxVersion: 2,
          screenId,
          name: node.name,
          type: node.type,
          width: Math.round(node.width * 100) / 100,
          height: Math.round(node.height * 100) / 100,
          subsetNodes: entry.subsetCount,
          hitBoxes,
          editVersion: editVer,
          generatedAt: new Date().toISOString(),
        };

        if (this.editRenderCache.size >= 24) {
          const oldest = this.editRenderCache.keys().next().value;
          this.editRenderCache.delete(oldest);
        }
        this.editRenderCache.set(key, { detail, pngBytes });

        return {
          ...detail,
          pngPath: null,
          pngBuffer: Buffer.from(pngBytes),
          scale: normScale,
          fromCache: false,
        };
      }

      const renderPath = this.cachePaths ? getRenderCachePath(this.cachePaths, screenId, normScale) : null;
      const detailPath = this.cachePaths ? getScreenDetailCachePath(this.cachePaths, screenId) : null;

      if (!force && renderPath && detailPath && fs.existsSync(renderPath) && fs.existsSync(detailPath)) {
        const detail = await readJsonIfExists(detailPath);
        if (detail && Array.isArray(detail.hitBoxes) && detail.hitBoxVersion === 2) {
          return {
            ...detail,
            pngPath: renderPath,
            scale: normScale,
            editVersion: 0,
            fromCache: true,
          };
        }
      }

      const entry = await this.materializeTarget(screenId);
      const graphNodeId = entry.state.sources.get(screenId) || screenId;
      const pristineGraph = entry.state.graph;
      const node = pristineGraph.getNode(graphNodeId);
      if (!node) throw new Error(`Screen "${screenId}" did not materialize into SceneGraph.`);

      // Compute clipped hitBoxes BEFORE CanvasKit / Yoga mutates node bounds
      const hitBoxes = this.buildScreenHitBoxes(pristineGraph, graphNodeId);

      // Render on a separate isolated SceneGraph so entry.state stays pristine for inspection
      let pngBytes;
      if (renderPath && !force && fs.existsSync(renderPath)) {
        pngBytes = await fsp.readFile(renderPath);
      } else {
        // Evict temporary extract copy cleanly right after CanvasKit finishes
        const renderEntry = await this.materializeFreshCopy(screenId);
        const rGraphNodeId = renderEntry.state.sources.get(screenId) || screenId;
        const rPageId = renderEntry.state.graph.pageOf(rGraphNodeId);
        await this.prepareRenderGraphWithFonts(renderEntry.state.graph, rGraphNodeId);
        pngBytes = await headlessRenderNodes(renderEntry.state.graph, rPageId, [rGraphNodeId], {
          format: 'PNG',
          scale: normScale,
        });
        if (!pngBytes || pngBytes.byteLength === 0) {
          throw new Error(`CanvasKit returned empty PNG for "${screenId}".`);
        }
        if (renderPath) {
          await fsp.mkdir(path.dirname(renderPath), { recursive: true });
          await fsp.writeFile(renderPath, pngBytes);
        }
      }

      const detail = {
        hitBoxVersion: 2,
        screenId,
        name: node.name,
        type: node.type,
        width: Math.round(node.width * 100) / 100,
        height: Math.round(node.height * 100) / 100,
        subsetNodes: entry.subsetCount,
        hitBoxes,
        editVersion: 0,
        generatedAt: new Date().toISOString(),
      };

      if (detailPath) {
        await writeJsonAtomic(detailPath, detail);
      }

      return {
        ...detail,
        pngPath: renderPath,
        pngBuffer: renderPath ? null : Buffer.from(pngBytes),
        scale: normScale,
        fromCache: false,
      };
    })().finally(() => {
      this.renderInFlight.delete(key);
    });

    this.renderInFlight.set(key, run);
    return run;
  }

  /**
   * Render a crisp high-DPI viewport crop of a screen at arbitrary zoom (e.g. 400%-1600%)
   * without exceeding CanvasKit's 8192x8192 surface limit.
   */
  async getScreenRegionRender(screenId, { rx0 = 0, ry0 = 0, rx1 = 0, ry1 = 0, scale = 4 } = {}) {
    if (!screenId) throw new Error('screenId is required');
    const renderEntry = await this.materializeFreshCopy(screenId);
    const renderGraph = renderEntry.state.graph;
    const rGraphNodeId = renderEntry.state.sources.get(screenId) || screenId;
    const rNode = renderGraph.getNode(rGraphNodeId);
    if (!rNode) throw new Error(`Screen "${screenId}" not found.`);
    const rPageId = renderGraph.pageOf(rGraphNodeId);

    const bounds = exportBounds(renderGraph, [rGraphNodeId]) || {
      minX: 0,
      minY: 0,
      maxX: Math.max(1, rNode.width),
      maxY: Math.max(1, rNode.height),
    };
    const bw = Math.max(1, bounds.maxX - bounds.minX);
    const bh = Math.max(1, bounds.maxY - bounds.minY);
    const tileW = Math.max(1, rNode.width);
    const tileH = Math.max(1, rNode.height);

    const cRx0 = Math.max(0, Math.min(tileW, Number(rx0) || 0));
    const cRy0 = Math.max(0, Math.min(tileH, Number(ry0) || 0));
    const cRx1 = Math.max(cRx0 + 1, Math.min(tileW, Number(rx1) || tileW));
    const cRy1 = Math.max(cRy0 + 1, Math.min(tileH, Number(ry1) || tileH));

    const worldMinX = bounds.minX + (cRx0 / tileW) * bw;
    const worldMinY = bounds.minY + (cRy0 / tileH) * bh;
    const worldMaxX = bounds.minX + (cRx1 / tileW) * bw;
    const worldMaxY = bounds.minY + (cRy1 / tileH) * bh;
    const regionW = Math.max(1, worldMaxX - worldMinX);
    const regionH = Math.max(1, worldMaxY - worldMinY);

    let effScale = Math.max(1, Math.min(16, Number(scale) || 4));
    const maxAllowedByArea = Math.sqrt(16_000_000 / (regionW * regionH));
    const maxAllowedBySide = 4096 / Math.max(regionW, regionH);
    effScale = Math.max(1, Math.min(effScale, maxAllowedByArea, maxAllowedBySide));

    const pixelW = Math.max(1, Math.round(regionW * effScale));
    const pixelH = Math.max(1, Math.round(regionH * effScale));

    const rPage = renderGraph.getNode(rPageId);
    if (rPage) {
      if (rNode.parentId !== rPageId) {
        const abs = renderGraph.getAbsoluteBounds(rGraphNodeId);
        const oldParent = rNode.parentId ? renderGraph.getNode(rNode.parentId) : null;
        if (oldParent) oldParent.childIds = oldParent.childIds.filter((c) => c !== rGraphNodeId);
        rNode.parentId = rPageId;
        rNode.x = abs.x;
        rNode.y = abs.y;
      }
      rPage.childIds = [rGraphNodeId];
      renderGraph.clearAbsPosCache();
    }

    await this.prepareRenderGraphWithFonts(renderGraph, rGraphNodeId);

    const pngBytes = await withHeadlessExport(async (renderer, ck) => {
      await renderer.prepareForExport(renderGraph, rPageId, [rGraphNodeId]);
      const pixels = ck.Malloc(Uint8Array, pixelW * pixelH * 4);
      const surface = ck.MakeRasterDirectSurface(
        {
          alphaType: ck.AlphaType.Premul,
          colorType: ck.ColorType.RGBA_8888,
          colorSpace: ck.ColorSpace.SRGB,
          width: pixelW,
          height: pixelH,
        },
        pixels,
        pixelW * 4
      );
      if (!surface) {
        ck.Free(pixels);
        return null;
      }
      try {
        const canvas = surface.getCanvas();
        canvas.clear(ck.TRANSPARENT);
        canvas.scale(effScale, effScale);
        canvas.translate(-worldMinX, -worldMinY);
        renderer.renderSceneToCanvas(canvas, renderGraph, rPageId);
        surface.flush();
        const image = surface.makeImageSnapshot();
        const encoded = image.encodeToBytes(ck.ImageFormat.PNG, 100);
        image.delete();
        return encoded ? new Uint8Array(encoded) : null;
      } finally {
        surface.dispose();
        ck.Free(pixels);
      }
    });

    if (!pngBytes || pngBytes.byteLength === 0) {
      throw new Error(`CanvasKit returned empty region PNG for "${screenId}".`);
    }

    return {
      screenId,
      rx0: cRx0,
      ry0: cRy0,
      rx1: cRx1,
      ry1: cRy1,
      scale: effScale,
      editVersion: this.edits.getScreenEditVersion(screenId),
      mimeType: 'image/png',
      base64: Buffer.from(pngBytes).toString('base64'),
    };
  }

  invalidateScreens(screenIds = []) {
    for (const sid of screenIds) {
      if (!sid) continue;
      this.materializedLru.delete(sid);
      for (const k of this.editRenderCache.keys()) {
        if (k.startsWith(`${sid}@`)) this.editRenderCache.delete(k);
      }
    }
  }

  /**
   * Draw / create a new editable Screen (FRAME) on the active page.
   */
  async createScreen({ pageId = null, name = null, x = 0, y = 0, width = 390, height = 844 } = {}) {
    if (!this.summary) throw new Error('No document is currently loaded.');
    const targetPageId = pageId || this.activePageId || this.summary.pages[0]?.id;
    const page = this.summary.pages.find((p) => p.id === targetPageId);
    if (!page) throw new Error(`Page "${targetPageId}" not found.`);

    const screen = this.edits.createScreen({
      pageId: page.id,
      pageName: page.name,
      name,
      x,
      y,
      width,
      height,
    });
    this.rebuildScreenLookup();
    const selection = await this.selectNodes({ nodeIds: [screen.id], screenId: screen.id, pageId: page.id });
    return {
      screen,
      pageCanvas: this.getPageCanvasData({ pageId: page.id }),
      selection,
      canUndo: this.edits.canUndo(),
      canRedo: this.edits.canRedo(),
    };
  }

  /**
   * Move and/or reparent a component node inside the same screen or across screens/containers.
   */
  async moveNode({ nodeId, targetParentId = null, targetScreenId = null, x = 0, y = 0 } = {}) {
    if (!this.summary) throw new Error('No document is currently loaded.');
    if (!nodeId) throw new Error('nodeId is required.');

    const loc = await this.resolveLocationForNode(nodeId);
    const fromScreenId = loc.screenId || nodeId;
    if (this.screenIdSet.has(nodeId)) {
      throw new Error('Top-level screens cannot be reparented into another screen; drag a child component instead.');
    }

    const fromEntry = await this.materializeTarget(fromScreenId);
    const fromGid = fromEntry.state.sources.get(nodeId) || nodeId;
    const fromNode = fromEntry.state.graph.getNode(fromGid);
    if (!fromNode) throw new Error(`Node "${nodeId}" could not be found in "${fromScreenId}".`);

    const resolvedTargetScreenId = targetScreenId || (targetParentId ? (await this.resolveLocationForNode(targetParentId)).screenId : fromScreenId);
    const resolvedTargetParentId = targetParentId || resolvedTargetScreenId;
    if (resolvedTargetParentId === nodeId) {
      throw new Error('Cannot drop a component into itself.');
    }

    const subtreeIds = collectSubtreeSourceIds(fromEntry.state.graph, fromGid);
    if (subtreeIds.includes(resolvedTargetParentId)) {
      throw new Error('Cannot drop a component into one of its own descendants.');
    }

    const existingMove = this.edits.movedNodes.get(nodeId);
    let originScreenId = existingMove?.originScreenId || null;
    if (!originScreenId) {
      const archiveLoc = await this.resolveArchiveLocationForNode(nodeId);
      originScreenId = archiveLoc.screenId || fromScreenId;
    }

    const { affectedScreenIds } = this.edits.recordMove({
      nodeId,
      originScreenId,
      fromScreenId,
      targetScreenId: resolvedTargetScreenId,
      targetParentId: resolvedTargetParentId,
      x,
      y,
      subtreeIds,
      label: fromScreenId === resolvedTargetScreenId ? `Move ${fromNode.name}` : `Move ${fromNode.name} across screens`,
    });

    this.invalidateScreens(affectedScreenIds);
    const selection = await this.selectNodes({
      nodeIds: [nodeId],
      screenId: resolvedTargetScreenId,
      pageId: this.screenMetaById.get(resolvedTargetScreenId)?.pageId || this.activePageId,
    });

    return {
      moved: true,
      nodeId,
      fromScreenId,
      targetScreenId: resolvedTargetScreenId,
      targetParentId: resolvedTargetParentId,
      x: Math.round(Number(x) * 100) / 100,
      y: Math.round(Number(y) * 100) / 100,
      affectedScreenIds,
      pageCanvas: this.getPageCanvasData({ pageId: this.activePageId }),
      selection,
      canUndo: this.edits.canUndo(),
      canRedo: this.edits.canRedo(),
    };
  }

  pruneStaleSelectionAfterEdit() {
    if (this.selectedScreenId && !this.screenMetaById.has(this.selectedScreenId)) {
      let fallback = null;
      for (const s of this.screenMetaById.values()) {
        if (!fallback) fallback = s;
        if (s.pageId === this.activePageId) {
          fallback = s;
          break;
        }
      }
      this.selectedScreenId = fallback?.id || null;
    }
    this.selectedNodeIds = (this.selectedNodeIds || []).filter((id) => {
      if (String(id).startsWith('figlens:screen:')) {
        return this.screenMetaById.has(id);
      }
      return true;
    });
    if (this.selectedNodeIds.length === 0 && this.selectedScreenId) {
      this.selectedNodeIds = [this.selectedScreenId];
    }
  }

  async undoEdit() {
    if (!this.summary) throw new Error('No document is currently loaded.');
    const res = this.edits.undo();
    if (!res) return { changed: false, canUndo: false, canRedo: this.edits.canRedo() };
    this.rebuildScreenLookup();
    this.pruneStaleSelectionAfterEdit();
    this.invalidateScreens(res.affectedScreenIds);
    return {
      changed: true,
      label: res.label,
      affectedScreenIds: res.affectedScreenIds,
      pageCanvas: this.getPageCanvasData({ pageId: this.activePageId }),
      selection: this.getSelectionSummary(),
      canUndo: this.edits.canUndo(),
      canRedo: this.edits.canRedo(),
    };
  }

  async redoEdit() {
    if (!this.summary) throw new Error('No document is currently loaded.');
    const res = this.edits.redo();
    if (!res) return { changed: false, canUndo: this.edits.canUndo(), canRedo: false };
    this.rebuildScreenLookup();
    this.pruneStaleSelectionAfterEdit();
    this.invalidateScreens(res.affectedScreenIds);
    return {
      changed: true,
      label: res.label,
      affectedScreenIds: res.affectedScreenIds,
      pageCanvas: this.getPageCanvasData({ pageId: this.activePageId }),
      selection: this.getSelectionSummary(),
      canUndo: this.edits.canUndo(),
      canRedo: this.edits.canRedo(),
    };
  }

  /**
   * Update active UI/MCP selection state cleanly (supports single or multi-select).
   */
  async selectNodes({ nodeIds = [], screenId = null, pageId = null } = {}) {
    if (!this.summary) throw new Error('No document is currently loaded.');
    const rawIds = Array.isArray(nodeIds) ? nodeIds.filter(Boolean) : [];
    const touchesEdits =
      (screenId && this.edits.hasScreenEdits(screenId)) ||
      rawIds.some((id) => this.edits.createdScreens.has(id) || this.edits.nodeScreenOverride.has(id) || this.edits.hasScreenEdits(id));

    if (this.useRust && !touchesEdits) {
      const res = await this.rust.call('resolve_nodes', {
        nodeIds: rawIds,
        screenId: screenId || null,
        pageId: pageId || this.activePageId || null,
      });
      this.activePageId = res.pageId || pageId || this.activePageId;
      this.selectedScreenId = res.screenId || screenId || null;
      this.selectedNodeIds = res.selectedNodeIds || [];
      this.selectedNodesBrief = res.selectedNodes || [];
      return this.getSelectionSummary();
    }

    if (touchesEdits) {
      const primary = rawIds[0] || screenId || null;
      if (primary) {
        const loc = await this.resolveLocationForNode(primary);
        const resolvedScreenId = screenId && this.screenMetaById.has(screenId) ? screenId : loc.screenId;
        const resolvedPageId = pageId || this.screenMetaById.get(resolvedScreenId)?.pageId || loc.pageId || this.activePageId;
        this.activePageId = resolvedPageId;
        this.selectedScreenId = resolvedScreenId;
        this.selectedNodeIds = rawIds.length > 0 ? rawIds : [resolvedScreenId];
      } else if (pageId) {
        this.activePageId = pageId;
      }

      const briefs = [];
      for (const id of this.selectedNodeIds) {
        try {
          const { entry, graphNodeId } = await this.ensureContextForNode(id);
          const n = entry.state.graph.getNode(graphNodeId);
          if (!n) continue;
          briefs.push({
            id: sourceIdOf(entry.state.graph, graphNodeId),
            name: n.name,
            type: n.type,
            width: Math.round(n.width * 100) / 100,
            height: Math.round(n.height * 100) / 100,
            x: Math.round(n.x * 100) / 100,
            y: Math.round(n.y * 100) / 100,
            text: n.type === 'TEXT' ? (n.text || '').slice(0, 140) : undefined,
            breadcrumbs: this.buildGraphBreadcrumbs(entry.state.graph, graphNodeId),
          });
        } catch {
          // Skip unresolvable
        }
      }
      this.selectedNodesBrief = briefs;
      return this.getSelectionSummary();
    }

    const ids = rawIds.filter((id) => Boolean(this.nodesById[id]));
    const primaryId = ids[0] || screenId || null;

    if (primaryId) {
      const resolvedScreenId = screenId && this.nodesById[screenId] ? screenId : this.findEnclosingScreen(primaryId);
      const resolvedPageId = pageId || this.findPageForNode(resolvedScreenId) || this.activePageId;
      this.activePageId = resolvedPageId;
      this.selectedScreenId = resolvedScreenId;
      this.selectedNodeIds = ids.length > 0 ? ids : [resolvedScreenId];
    } else if (pageId) {
      this.activePageId = pageId;
    }

    this.selectedNodesBrief = this.selectedNodeIds
      .map((id) => {
        const n = this.nodesById[id];
        if (!n) return null;
        return {
          id: n.id,
          name: n.name,
          type: n.type,
          width: n.w,
          height: n.h,
          x: n.x,
          y: n.y,
          text: n.txt || undefined,
          breadcrumbs: this.getNodeBreadcrumbs(n.id),
        };
      })
      .filter(Boolean);

    return this.getSelectionSummary();
  }

  getSelectionSummary() {
    const page = this.summary?.pages?.find((p) => p.id === this.activePageId) || null;
    const screenNode = this.selectedScreenId
      ? this.screenMetaById.get(this.selectedScreenId) || this.nodesById[this.selectedScreenId]
      : null;

    return {
      filePath: this.filePath,
      fileName: this.meta?.fileName || null,
      docKey: this.docKey,
      page: page ? { id: page.id, name: page.name } : null,
      screen: screenNode
        ? {
            id: screenNode.id,
            name: screenNode.name,
            type: screenNode.type,
            width: screenNode.width ?? screenNode.w,
            height: screenNode.height ?? screenNode.h,
          }
        : null,
      selectedNodeIds: [...this.selectedNodeIds],
      selectedNodes: [...this.selectedNodesBrief],
    };
  }

  async getNodeContext(nodeId, { includeJsx = true, includeTokens = true, includeMetadata = false, maxJsxChars = 60000 } = {}) {
    const { entry, screenId, graphNodeId } = await this.ensureContextForNode(nodeId);
    const graph = entry.state.graph;
    const assetBuilder = (hash) => this.buildAssetUrl(hash);

    const inspected = inspectSceneNode(graph, graphNodeId, assetBuilder);
    if (!inspected) throw new Error(`Could not inspect materialized node "${nodeId}".`);

    const ccConfig = await this.loadCodeConnectConfig();
    const codeConnect = this.matchCodeConnect(ccConfig, inspected);

    const payload = {
      fileName: this.meta?.fileName || null,
      docKey: this.docKey,
      pageId: (await this.resolveLocationForNode(screenId)).pageId,
      screenId,
      breadcrumbs: await this.getNodeBreadcrumbsAsync(nodeId),
      node: inspected,
      ...(codeConnect ? { codeConnect } : {}),
    };

    if (includeJsx) {
      let jsx = sceneNodeToJSX(graphNodeId, graph);
      let truncated = false;
      if (maxJsxChars > 0 && jsx.length > maxJsxChars) {
        jsx = `${jsx.slice(0, maxJsxChars)}\n{/* [FigLens truncated at ${maxJsxChars} chars of ${jsx.length}. Select a nested child node for focused JSX.] */}`;
        truncated = true;
      }
      payload.jsx = jsx;
      payload.jsxTruncated = truncated;
    }

    if (includeTokens) {
      payload.tokens = collectSubtreeTokens(graph, graphNodeId, assetBuilder);
    }

    if (includeMetadata) {
      payload.metadataXml = buildNodeMetadataXml(graph, graphNodeId, 4);
    }

    return payload;
  }

  /**
   * Build aggregated inspection context for multiple marquee/Shift-selected nodes.
   */
  async getMultiNodeContext(nodeIds = [], options = {}) {
    const cleanIds = [...new Set((nodeIds || []).filter(Boolean))].slice(0, 20);
    if (cleanIds.length <= 1) {
      return this.getNodeContext(cleanIds[0], options);
    }

    const perBudget = Math.max(4000, Math.floor((options.maxJsxChars || 60000) / cleanIds.length));
    const contexts = [];
    for (const id of cleanIds) {
      try {
        contexts.push(
          await this.getNodeContext(id, {
            ...options,
            maxJsxChars: perBudget,
          })
        );
      } catch {
        // Skip unmaterializable item if partial failure
      }
    }
    if (contexts.length === 0) {
      throw new Error('Could not materialize any of the selected nodes.');
    }
    if (contexts.length === 1) {
      return contexts[0];
    }

    const primary = contexts[0];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const colorMap = new Map();
    const typoMap = new Map();
    const spacingSet = new Set();
    const radiiSet = new Set();
    const assetsMap = new Map();

    for (const c of contexts) {
      const a = c.node.bounds.absolute || c.node.bounds;
      minX = Math.min(minX, a.x);
      minY = Math.min(minY, a.y);
      maxX = Math.max(maxX, a.x + a.width);
      maxY = Math.max(maxY, a.y + a.height);
      for (const col of c.tokens?.colors || []) {
        colorMap.set(col.hex, (colorMap.get(col.hex) || 0) + col.count);
      }
      for (const sp of c.tokens?.spacing || []) spacingSet.add(sp);
      for (const rd of c.tokens?.radii || []) radiiSet.add(rd);
      for (const ty of c.tokens?.typography || []) {
        const k = `${ty.fontFamily}|${ty.fontSize}|${ty.fontWeight}`;
        const prev = typoMap.get(k);
        typoMap.set(k, prev ? { ...prev, count: prev.count + ty.count } : { ...ty });
      }
      for (const ast of c.node.assets || []) {
        if (ast.hash && !assetsMap.has(ast.hash)) assetsMap.set(ast.hash, ast);
      }
    }

    const jsxParts = contexts.map(
      (c, i) => `{/* [${i + 1}] ${c.node.name} (${c.node.id}) */}\n${c.jsx || ''}`
    );

    return {
      multiSelect: true,
      count: contexts.length,
      fileName: primary.fileName,
      docKey: primary.docKey,
      pageId: primary.pageId,
      screenId: primary.screenId,
      breadcrumbs: primary.breadcrumbs,
      node: {
        ...primary.node,
        name: `${contexts.length} Selected Elements`,
        bounds: {
          ...primary.node.bounds,
          width: Math.round((maxX - minX) * 100) / 100,
          height: Math.round((maxY - minY) * 100) / 100,
        },
        css: contexts.map((c) => `/* ${c.node.name} (${c.node.id}) */\n${c.node.css}`).join('\n\n'),
        assets: [...assetsMap.values()],
      },
      nodes: contexts.map((c) => ({
        id: c.node.id,
        name: c.node.name,
        type: c.node.type,
        bounds: c.node.bounds,
        screenId: c.screenId,
      })),
      jsx: `<>\n${jsxParts.join('\n\n')}\n</>`,
      tokens: {
        colors: [...colorMap.entries()].sort((a, b) => b[1] - a[1]).map(([hex, count]) => ({ hex, count })),
        spacing: [...spacingSet].sort((a, b) => a - b),
        radii: [...radiiSet].sort((a, b) => a - b),
        typography: [...typoMap.values()].sort((a, b) => b.count - a.count),
        variables: [],
      },
    };
  }

  async getNodeMetadata(nodeId, depth = 4) {
    const { entry, graphNodeId } = await this.ensureContextForNode(nodeId);
    return {
      nodeId,
      depth,
      xml: buildNodeMetadataXml(entry.state.graph, graphNodeId, depth),
    };
  }

  async getNodeJsx(nodeId, { depth = undefined } = {}) {
    const { entry, graphNodeId } = await this.ensureContextForNode(nodeId);
    const opts = typeof depth === 'number' ? { maxDepth: depth } : undefined;
    return {
      nodeId,
      jsx: sceneNodeToJSX(graphNodeId, entry.state.graph, opts),
    };
  }

  async getVariableDefs(nodeId = null) {
    const target = nodeId || this.selectedNodeIds[0] || this.selectedScreenId;
    if (!target) throw new Error('No node specified and nothing selected.');
    const { entry, graphNodeId } = await this.ensureContextForNode(target);
    const graph = entry.state.graph;
    const tokens = collectSubtreeTokens(graph, graphNodeId, (h) => this.buildAssetUrl(h));

    const allVariables = [];
    for (const v of graph.variables?.values?.() || []) {
      const c = graph.variableCollections?.get(v.collectionId);
      allVariables.push({
        id: v.id,
        name: v.name,
        type: v.type,
        collection: c?.name || null,
        valuesByMode: v.valuesByMode,
      });
    }

    return {
      nodeId: target,
      colors: tokens.colors,
      typography: tokens.typography,
      spacing: tokens.spacing,
      radii: tokens.radii,
      boundVariables: tokens.variables,
      documentVariablesCount: allVariables.length,
      documentVariables: allVariables.slice(0, 120),
    };
  }

  async getNodeScreenshot(nodeId = null, { scale = 1 } = {}) {
    const target = nodeId || this.selectedNodeIds[0] || this.selectedScreenId;
    if (!target) throw new Error('No node specified and nothing selected.');

    if (this.screenIdSet.has(target)) {
      const bundle = await this.getScreenBundle(target, { scale });
      const buf = bundle.pngBuffer || (await fsp.readFile(bundle.pngPath));
      return {
        nodeId: target,
        width: bundle.width,
        height: bundle.height,
        scale,
        base64: Buffer.from(buf).toString('base64'),
        pngPath: bundle.pngPath || null,
        mimeType: 'image/png',
      };
    }

    const { entry, screenId, graphNodeId } = await this.ensureContextForNode(target);
    const node = entry.state.graph.getNode(graphNodeId);
    if (!node) throw new Error(`Node "${target}" not found in SceneGraph.`);
    const renderEntry = await this.materializeFreshCopy(screenId);
    const rGraphNodeId = renderEntry.state.sources.get(target) || graphNodeId;
    const renderGraph = renderEntry.state.graph;
    const pageId = renderGraph.pageOf(rGraphNodeId);
    await this.prepareRenderGraphWithFonts(renderGraph, rGraphNodeId);
    const pngBytes = await headlessRenderNodes(renderGraph, pageId, [rGraphNodeId], {
      format: 'PNG',
      scale,
    });
    if (!pngBytes || pngBytes.byteLength === 0) {
      throw new Error(`CanvasKit could not render PNG for node "${target}".`);
    }

    return {
      nodeId: target,
      width: Math.round(node.width * 100) / 100,
      height: Math.round(node.height * 100) / 100,
      scale,
      base64: Buffer.from(pngBytes).toString('base64'),
      pngPath: null,
      mimeType: 'image/png',
    };
  }

  /**
   * Export crisp vector SVG markup for any node, icon, or screen.
   */
  async getNodeSvg(nodeId = null, { layerIds = true, xmlDeclaration = false } = {}) {
    const target = nodeId || this.selectedNodeIds[0] || this.selectedScreenId;
    if (!target) throw new Error('No node specified and nothing selected.');
    const { entry, graphNodeId } = await this.ensureContextForNode(target);
    const graph = entry.state.graph;
    const node = graph.getNode(graphNodeId);
    if (!node) throw new Error(`Node "${target}" not found in SceneGraph.`);
    const pageId = graph.pageOf(graphNodeId);
    const svg = renderNodesToSVG(graph, pageId, [graphNodeId], {
      layerIds,
      xmlDeclaration,
    });
    if (!svg) {
      throw new Error(`Could not export SVG for node "${target}".`);
    }
    return {
      nodeId: target,
      name: node.name,
      width: Math.round(node.width * 100) / 100,
      height: Math.round(node.height * 100) / 100,
      svg,
    };
  }

  /**
   * Export design tokens (JSON or CSS custom properties) for a node subtree + document variables.
   */
  async exportTokens({ nodeId = null, format = 'json' } = {}) {
    const defs = await this.getVariableDefs(nodeId);
    if (format !== 'css') {
      return { format: 'json', ...defs };
    }

    const lines = [':root {'];
    const slug = (s) =>
      String(s || 'token')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');

    for (const v of defs.boundVariables || []) {
      const firstModeVal = v.valuesByMode ? Object.values(v.valuesByMode)[0] : null;
      if (firstModeVal && typeof firstModeVal === 'object' && 'r' in firstModeVal) {
        const r = Math.round((firstModeVal.r ?? 0) * 255);
        const g = Math.round((firstModeVal.g ?? 0) * 255);
        const b = Math.round((firstModeVal.b ?? 0) * 255);
        const a = Number((firstModeVal.a ?? 1).toFixed(3));
        lines.push(`  --${slug(v.name)}: ${a >= 0.999 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a})`};`);
      } else if (typeof firstModeVal === 'number') {
        lines.push(`  --${slug(v.name)}: ${firstModeVal}px;`);
      }
    }

    defs.colors.forEach((c, idx) => {
      lines.push(`  --palette-${idx + 1}: ${c.hex};`);
    });
    defs.spacing.forEach((sp, idx) => {
      lines.push(`  --space-${idx + 1}: ${sp}px;`);
    });
    defs.radii.forEach((rd, idx) => {
      lines.push(`  --radius-${idx + 1}: ${rd}px;`);
    });
    lines.push('}');

    return {
      format: 'css',
      nodeId: defs.nodeId,
      css: lines.join('\n'),
      counts: {
        colors: defs.colors.length,
        spacing: defs.spacing.length,
        radii: defs.radii.length,
        typography: defs.typography.length,
        variables: defs.boundVariables.length,
      },
    };
  }

  /**
   * List image assets and SVG-exportable vector/icon nodes for a node/screen (or full document manifest).
   */
  async getAssets({ nodeId = null, includeBase64 = false } = {}) {
    if (!this.summary) throw new Error('No document is currently loaded.');
    const target = nodeId || this.selectedNodeIds[0] || this.selectedScreenId;

    const images = [];
    const vectors = [];

    if (target) {
      const { entry, graphNodeId } = await this.ensureContextForNode(target);
      const graph = entry.state.graph;
      const seenHashes = new Set();
      const VECTOR_TYPES = new Set(['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'POLYGON', 'LINE', 'ELLIPSE']);

      const walk = (gid, depth = 0) => {
        const n = graph.getNode(gid);
        if (!n || n.visible === false || depth > 30) return;

        for (const p of [...(n.fills || []), ...(n.strokes || [])]) {
          const hash = p?.imageHash;
          if (hash && !seenHashes.has(hash)) {
            seenHashes.add(hash);
            const meta = this.imagesManifest?.[hash] || {};
            images.push({
              hash,
              mime: meta.mime || 'image/png',
              byteLength: meta.byteLength || null,
              assetUrl: this.buildAssetUrl(hash),
              nodeId: sourceIdOf(graph, gid),
              nodeName: n.name,
            });
          }
        }

        if (VECTOR_TYPES.has(n.type) && vectors.length < 80) {
          vectors.push({
            id: sourceIdOf(graph, gid),
            name: n.name,
            type: n.type,
            width: Math.round(n.width * 100) / 100,
            height: Math.round(n.height * 100) / 100,
          });
        }

        for (const cid of n.childIds || []) walk(cid, depth + 1);
      };
      walk(graphNodeId);
    } else {
      for (const [hash, meta] of Object.entries(this.imagesManifest || {})) {
        images.push({
          hash,
          mime: meta.mime || 'image/png',
          byteLength: meta.byteLength || null,
          assetUrl: this.buildAssetUrl(hash),
        });
      }
    }

    if (includeBase64) {
      for (const img of images.slice(0, 12)) {
        const asset = await this.readAssetFile(this.docKey, img.hash);
        if (asset) {
          img.base64 = Buffer.from(asset.data).toString('base64');
        }
      }
    }

    return {
      nodeId: target || null,
      totalDocumentImages: Object.keys(this.imagesManifest || {}).length,
      imagesCount: images.length,
      images,
      vectorCandidatesCount: vectors.length,
      vectorCandidates: vectors,
    };
  }

  /**
   * Inspect font resolution status for a node/screen (local, web, saved glyph outlines, or fallback).
   */
  async getFontStatus(nodeId = null) {
    const target = nodeId || this.selectedNodeIds[0] || this.selectedScreenId;
    if (!target) throw new Error('No node specified and nothing selected.');
    const hostInfo = await this.ensureFontsReady();
    const { entry, graphNodeId } = await this.ensureContextForNode(target);
    const graph = entry.state.graph;

    try {
      await prepareGraphFonts(graph, [graphNodeId]);
    } catch {
      // Continue with status reporting
    }

    const uses = new DocumentFontUses(graph, [graphNodeId]);
    const status = uses.status(fontManager);

    let derivedGlyphTextNodes = 0;
    let totalTextNodes = 0;
    const walk = (gid) => {
      const n = graph.getNode(gid);
      if (!n) return;
      if (n.type === 'TEXT') {
        totalTextNodes += 1;
        if ((n.derivedTextGlyphs?.length ?? 0) > 0) derivedGlyphTextNodes += 1;
      }
      for (const cid of n.childIds || []) walk(cid);
    };
    walk(graphNodeId);

    return {
      nodeId: target,
      localFamiliesIndexed: hostInfo.localFamiliesCount,
      customFontDirs: hostInfo.customDirs,
      totalTextNodes,
      derivedGlyphTextNodes,
      faithful: status.faithful,
      faces: status.faces,
      issues: status.issues,
    };
  }

  async getHostFontCatalog() {
    await this.ensureFontsReady();
    return getHostFontCatalogSnapshot();
  }

  async getHostFontBytes({ family, style = 'Regular' } = {}) {
    if (!family) return null;
    await this.ensureFontsReady();
    const bytes = await readHostFontBytes(family, style);
    if (!bytes) return null;
    return {
      family,
      style,
      base64: Buffer.from(bytes).toString('base64'),
    };
  }

  /**
   * Return isolated, font-fallback-prepared SceneGraph payload + hitBoxes for direct
   * renderer-side WebGL2 CanvasKit rendering.
   */
  async getScreenScenePayload(screenId, { includeHitBoxes = true } = {}) {
    if (!screenId) throw new Error('screenId is required');
    const entry = await this.materializeFreshCopy(screenId);
    const renderGraph = entry.state.graph;
    const rGraphNodeId = entry.state.sources.get(screenId) || screenId;
    const rNode = renderGraph.getNode(rGraphNodeId);
    if (!rNode) throw new Error(`Screen "${screenId}" did not materialize into SceneGraph.`);
    const rPageId = renderGraph.pageOf(rGraphNodeId);

    const abs = renderGraph.getAbsoluteBounds(rGraphNodeId);
    const originX = abs.x;
    const originY = abs.y;
    const width = Math.round(rNode.width * 100) / 100;
    const height = Math.round(rNode.height * 100) / 100;

    const hitBoxes = includeHitBoxes ? this.buildScreenHitBoxes(renderGraph, rGraphNodeId) : [];

    // Detach nested section screen to page root at its exact page coordinates so SkiaRenderer draws cleanly
    const rPage = renderGraph.getNode(rPageId);
    if (rPage) {
      if (rNode.parentId !== rPageId) {
        const oldParent = rNode.parentId ? renderGraph.getNode(rNode.parentId) : null;
        if (oldParent) oldParent.childIds = oldParent.childIds.filter((c) => c !== rGraphNodeId);
        rNode.parentId = rPageId;
        rNode.x = originX;
        rNode.y = originY;
      }
      rPage.childIds = [rGraphNodeId];
      renderGraph.clearAbsPosCache();
    }

    await this.prepareRenderGraphWithFonts(renderGraph, rGraphNodeId);

    const encodeBinaryValue = (val) => {
      if (!val || typeof val !== 'object') return val;
      if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
        return { __figBin: 'u8', b64: Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('base64') };
      }
      if (val instanceof Float32Array) {
        return { __figBin: 'f32', b64: Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('base64') };
      }
      if (val instanceof ArrayBuffer) {
        return { __figBin: 'u8', b64: Buffer.from(val).toString('base64') };
      }
      if (Array.isArray(val)) {
        let changed = false;
        const mapped = val.map((item) => {
          const next = encodeBinaryValue(item);
          if (next !== item) changed = true;
          return next;
        });
        return changed ? mapped : val;
      }
      let out = null;
      for (const k of Object.keys(val)) {
        const orig = val[k];
        const next = encodeBinaryValue(orig);
        if (next !== orig) {
          if (!out) out = { ...val };
          out[k] = next;
        }
      }
      return out || val;
    };

    const scene = {
      rootId: renderGraph.rootId,
      nodes: [...renderGraph.nodes].map(([id, n]) => [id, encodeBinaryValue(n)]),
      images: [...renderGraph.images].map(([hash, bytes]) => [
        hash,
        Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
      ]),
      variables: [...renderGraph.variables],
      variableCollections: [...renderGraph.variableCollections],
      instanceIndex: [...renderGraph.instanceIndex].map(([id, ids]) => [id, [...ids]]),
      figKiwiVersion: renderGraph.figKiwiVersion,
      figSchemaDeflated: renderGraph.figSchemaDeflated
        ? Buffer.from(
            renderGraph.figSchemaDeflated.buffer,
            renderGraph.figSchemaDeflated.byteOffset,
            renderGraph.figSchemaDeflated.byteLength
          ).toString('base64')
        : null,
      documentColorSpace: renderGraph.documentColorSpace,
      documentKind: renderGraph.documentKind,
      enabledLibraries: [...renderGraph.enabledLibraries],
    };

    return {
      hitBoxVersion: 2,
      screenId,
      rootGraphId: rGraphNodeId,
      pageId: rPageId,
      name: rNode.name,
      type: rNode.type,
      originX,
      originY,
      width,
      height,
      subsetNodes: entry.subsetCount,
      editVersion: this.edits.getScreenEditVersion(screenId),
      hitBoxes,
      sources: [...entry.state.sources],
      scene,
    };
  }

  async readAssetFile(docKey, hash) {
    const safeDocKey = String(docKey || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const safeHash = String(hash || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeDocKey || !safeHash) return null;
    const paths = getDocCachePaths(safeDocKey, this.cacheRoot);
    const filePath = path.join(paths.imagesDir, safeHash);
    const manifest =
      safeDocKey === this.docKey ? this.imagesManifest : await readJsonIfExists(paths.imagesManifestPath);
    try {
      const data = await fsp.readFile(filePath);
      const mime = manifest?.[safeHash]?.mime || 'application/octet-stream';
      return { data, mime };
    } catch {
      return null;
    }
  }

  async readRenderFile(docKey, fileName) {
    const safeDocKey = String(docKey || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const safeFile = path.basename(String(fileName || ''));
    if (!safeDocKey || !safeFile.endsWith('.png')) return null;
    const paths = getDocCachePaths(safeDocKey, this.cacheRoot);
    const filePath = path.join(paths.rendersDir, safeFile);
    try {
      return await fsp.readFile(filePath);
    } catch {
      return null;
    }
  }
}
