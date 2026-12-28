// The only thing the renderer can see of the main process.
//
// A named method per operation, not a generic invoke(channel, …): the surface a
// compromised renderer could reach should be readable in one screen, and it is.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tabiyaDesktop', {
  // Its presence is also the signal foldersync.js detects on — see app/desktop/entry.js.
  platform: process.platform,

  // The title bar's window buttons, in the theme's colors (topbar.js).
  win: { overlayColors: (color, symbolColor) => ipcRenderer.send('win:overlay', color, symbolColor) },

  pick:       ()                   => ipcRenderer.invoke('folder:pick'),
  list:       (root)               => ipcRenderer.invoke('folder:list', root),
  listHidden: (root)               => ipcRenderer.invoke('folder:listHidden', root),
  read:       (root, paths)        => ipcRenderer.invoke('folder:read', root, paths),
  readFile:   (root, path)         => ipcRenderer.invoke('folder:readFile', root, path),
  readPgn:    (root, path)         => ipcRenderer.invoke('folder:readPgn', root, path),
  writeFile:  (root, path, text, enc) => ipcRenderer.invoke('folder:writeFile', root, path, text, enc),
  deleteFile: (root, path)         => ipcRenderer.invoke('folder:deleteFile', root, path),
  pruneEmptyTrash: root            => ipcRenderer.invoke('folder:pruneEmptyTrash', root),
  pruneEmptyDirs: (root, path)     => ipcRenderer.invoke('folder:pruneEmptyDirs', root, path),
  // "Analyze bookmarks": the files in .tabiya/analysis/, nowhere else.
  listAnalysis: (root)             => ipcRenderer.invoke('folder:listAnalysis', root),
  rename:     (root, path, name)   => ipcRenderer.invoke('folder:rename', root, path, name),
  check:      (root)               => ipcRenderer.invoke('folder:check', root),

  // "Open in Lichess" under the boards: only https://lichess.org/analysis/ URLs.
  openLichess: (url)               => ipcRenderer.invoke('lichess:open', url),

  // The MCP bridge (mcp-bridge.js). `onCall` is how a tool call from an assistant reaches
  // the app; `ready` tells the bridge the handler is installed, since a call that arrives
  // while the app is still starting has to wait for it rather than be dropped.
  mcp: {
    getMode:    ()   => ipcRenderer.invoke('mcp:getMode'),
    setMode:    (m)  => ipcRenderer.invoke('mcp:setMode', m),
    info:       ()   => ipcRenderer.invoke('mcp:info'),
    ready:      ()   => ipcRenderer.send('mcp:ready'),
    onCall(fn){
      const h = (_e, msg) => fn(msg);
      ipcRenderer.on('mcp:call', h);
      return () => ipcRenderer.removeListener('mcp:call', h);
    },
    result:     (msg) => ipcRenderer.send('mcp:result', msg)
  },

  // The engine. `analyzeDeck` is long-running: it resolves when the whole deck is done,
  // and reports progress through onProgress in the meantime.
  engine: {
    pick:     ()      => ipcRenderer.invoke('engine:pick'),
    probe:    (path)  => ipcRenderer.invoke('engine:probe', path),
    defaults: (over)  => ipcRenderer.invoke('engine:defaults', over),
    speed:    (path)  => ipcRenderer.invoke('engine:speed', path),
    analyzeDeck: (opts) => ipcRenderer.invoke('engine:analyzeDeck', opts),
    // The local run's journal: dropped when its item finishes, pruned at start.
    dropJournal:   (id)      => ipcRenderer.invoke('engine:dropJournal', id),
    pruneJournals: (keepIds) => ipcRenderer.invoke('engine:pruneJournals', keepIds),
    cancel:   ()      => ipcRenderer.invoke('engine:cancel'),
    // Searches at once for the run in progress, changed while it runs.
    setSlots: (n)     => ipcRenderer.invoke('engine:analyzeSlots', n),
    // Prepared bookmark analysis: open a pool, one search per call, close it.
    prep: {
      open:   (opts) => ipcRenderer.invoke('engine:prepOpen', opts),
      search: (opts) => ipcRenderer.invoke('engine:prepSearch', opts),
      cancel: ()     => ipcRenderer.invoke('engine:prepCancel'),
      close:  ()     => ipcRenderer.invoke('engine:prepClose')
    },
    // Server analysis: job files out, the runner's results in (electron/answers.js).
    remote: {
      dir:          ()           => ipcRenderer.invoke('remote:dir'),
      writeJob:     (file, text) => ipcRenderer.invoke('remote:writeJob', file, text),
      loadAnswers:  (file)       => ipcRenderer.invoke('remote:loadAnswers', file),
      answerStats:  ()           => ipcRenderer.invoke('remote:answerStats'),
      closeAnswers: ()           => ipcRenderer.invoke('remote:closeAnswers')
    },
    onProgress(fn){
      const h = (_e, ev) => fn(ev);
      ipcRenderer.on('engine:progress', h);
      return () => ipcRenderer.removeListener('engine:progress', h);
    },

    // The drill engine: one long-lived UCI conversation, so `onLine` is a stream rather
    // than a return value. `send` takes an ARRAY of commands and the main process writes
    // them in one go — see the note there.
    drill: {
      open:  (path)  => ipcRenderer.invoke('engine:drillOpen', path),
      send:  (cmds)  => ipcRenderer.invoke('engine:drillSend', cmds),
      close: ()      => ipcRenderer.invoke('engine:drillClose'),
      onLine(fn){
        const h = (_e, line) => fn(line);
        ipcRenderer.on('engine:line', h);
        return () => ipcRenderer.removeListener('engine:line', h);
      },
      // The process died. Not the same as a line: nothing more is coming.
      onGone(fn){
        const h = () => fn();
        ipcRenderer.on('engine:gone', h);
        return () => ipcRenderer.removeListener('engine:gone', h);
      }
    }
  }
});
