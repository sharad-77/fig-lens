import { runStdioMcpBridge } from './stdio-entry.js';

const urlFlagIdx = process.argv.indexOf('--mcp-url');
const targetUrl =
  urlFlagIdx !== -1 && process.argv[urlFlagIdx + 1]
    ? process.argv[urlFlagIdx + 1]
    : process.env.FIG_LENS_MCP_URL || 'http://127.0.0.1:7600/mcp';

await runStdioMcpBridge(targetUrl);
