import { isStateConflict } from '../src/foldersync.js';

// The desktop implementation of foldersync.js's backend contract.
//
// Every method here is the same shape as the android (SAF) and web (File System
// Access) ones, so nothing in the app knows which of the three it is talking to.
// The only difference visible from up there is that `ref` carries a real path.

// ref = { kind: 'desktop', path: '/home/user/Chess/Repertoires', name: 'Repertoires' }
//
// Stored as-is in IndexedDB, exactly like the SAF uri the phone keeps. It is a plain
// object, so unlike the web backend's FileSystemDirectoryHandle it needs no permission
// to be re-granted on launch: a path either still resolves or it does not, which is
// what check() answers.
export const desktopBackend = {
  async pick(){
    const { path, name } = await window.tabiyaDesktop.pick();
    return { kind: 'desktop', path, name };
  },
  async list(ref){
    const [entries, hidden] = await Promise.all(
      [window.tabiyaDesktop.list(ref.path), window.tabiyaDesktop.listHidden(ref.path)]);
    entries.stateConflicts = hidden.filter(isStateConflict);
    return entries;
  },
  read:       (ref, paths)     => paths.length ? window.tabiyaDesktop.read(ref.path, paths) : [],
  readFile:   (ref, path)      => window.tabiyaDesktop.readFile(ref.path, path),
  readPgn:    (ref, path)      => window.tabiyaDesktop.readPgn(ref.path, path),
  writeFile:  (ref, path, text, enc) => window.tabiyaDesktop.writeFile(ref.path, path, text, enc),
  deleteFile: (ref, path)      => window.tabiyaDesktop.deleteFile(ref.path, path),
  pruneEmptyDirs: (ref, path)  => window.tabiyaDesktop.pruneEmptyDirs(ref.path, path),
  pruneEmptyTrash: ref         => window.tabiyaDesktop.pruneEmptyTrash(ref.path),
  rename:     (ref, path, name)=> window.tabiyaDesktop.rename(ref.path, path, name),

  // There is nothing to hold and nothing to hand back: a path is not a grant.
  async release(){ /* nothing to release */ },

  async canWrite(ref){
    try { return !!(await window.tabiyaDesktop.check(ref.path)).write; }
    catch { return false; }
  },
  async ok(ref){
    try { return !!(await window.tabiyaDesktop.check(ref.path)).ok; }
    catch { return false; }
  }
};
