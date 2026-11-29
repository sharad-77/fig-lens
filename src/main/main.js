import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, ipcMain } from 'electron';

import { startMcpHttpServer } from '../mcp/http-server.js';
import { runStdioMcpBridge } from '../mcp/stdio-entry.js';
import { getCacheRoot, writeJsonAtomic } from '../core/cache.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, '..', '..');
const RUNTIME_INFO_PATH = path.join(getCacheRoot(), 'runtime.json');

// Handle headless --mcp-stdio bridge BEFORE initializing Chromium/GUI
if (process.argv.includes('--mcp-stdio')) {
  const urlFlagIdx = process.argv.indexOf('--mcp-url');
  const targetUrl =
    urlFlagIdx !== -1 && process.argv[urlFlagIdx + 1]
      ? process.argv[urlFlagIdx + 1]
      : process.env.FIG_LENS_MCP_URL || null;
  await runStdioMcpBridge(targetUrl);
  process.exit(0);
}

app.setName('FigLens');

// Ensure AppImage portability on Ubuntu 24.04+ (userns restrictions), Wayland/X11 auto-detect, and Intel UHD Linux drivers
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-dev-shm-usage');
app.commandLine.appendSwitch('ozone-platform-hint', 'auto');

function extractCliFileArg(argv, cwd = process.cwd()) {
  for (const arg of argv.slice(1)) {
    if (!arg || arg.startsWith('-')) continue;
    const resolved = path.resolve(cwd || process.cwd(), arg);
    if (resolved === APP_ROOT) continue;
    const ext = path.extname(resolved).toLowerCase();
    if ((ext === '.fig' || ext === '.jam') && fs.existsSync(resolved)) {
      return resolved;
    }
    if (arg !== '.' && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      return resolved;
    }
  }
  return null;
}

class WorkerBridge {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.readyPromise = null;
  }

  start() {
    if (this.child) return this.readyPromise;
    const workerScript = path.join(APP_ROOT, 'src', 'core', 'fig-worker.js');
    let resolveReady;
    this.readyPromise = new Promise((resolve) => {
      resolveReady = resolve;
    });

    this.child = spawn(process.execPath, ['--max-old-space-size=6144', workerScript], {
      cwd: APP_ROOT,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    this.child.stdout?.on('data', (chunk) => {
      process.stdout.write(`[fig-worker] ${chunk}`);
    });
    this.child.stderr?.on('data', (chunk) => {
      process.stderr.write(`[fig-worker:err] ${chunk}`);
    });

    this.child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'event') {
        if (msg.event === 'worker-ready' && resolveReady) {
          resolveReady();
          resolveReady = null;
        }
        this.onEvent?.(msg.event, msg.payload);
        return;
      }

      if (typeof msg.id !== 'undefined') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || 'Worker error'));
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    this.child.on('exit', (code, signal) => {
      const err = new Error(`FigLens worker exited (code=${code}, signal=${signal})`);
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
      this.child = null;
      this.onEvent?.('worker-exit', { code, signal });
    });

    return this.readyPromise;
  }

  async call(method, params = {}) {
    if (!this.child) {
      await this.start();
    } else if (this.readyPromise) {
      await this.readyPromise;
    }

    return new Promise((resolve, reject) => {
      const id = this.nextId;
      this.nextId += 1;
      this.pending.set(id, { resolve, reject });
      this.child.send({ id, method, params });
    });
  }

  stop() {
    if (this.child) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // Ignore already exited worker
      }
      this.child = null;
    }
  }
}

let mainWindow = null;
let mcpServerInfo = null;
let openFileInFlight = null;

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

const workerBridge = new WorkerBridge((event, payload) => {
  sendToRenderer(`worker:${event}`, payload);
});

async function openFigDocument(filePath, { keepSelectionIfSame = false } = {}) {
  if (!filePath) return null;
  if (openFileInFlight) {
    return openFileInFlight;
  }
  openFileInFlight = (async () => {
    return workerBridge.call('openFile', { filePath, keepSelectionIfSame });
  })().finally(() => {
    openFileInFlight = null;
  });
  return openFileInFlight;
}

