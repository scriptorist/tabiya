// The path that starts this app again later: for an MCP client, or for the launcher that opens
// Tabiya when it is closed.
//
// ⚠️ In an AppImage, process.execPath is inside /tmp/.mount_…, a folder with a new name at every
// start and gone when the app closes. The AppImage names its own file in APPIMAGE. Both variables
// are inherited by every program started from an AppImage, so they count only when this binary
// is inside that mount.
const path = require('node:path').posix;   // an AppImage only exists on Linux

function selfPath(env = process.env, exec = process.execPath){
  return env.APPIMAGE && env.APPDIR && exec.startsWith(path.join(env.APPDIR, '/'))
    ? env.APPIMAGE : exec;
}
module.exports = { selfPath };
