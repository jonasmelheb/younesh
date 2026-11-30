'use strict';

// Charge les fichiers de l'appli sans les modifier, dans un contexte node:vm qui ne fournit que le strict nécessaire.
// Les déclarations de premier niveau (function, const, let) restent dans la portée globale du contexte :
// pick() les relit par leur nom, set() remplace une variable « let » (info, state…).
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..', '..');

function sandbox(globals) {
  const ctx = vm.createContext({ TextEncoder, TextDecoder, btoa, atob, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval, ...globals });
  const run = (code, filename) => vm.runInContext(code, ctx, { filename });
  return {
    ctx,
    run,
    load(file) {
      run(fs.readFileSync(path.join(root, file), 'utf8'), file);
    },
    pick(...names) {
      return run(`({ ${names.join(', ')} })`, 'pick');
    },
    set(name, value) {
      ctx.__value = value;
      run(`${name} = __value`, 'set');
      delete ctx.__value;
    },
  };
}

// Les scripts du renderer, dans l'ordre de renderer/index.html. Le média « sombre » se change via dark.matches.
// window.younesh ne répond jamais : init() d'app.js reste en attente, sans toucher au DOM.
// api : quelques fonctions de window.younesh qui répondent quand même (spawn, write…), pour un test.
function loadRenderer(api = {}) {
  const dark = { matches: true, addEventListener() {} };
  const pending = () => new Promise(() => {});
  const box = sandbox({ document: {}, younesh: new Proxy({}, { get: (_t, k) => api[k] || pending }) });
  box.ctx.window = box.ctx;
  box.ctx.matchMedia = () => dark;
  for (const file of ['renderer/themes.js', 'renderer/sbx-commands.js', 'renderer/sbx.js', 'renderer/ssh.js', 'renderer/app.js']) box.load(file);
  box.run("state = { folders: [], sessions: [], activeId: null, settings: {}, tunnels: [] }; info = { platform: 'win32', home: 'C:\\\\Users\\\\moi' }", 'reset');
  return { ...box, dark };
}

// main.js avec electron et node-pty remplacés par des objets vides : aucune fenêtre ni processus n'est créé.
// platform remplace process.platform (isWin est lu au chargement).
function loadMain(platform = process.platform) {
  const noop = () => {};
  const electron = {
    app: { on: noop, whenReady: () => new Promise(noop), setAppUserModelId: noop, getPath: () => '', isPackaged: false },
    ipcMain: { handle: noop, on: noop },
    BrowserWindow: noop,
    Menu: {},
    dialog: {},
    net: {},
    shell: {},
  };
  const fake = { electron, '@lydell/node-pty': {} };
  const box = sandbox({
    require: (name) => fake[name] || require(name),
    process: { platform, env: process.env },
    Buffer,
    __dirname: root,
  });
  box.load('main.js');
  return box;
}

module.exports = { loadRenderer, loadMain };