function buildMcpSetupConfigs() {
  const mcpUrl = mcpServerInfo?.mcpUrl || 'http://127.0.0.1:7600/mcp';
  const binPath = process.env.APPIMAGE || process.execPath;
  return {
    port: mcpServerInfo?.port || 7600,
    mcpUrl,
    healthUrl: mcpServerInfo?.healthUrl || 'http://127.0.0.1:7600/health',
    claudeCliCommand: `claude mcp add --transport http fig-lens ${mcpUrl}`,
    claudeJson: JSON.stringify(
      {
        mcpServers: {
          'fig-lens': {
            type: 'http',
            url: mcpUrl,
          },
        },
      },
      null,
      2
    ),
    stdioConfig: JSON.stringify(
      {
        mcpServers: {
          'fig-lens': {
            command: binPath,
            args: ['--mcp-stdio'],
          },
        },
      },
      null,
      2
    ),
  };
}

function createMainWindow() {
  const iconPath = path.join(APP_ROOT, 'resources', 'icons', 'fig-lens.png');
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1024,
    minHeight: 680,
    title: 'FigLens — Focused Figma Inspector & MCP Bridge',
    backgroundColor: '#0e1116',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 3) {
      console.error(`[renderer:error] ${message} (${sourceId}:${line})`);
    }
  });
  mainWindow.loadFile(path.join(APP_ROOT, 'src', 'renderer', 'index.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers() {
  ipcMain.handle('fig:open-dialog', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Open Figma Export (.fig)',
      properties: ['openFile'],
      filters: [
        { name: 'Figma Files', extensions: ['fig', 'jam'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePaths?.[0]) return null;
    return openFigDocument(result.filePaths[0]);
  });

  ipcMain.handle('fig:open-file', async (_e, filePath) => openFigDocument(filePath));
  ipcMain.handle('fig:get-status', async () => workerBridge.call('getStatus'));
  ipcMain.handle('fig:get-recent', async () => workerBridge.call('getRecentDocuments'));
  ipcMain.handle('fig:list-pages', async (_e, args) => workerBridge.call('listPages', args));
  ipcMain.handle('fig:list-screens', async (_e, args) => workerBridge.call('listScreens', args));
  ipcMain.handle('fig:get-page-canvas', async (_e, args) => workerBridge.call('getPageCanvasData', args));
  ipcMain.handle('fig:get-page-tree', async (_e, args) => workerBridge.call('getPageTree', args));
  ipcMain.handle('fig:find-nodes', async (_e, args) => workerBridge.call('findNodes', args));
  ipcMain.handle('fig:select-nodes', async (_e, args) => workerBridge.call('selectNodes', args));
  ipcMain.handle('fig:get-selection', async () => workerBridge.call('getSelection'));
  ipcMain.handle('fig:get-node-context', async (_e, args) => workerBridge.call('getNodeContext', args));
  ipcMain.handle('fig:get-multi-node-context', async (_e, args) => workerBridge.call('getMultiNodeContext', args));
  ipcMain.handle('fig:get-variable-defs', async (_e, args) => workerBridge.call('getVariableDefs', args));
  ipcMain.handle('fig:get-node-svg', async (_e, args) => workerBridge.call('getNodeSvg', args));
  ipcMain.handle('fig:export-tokens', async (_e, args) => workerBridge.call('exportTokens', args));
  ipcMain.handle('fig:get-assets', async (_e, args) => workerBridge.call('getAssets', args));
  ipcMain.handle('fig:get-font-status', async (_e, args) => workerBridge.call('getFontStatus', args));
  ipcMain.handle('fig:get-font-catalog', async () => workerBridge.call('getHostFontCatalog'));
  ipcMain.handle('fig:load-font-bytes', async (_e, args) => {
    const res = await workerBridge.call('getHostFontBytes', args || {});
    if (!res?.base64) return null;
    const buf = Buffer.from(res.base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  });
  ipcMain.handle('fig:get-memory', async () => workerBridge.call('getMemoryUsage'));
  ipcMain.handle('fig:get-mcp-info', async () => buildMcpSetupConfigs());
  ipcMain.handle('fig:get-screen-region', async (_e, args) => workerBridge.call('getScreenRegionRender', args || {}));
  ipcMain.handle('fig:get-screen-scene', async (_e, args) => workerBridge.call('getScreenScenePayload', args || {}));
  ipcMain.handle('fig:create-screen', async (_e, args) => workerBridge.call('createScreen', args || {}));
  ipcMain.handle('fig:move-node', async (_e, args) => workerBridge.call('moveNode', args || {}));
  ipcMain.handle('fig:undo-edit', async () => workerBridge.call('undoEdit'));
  ipcMain.handle('fig:redo-edit', async () => workerBridge.call('redoEdit'));

  ipcMain.handle('fig:get-screen-bundle', async (_e, args) => {
    const bundle = await workerBridge.call('getScreenBundle', args || {});
    const status = await workerBridge.call('getStatus');
    const fileName = bundle.pngPath ? path.basename(bundle.pngPath) : null;
    const renderUrl =
      fileName && status.docKey && mcpServerInfo?.baseUrl
        ? `${mcpServerInfo.baseUrl}/renders/${encodeURIComponent(status.docKey)}/${encodeURIComponent(fileName)}?t=${Date.now()}`
        : null;
    return {
      screenId: bundle.screenId,
      name: bundle.name,
      type: bundle.type,
      width: bundle.width,
      height: bundle.height,
      scale: bundle.scale,
      subsetNodes: bundle.subsetNodes,
      hitBoxes: bundle.hitBoxes,
      fromCache: bundle.fromCache,
      renderUrl,
      pngDataUrl: !renderUrl && bundle.pngBase64 ? `data:image/png;base64,${bundle.pngBase64}` : null,
    };
  });

  ipcMain.handle('fig:copy-text', async (_e, text) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv, workingDirectory) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    const incomingFile = extractCliFileArg(argv, workingDirectory);
    if (incomingFile) {
      openFigDocument(incomingFile, { keepSelectionIfSame: true }).catch((err) => {
        sendToRenderer('worker:worker-error', { message: err.message });
      });
    }
  });

  app.whenReady().then(async () => {
    registerIpcHandlers();
    await workerBridge.start();

    mcpServerInfo = await startMcpHttpServer(workerBridge, {
      onLog: (msg) => console.error(`[fig-lens] ${msg}`),
    });
    await workerBridge.call('setAssetBaseUrl', { baseUrl: mcpServerInfo.baseUrl });
    await writeJsonAtomic(RUNTIME_INFO_PATH, {
      pid: process.pid,
      port: mcpServerInfo.port,
      host: mcpServerInfo.host,
      baseUrl: mcpServerInfo.baseUrl,
      mcpUrl: mcpServerInfo.mcpUrl,
      healthUrl: mcpServerInfo.healthUrl,
      appExecutable: process.env.APPIMAGE || process.execPath,
      startedAt: new Date().toISOString(),
    });
    console.log(`[fig-lens] MCP HTTP server listening at ${mcpServerInfo.mcpUrl}`);

    createMainWindow();

    const initialFile = extractCliFileArg(process.argv);
    if (initialFile) {
      mainWindow.webContents.once('did-finish-load', () => {
        openFigDocument(initialFile).catch((err) => {
          sendToRenderer('worker:worker-error', { message: err.message });
        });
      });
    }
  }).catch((err) => {
    console.error('[fig-lens:boot-error]', err?.stack || err);
    app.exit(1);
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', async () => {
    try {
      fs.rmSync(RUNTIME_INFO_PATH, { force: true });
    } catch {
      // Ignore cleanup error
    }
    workerBridge.stop();
    if (mcpServerInfo) {
      await mcpServerInfo.close().catch(() => {});
    }
  });
}
