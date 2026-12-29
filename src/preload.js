const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("studio", {
  getState: () => ipcRenderer.invoke("app:state"),
  saveSettings: (settings) => ipcRenderer.invoke("settings:save", settings),
  createProject: (project) => ipcRenderer.invoke("project:create", project),
  loadProject: (id) => ipcRenderer.invoke("project:load", id),
  saveArtifact: (artifact) => ipcRenderer.invoke("project:save-artifact", artifact),
  deleteProject: (id) => ipcRenderer.invoke("project:delete", id),
  importProjectSources: (projectId) => ipcRenderer.invoke("project:sources:import", projectId),
  deleteProjectSource: (request) => ipcRenderer.invoke("project:sources:delete", request),
  sendMessage: (request) => ipcRenderer.invoke("chat:send", request),
  retryMessage: (request) => ipcRenderer.invoke("chat:retry", request),
  readArchive: (projectId) => ipcRenderer.invoke("archive:read", projectId),
  copyText: (text) => ipcRenderer.invoke("clipboard:write", text)
});
