const { contextBridge, ipcRenderer, webUtils } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('figLens', {
  openDialog: () => ipcRenderer.invoke('fig:open-dialog'),
  openFile: (filePath) => ipcRenderer.invoke('fig:open-file', filePath),
  getFilePathForDrop: (file) => (webUtils && file ? webUtils.getPathForFile(file) : file?.path || ''),
  getStatus: () => ipcRenderer.invoke('fig:get-status'),
  getRecent: () => ipcRenderer.invoke('fig:get-recent'),
  listPages: (args) => ipcRenderer.invoke('fig:list-pages', args),
  listScreens: (args) => ipcRenderer.invoke('fig:list-screens', args),
  getPageCanvas: (args) => ipcRenderer.invoke('fig:get-page-canvas', args),
  getPageTree: (args) => ipcRenderer.invoke('fig:get-page-tree', args),
  findNodes: (args) => ipcRenderer.invoke('fig:find-nodes', args),
  selectNodes: (args) => ipcRenderer.invoke('fig:select-nodes', args),
  getSelection: () => ipcRenderer.invoke('fig:get-selection'),
  getScreenBundle: (args) => ipcRenderer.invoke('fig:get-screen-bundle', args),
  getScreenScene: (args) => ipcRenderer.invoke('fig:get-screen-scene', args),
  getScreenRegion: (args) => ipcRenderer.invoke('fig:get-screen-region', args),
  getFontCatalog: () => ipcRenderer.invoke('fig:get-font-catalog'),
  loadFontBytes: (args) => ipcRenderer.invoke('fig:load-font-bytes', args),
  createScreen: (args) => ipcRenderer.invoke('fig:create-screen', args),
  moveNode: (args) => ipcRenderer.invoke('fig:move-node', args),
  undoEdit: () => ipcRenderer.invoke('fig:undo-edit'),
  redoEdit: () => ipcRenderer.invoke('fig:redo-edit'),
  getNodeContext: (args) => ipcRenderer.invoke('fig:get-node-context', args),
  getMultiNodeContext: (args) => ipcRenderer.invoke('fig:get-multi-node-context', args),
  getVariableDefs: (args) => ipcRenderer.invoke('fig:get-variable-defs', args),
  getNodeSvg: (args) => ipcRenderer.invoke('fig:get-node-svg', args),
  exportTokens: (args) => ipcRenderer.invoke('fig:export-tokens', args),
  getAssets: (args) => ipcRenderer.invoke('fig:get-assets', args),
  getFontStatus: (args) => ipcRenderer.invoke('fig:get-font-status', args),
  getMemory: () => ipcRenderer.invoke('fig:get-memory'),
  getMcpInfo: () => ipcRenderer.invoke('fig:get-mcp-info'),
  copyText: (text) => ipcRenderer.invoke('fig:copy-text', text),

  onProgress: (cb) => subscribe('worker:progress', cb),
  onDocumentOpened: (cb) => subscribe('worker:document-opened', cb),
  onDocumentEdited: (cb) => subscribe('worker:document-edited', cb),
  onSelectionChanged: (cb) => subscribe('worker:selection-changed', cb),
  onWorkerError: (cb) => subscribe('worker:worker-error', cb),
});
