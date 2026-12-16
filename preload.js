'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('KAIRO', {
  // AI and internet
  askAI: config => invoke('kairo:ai', config),
  aiHealth: config => invoke('kairo:aiHealth', config),
  listModels: config => invoke('kairo:models:list', config),
  search: query => invoke('kairo:search', query),
  openExternal: url => invoke('kairo:external', url),

  // Windows applications and system
  openApp: name => invoke('kairo:app', name),
  systemInfo: () => invoke('kairo:systemInfo'),
  systemStats: () => invoke('kairo:systemStats'),
  lock: () => invoke('kairo:lock'),
  power: action => invoke('kairo:power', action),
  cancelPower: () => invoke('kairo:cancelPower'),

  // Clipboard and media
  clipboardRead: () => invoke('kairo:clipboardRead'),
  clipboardWrite: value => invoke('kairo:clipboardWrite', value),
  media: action => invoke('kairo:media', action),

  // Reminders and notifications
  reminder: (id, title, delay) => invoke('kairo:reminder', id, title, delay),
  cancelReminder: id => invoke('kairo:cancelReminder', id),
  notify: (title, body) => invoke('kairo:notify', title, body),

  onReminderFired: callback => {
    if (typeof callback !== 'function') return () => {};

    const listener = (_event, payload) => callback(payload);

    ipcRenderer.on('kairo:reminder-fired', listener);

    return () => ipcRenderer.removeListener(
      'kairo:reminder-fired',
      listener
    );
  },

  // Game library
  games: {
    list: () => invoke('kairo:games:list'),
    add: () => invoke('kairo:games:add'),
    remove: id => invoke('kairo:games:remove', id),
    launch: id => invoke('kairo:games:launch', id)
  },

  // Files and folders
  pickFile: () => invoke('kairo:file'),
  saveText: (content, name) => invoke('kairo:saveText', content, name),
  chooseFolder: () => invoke('kairo:chooseFolder'),
  listFolder: folderPath => invoke('kairo:listFolder', folderPath),
  openPath: targetPath => invoke('kairo:openPath', targetPath),

  // Backup and restore
  exportData: () => invoke('kairo:exportData'),
  saveData: data => invoke('kairo:saveData', data)
});