'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('workbench', {
  getAppPath: () => ipcRenderer.invoke('app:path'),
  getVersion: () => ipcRenderer.invoke('app:version'),
  getGpuStatus: () => ipcRenderer.invoke('app:gpu-status'),
  reportBench: (result) => ipcRenderer.send('bench:result', result),
  openPdfDialog: () => ipcRenderer.invoke('pdf:open-dialog'),
  readPdf: (filePath) => ipcRenderer.invoke('pdf:read', filePath),
  loadBoard: () => ipcRenderer.invoke('board:load'),
  saveBoard: (board) => ipcRenderer.invoke('board:save', board),
  toggleFullscreen: () => ipcRenderer.invoke('window:toggle-fullscreen'),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  onMenu: (cb) => {
    ipcRenderer.on('menu:action', (_event, action) => cb(action));
  },
  smokeReady: (info) => ipcRenderer.send('smoke:ready', info),
  platform: process.platform,
});
