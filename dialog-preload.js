const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('popup', {
  data: () => ipcRenderer.invoke('dialog:data'),
  ready: (height) => ipcRenderer.send('dialog:ready', height),
  answer: (index, text) => ipcRenderer.send('dialog:answer', index, text),
});