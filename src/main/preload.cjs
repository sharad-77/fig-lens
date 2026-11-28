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
  getNodeContext: (args) => ipcRenderer.invoke('fig:get-node-context', args),
  getMultiNodeContext: (args) => ipcRenderer.invoke('fig:get-multi-node-context', args),
  getVariableDefs: (args) => ipcRenderer.invoke('fig:get-variable-defs', args),
  getMemory: () => ipcRenderer.invoke('fig:get-memory'),
  getMcpInfo: () => ipcRenderer.invoke('fig:get-mcp-info'),
  copyText: (text) => ipcRenderer.invoke('fig:copy-text', text),

  onProgress: (cb) => subscribe('worker:progress', cb),
  onDocumentOpened: (cb) => subscribe('worker:document-opened', cb),
  onSelectionChanged: (cb) => subscribe('worker:selection-changed', cb),
  onWorkerError: (cb) => subscribe('worker:worker-error', cb),
});
