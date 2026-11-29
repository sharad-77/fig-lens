import fs from 'node:fs/promises';
import http from 'node:http';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createFigLensMcpServer } from './tools.js';
import {
  buildRendererEntryModule,
  getCanvasKitWasmPath,
  transformModuleFileForBrowser,
} from './renderer-esm.js';

export const DEFAULT_MCP_PORT = Number(process.env.FIG_LENS_PORT || process.env.PORT || 7600);

function normalizeAcceptHeader(request) {
  const accept = request.headers.get('accept') || '';
  if (accept.includes('application/json') && accept.includes('text/event-stream')) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.set('accept', 'application/json, text/event-stream');
  return new Request(request.url, {
    method: request.method,
    headers,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
    duplex: request.method === 'GET' || request.method === 'HEAD' ? undefined : 'half',
  });
}

function listenOnAvailablePort(appFetch, preferredPort, host = '127.0.0.1') {
  const portsToTry = [preferredPort];
  for (let p = preferredPort + 1; p <= preferredPort + 10; p += 1) {
    portsToTry.push(p);
  }

  return new Promise((resolve, reject) => {
    let idx = 0;
    const tryNext = () => {
      const port = portsToTry[idx];
      const server = serve({
        fetch: appFetch,
        port,
        hostname: host,
        createServer: http.createServer,
      });

      const onError = (err) => {
        server.removeListener('listening', onListening);
        if (err && err.code === 'EADDRINUSE' && idx + 1 < portsToTry.length) {
          idx += 1;
          tryNext();
        } else {
          reject(err);
        }
      };

      const onListening = () => {
        server.removeListener('error', onError);
        resolve({ server, port, host });
      };

      server.once('error', onError);
      server.once('listening', onListening);
    };
    tryNext();
  });
}

/**
 * Start FigLens's local HTTP server providing:
 *   - POST/GET/DELETE /mcp (Streamable HTTP MCP endpoint for Claude Code, Codex, Antigravity, Cursor)
 *   - GET /health (status + active document/selection summary)
 *   - GET /assets/:docKey/:hash (serves cached image binaries referenced in JSX/CSS)
 */
export async function startMcpHttpServer(bridge, options = {}) {
  const preferredPort = Number(options.port || DEFAULT_MCP_PORT);
  const host = options.host || '127.0.0.1';

  const app = new Hono();
  app.use('*', cors({ origin: '*' }));

  const mcpHandler = createMcpHandler(() => createFigLensMcpServer(bridge), {
    legacy: 'stateless',
    responseMode: 'auto',
    onerror: (err) => {
      if (options.onLog) options.onLog(`MCP error: ${err?.message || err}`);
    },
  });

  app.get('/health', async (c) => {
    try {
      const status = await bridge.call('getStatus');
      return c.json({
        ok: true,
        service: 'fig-lens',
        version: '1.0.0',
        mcpEndpoint: `http://${host}:${activePort}/mcp`,
        document: status,
      });
    } catch (err) {
      return c.json({ ok: true, service: 'fig-lens', version: '1.0.0', error: String(err) });
    }
  });

  app.get('/assets/:docKey/:hash', async (c) => {
    const docKey = c.req.param('docKey');
    const hash = c.req.param('hash');
    const asset = await bridge.call('readAssetFile', { docKey, hash });
    if (!asset || !asset.base64) {
      return c.notFound();
    }
    const bytes = Buffer.from(asset.base64, 'base64');
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': asset.mime || 'application/octet-stream',
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });
  });

  app.get('/renders/:docKey/:fileName', async (c) => {
    const docKey = c.req.param('docKey');
    const fileName = c.req.param('fileName');
    const file = await bridge.call('readRenderFile', { docKey, fileName });
    if (!file || !file.base64) {
      return c.notFound();
    }
    const bytes = Buffer.from(file.base64, 'base64');
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-cache',
      },
    });
  });

  app.get('/renderer-esm/entry.js', () => {
    return new Response(buildRendererEntryModule(), {
      status: 200,
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache',
      },
    });
  });

  app.get('/renderer-esm/node-stub', () => {
    return new Response('export default {};', {
      status: 200,
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });
  });

  app.get('/renderer-esm/canvaskit.wasm', async () => {
    const bytes = await fs.readFile(getCanvasKitWasmPath());
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/wasm',
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });
  });

  app.get('/renderer-esm/mod', (c) => {
    const file = c.req.query('file');
    if (!file) return c.notFound();
    try {
      const code = transformModuleFileForBrowser(file);
      return new Response(code, {
        status: 200,
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
      });
    } catch (err) {
      return c.text(String(err?.message || err), 404);
    }
  });

  app.all('/mcp', async (c) => {
    const req = normalizeAcceptHeader(c.req.raw);
    return mcpHandler.fetch(req);
  });

  let activePort = preferredPort;
  const bound = await listenOnAvailablePort(app.fetch, preferredPort, host);
  activePort = bound.port;
  const baseUrl = `http://${host}:${activePort}`;

  return {
    port: activePort,
    host,
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    healthUrl: `${baseUrl}/health`,
    async close() {
      await mcpHandler.close().catch(() => {});
      await new Promise((resolve) => bound.server.close(() => resolve()));
    },
  };
}
