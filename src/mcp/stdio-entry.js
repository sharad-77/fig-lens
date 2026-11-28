import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { getCacheRoot, readJsonIfExists } from '../core/cache.js';
import { createFigLensMcpServer } from './tools.js';

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function probeHealth(healthUrl, timeoutMs = 600) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(healthUrl, { signal: controller.signal });
    if (!res.ok) return false;
    const json = await res.json();
    return Boolean(json?.ok);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the currently running FigLens HTTP MCP endpoint from runtime.json or default ports.
 */
async function discoverLiveMcpUrl(explicitUrl) {
  if (explicitUrl) {
    const health = explicitUrl.replace(/\/mcp\/?$/, '/health');
    if (await probeHealth(health)) return explicitUrl;
  }

  const runtimePath = path.join(getCacheRoot(), 'runtime.json');
  const runtime = await readJsonIfExists(runtimePath);
  if (runtime?.mcpUrl && runtime?.healthUrl && isPidAlive(runtime.pid)) {
    if (await probeHealth(runtime.healthUrl)) {
      return runtime.mcpUrl;
    }
  }

  for (const port of [7600, 7601, 7602]) {
    if (await probeHealth(`http://127.0.0.1:${port}/health`, 350)) {
      return `http://127.0.0.1:${port}/mcp`;
    }
  }

  return null;
}

function findInstalledGuiBinary() {
  const candidates = [
    process.env.APPIMAGE,
    path.join(os.homedir(), 'Applications', 'FigLens.AppImage'),
    path.join(os.homedir(), '.local', 'bin', 'fig-lens'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function tryLaunchGui() {
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return null;
  const bin = findInstalledGuiBinary();
  if (!bin) return null;

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(bin, [], {
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.unref();

  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const url = await discoverLiveMcpUrl(null);
    if (url) return url;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

function parseMcpHttpResponse(text, contentType) {
  if (contentType.includes('text/event-stream')) {
    const dataPayloads = [];
    for (const chunk of text.split(/\r?\n\r?\n/)) {
      const lines = chunk
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('\n');
      if (lines) dataPayloads.push(lines);
    }
    return JSON.parse(dataPayloads[dataPayloads.length - 1]);
  }
  return JSON.parse(text);
}

/**
 * Smart MCP stdio bridge (--mcp-stdio):
 * 1. Handles MCP handshake (`initialize`, `tools/list`, `ping`) cleanly in-process via InMemoryTransport
 *    so coding agents (Agy, Claude Code, Codex, Cursor) ALWAYS connect successfully even before
 *    the FigLens desktop window is opened.
 * 2. Routes every `tools/call` dynamically to the running FigLens GUI HTTP server (auto-discovered
 *    via `~/.cache/fig-lens/runtime.json`), and can launch FigLens automatically for `open_file`.
 */
export async function runStdioMcpBridge(explicitUrl = process.env.FIG_LENS_MCP_URL || null) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const offlineSchemaServer = createFigLensMcpServer({
    async call() {
      throw new Error('FigLens desktop app is not running yet.');
    },
  });
  await offlineSchemaServer.connect(serverTransport);

  let forwardSessionId = null;

  async function forwardRpc(rawLine, msg) {
    let liveUrl = await discoverLiveMcpUrl(explicitUrl);
    if (!liveUrl && msg?.method === 'tools/call' && msg?.params?.name === 'open_file') {
      liveUrl = await tryLaunchGui();
    }

    if (!liveUrl) {
      if (msg?.method === 'tools/call' && typeof msg.id !== 'undefined') {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'FigLens desktop UI is not open yet. Launch FigLens (or pass open_file with a local .fig path when a display is active), open your .fig file, click a component, and retry.',
              },
            ],
          },
        };
      }
      return null;
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (forwardSessionId) headers['mcp-session-id'] = forwardSessionId;

    const res = await fetch(liveUrl, {
      method: 'POST',
      headers,
      body: rawLine,
    });

    const returnedSession = res.headers.get('mcp-session-id');
    if (returnedSession) forwardSessionId = returnedSession;
    if (res.status === 202 || res.status === 204) return null;

    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    if (!text.trim()) return null;
    return parseMcpHttpResponse(text, contentType);
  }

  clientTransport.onmessage = (outMsg) => {
    process.stdout.write(`${JSON.stringify(outMsg)}\n`);
  };
  await clientTransport.start();

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // Serve tools/call directly from the live GUI HTTP MCP server; handle lifecycle/listing locally
    if (msg?.method === 'tools/call') {
      try {
        const result = await forwardRpc(trimmed, msg);
        if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
      } catch (err) {
        if (Object.prototype.hasOwnProperty.call(msg, 'id')) {
          process.stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32000,
                message: err instanceof Error ? err.message : String(err),
              },
            })}\n`
          );
        }
      }
      return;
    }

    try {
      await clientTransport.send(msg);
    } catch (err) {
      if (msg && Object.prototype.hasOwnProperty.call(msg, 'id')) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          })}\n`
        );
      }
    }
  });

  await new Promise((resolve) => rl.once('close', resolve));
  await clientTransport.close().catch(() => {});
  await offlineSchemaServer.close().catch(() => {});
}
