import { FigDocumentService } from './fig-service.js';

const service = new FigDocumentService();

function send(msg) {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

const handlers = {
  async setAssetBaseUrl({ baseUrl }) {
    service.setAssetBaseUrl(baseUrl);
    return { ok: true };
  },

  async openFile({ filePath, keepSelectionIfSame = false }) {
    const res = await service.openFile(
      filePath,
      (progress) => {
        send({ type: 'event', event: 'progress', payload: progress });
      },
      { keepSelectionIfSame }
    );
    if (!res.unchanged) {
      send({ type: 'event', event: 'document-opened', payload: res });
    }
    return res;
  },

  async getStatus() {
    return service.getStatus();
  },

  async getRecentDocuments() {
    return service.getRecentDocuments();
  },

  async listPages(args) {
    return service.listPages(args);
  },

  async listScreens(args) {
    return service.listScreens(args);
  },

  async getPageTree(args) {
    return service.getPageTree(args);
  },

  async findNodes(args) {
    return service.findNodes(args);
  },

  async selectNodes(args) {
    const selection = await service.selectNodes(args);
    send({ type: 'event', event: 'selection-changed', payload: selection });
    return selection;
  },

  async getPageCanvasData(args) {
    return service.getPageCanvasData(args);
  },

  async getSelection() {
    return service.getSelectionSummary();
  },

  async getScreenBundle(args) {
    const result = await service.getScreenBundle(args.screenId, args);
    if (result.pngBuffer) {
      result.pngBase64 = result.pngBuffer.toString('base64');
      delete result.pngBuffer;
    }
    return result;
  },

  async getScreenRegionRender(args) {
    return service.getScreenRegionRender(args.screenId, args);
  },

  async getScreenScenePayload(args) {
    return service.getScreenScenePayload(args.screenId, args);
  },

  async getHostFontCatalog() {
    return service.getHostFontCatalog();
  },

  async getHostFontBytes(args) {
    return service.getHostFontBytes(args || {});
  },

  async createScreen(args) {
    const res = await service.createScreen(args);
    send({ type: 'event', event: 'document-edited', payload: { kind: 'createScreen', ...res } });
    send({ type: 'event', event: 'selection-changed', payload: res.selection });
    return res;
  },

  async moveNode(args) {
    const res = await service.moveNode(args);
    send({ type: 'event', event: 'document-edited', payload: { kind: 'moveNode', ...res } });
    send({ type: 'event', event: 'selection-changed', payload: res.selection });
    return res;
  },

  async undoEdit() {
    const res = await service.undoEdit();
    if (res.changed) {
      send({ type: 'event', event: 'document-edited', payload: { kind: 'undo', ...res } });
    }
    return res;
  },

  async redoEdit() {
    const res = await service.redoEdit();
    if (res.changed) {
      send({ type: 'event', event: 'document-edited', payload: { kind: 'redo', ...res } });
    }
    return res;
  },

  async getNodeContext(args) {
    return service.getNodeContext(args.nodeId, args);
  },

  async getMultiNodeContext(args) {
    return service.getMultiNodeContext(args.nodeIds, args);
  },

  async getNodeMetadata(args) {
    return service.getNodeMetadata(args.nodeId, args.depth);
  },

  async getNodeJsx(args) {
    return service.getNodeJsx(args.nodeId, args);
  },

  async getVariableDefs(args) {
    return service.getVariableDefs(args?.nodeId ?? null);
  },

  async getNodeScreenshot(args) {
    return service.getNodeScreenshot(args?.nodeId ?? null, args);
  },

  async getNodeSvg(args) {
    return service.getNodeSvg(args?.nodeId ?? null, args);
  },

  async exportTokens(args) {
    return service.exportTokens(args || {});
  },

  async getAssets(args) {
    return service.getAssets(args || {});
  },

  async getFontStatus(args) {
    return service.getFontStatus(args?.nodeId ?? null);
  },

  async readAssetFile({ docKey, hash }) {
    const asset = await service.readAssetFile(docKey, hash);
    if (!asset) return null;
    return {
      mime: asset.mime,
      base64: Buffer.from(asset.data).toString('base64'),
    };
  },

  async readRenderFile({ docKey, fileName }) {
    const bytes = await service.readRenderFile(docKey, fileName);
    if (!bytes) return null;
    return {
      mime: 'image/png',
      base64: Buffer.from(bytes).toString('base64'),
    };
  },

  async getMemoryUsage() {
    return service.getEngineMemory();
  },
};

process.on('SIGTERM', () => {
  service.shutdown();
  process.exit(0);
});

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object' || typeof msg.id === 'undefined') return;
  const { id, method, params } = msg;
  try {
    const fn = handlers[method];
    if (!fn) {
      send({ id, error: { message: `Unknown worker method: ${method}` } });
      return;
    }
    const result = await fn(params || {});
    send({ id, result });
  } catch (err) {
    send({
      id,
      error: {
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      },
    });
  }
});

process.on('uncaughtException', (err) => {
  send({ type: 'event', event: 'worker-error', payload: { message: err.message, stack: err.stack } });
});

process.on('unhandledRejection', (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  send({ type: 'event', event: 'worker-error', payload: { message: msg } });
});

send({ type: 'event', event: 'worker-ready', payload: { pid: process.pid } });
