const { contextBridge, ipcRenderer, shell } = require("electron");

contextBridge.exposeInMainWorld("ipcRenderer", {
  send: (channel, data) => ipcRenderer.send(channel, data),
  on: (channel, callback) => ipcRenderer.on(channel, callback),
});

contextBridge.exposeInMainWorld("shell", {
  openExternal: (url) => shell.openExternal(url),
});
