// A stand-in for @capacitor/core.
//
// foldersync.js carries the single Capacitor import in the whole frontend, purely to
// ask "am I on the phone?" and to reach the SAF plugin. The honest answers on the
// desktop are "no" and "there isn't one", so this gives them in four lines rather
// than making the desktop app depend on three Capacitor packages to be told no.
//
// It is wired up by the alias in vite.config.js.
export const Capacitor = {
  isNativePlatform: () => false,
  isPluginAvailable: () => false,
  getPlatform: () => 'electron'
};

// Never called: registerPlugin's result is only used behind isPluginAvailable(),
// which is false above. It throws rather than returning a silent no-op, so if that
// ever stops being true it fails loudly here instead of quietly somewhere else.
export const registerPlugin = (name) => new Proxy({}, {
  get(_t, method){
    return () => { throw new Error(`Capacitor plugin "${name}.${String(method)}" is not available on the desktop.`); };
  }
});
