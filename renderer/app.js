'use strict';

const api = window.younesh;
const $ = (sel) => document.querySelector(sel);

const COLORS = ['#ff6b6b', '#ff9f43', '#feca57', '#4ade80', '#2dd4bf', '#38bdf8', '#7c9cff', '#a78bfa', '#f472b6', '#e8a87c', '#94a3b8'];
let info = { platform: 'win32', home: '' };
let shells = [];
let state = { folders: [], sessions: [], activeId: null, settings: {} };
const runtime = new Map(); // id -> { term, fit, el, running, unread, exited, busy, attention }
// Claude anime son indicateur tant qu'il travaille : un silence de cette durée veut dire qu'il attend.
const CLAUDE_QUIET_MS = 3000;
let saveTimer = null;
let branches = {}; // dossier -> branche git
let savedBuffers = {}; // id -> contenu du terminal à la fermeture précédente
const secretEnvs = new Map(); // id -> { NOM: valeur } pour le prochain lancement du shell, en mémoire seulement
// Discussions visibles ensemble (2 à 4), dans l'ordre de leurs emplacements (voir paneBoxes). Vide : une seule.
let panes = [];
const paneSplit = { x: 50, y: 50 }; // position des séparateurs, en % de la zone des terminaux
const RESTORE_LINES = 1000;
let search = '';

const isMac = () => info.platform === 'darwin';
const uid = () => crypto.randomUUID();
const sessionById = (id) => state.sessions.find((s) => s.id === id);
const folderById = (id) => state.folders.find((f) => f.id === id);
const basename = (p) => (p || '').split(/[\\/]/).filter(Boolean).pop() || p || '';
const shortPath = (p) => (p && info.home && p.startsWith(info.home) ? '~' + p.slice(info.home.length) : p || '~');
const colorOf = (s) => s.color || folderById(s.folderId)?.color || null;
// Dossier courant : celui annoncé par le shell (OSC 7 ou 9;9) s'il le fait, sinon celui de départ.
const cwdOf = (s) => runtime.get(s.id)?.cwd || s.cwd;

function settings() {
  return {
    fontSize: 14,
    fontFamily: isMac() ? 'Menlo, monospace' : '"Cascadia Mono", "Cascadia Code", Consolas, monospace',
    defaultShell: shells[0]?.id,
    defaultCwd: info.home,
    sidebarWidth: 280,
    gpu: true,
    notify: false,
    autoUpdate: true,
    ssh: false,
    restore: true,
    theme: 'sombre',
    cursorStyle: 'block',
    cursorBlink: true,
    material: false,
    scrollback: 10000,
    ...state.settings,
  };
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    api.saveStore(storedState());
  }, 250);
}

// Ce qui part sur le disque. Une commande d'aide qui attend un secret n'y va jamais : au relancement de Younesh,
// elle serait retapée sans la variable qui porte le secret.
function storedState() {
  const sessions = state.sessions.map((s) => {
    if (!s.prefill?.secret) return s;
    const { prefill, ...rest } = s;
    return rest;
  });
  return { ...state, sessions, panes: { ids: panes, x: paneSplit.x, y: paneSplit.y } };
}

// ---------- Démarrage ----------

async function init() {
  [info, shells] = await Promise.all([api.info(), api.listShells()]);
  document.body.classList.toggle('mac', isMac());
  const stored = await api.loadStore();
  state = {
    folders: stored.folders || [],
    sessions: stored.sessions || [],
    activeId: stored.activeId || null,
    settings: stored.settings || {},
    tunnels: stored.tunnels || [],
    closed: stored.closed || [],
  };
  // Panneaux de la fois précédente, s'il en reste au moins deux.
  panes = paneRestore(stored.panes?.ids, (id) => !!sessionById(id));
  paneSplit.x = paneClamp(stored.panes?.x);
  paneSplit.y = paneClamp(stored.panes?.y);
  if (panes.length && !panes.includes(state.activeId)) state.activeId = panes[0];
  document.documentElement.style.setProperty('--sidebar-w', settings().sidebarWidth + 'px');
  applyAppearance();
  darkQuery.addEventListener('change', () => settings().theme === 'auto' && applyAppearance());
  if (settings().restore) savedBuffers = await api.loadBuffers();
  window.addEventListener('beforeunload', () => {
    api.saveBuffers(collectBuffers());
    // Un enregistrement encore en attente (claudeLive changé juste avant de quitter) part tout de suite.
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      api.saveStore(storedState());
    }
  });
  setInterval(() => api.saveBuffers(collectBuffers()), 60000);

  api.onData((id, data) => {
    const rt = runtime.get(id);
    if (!rt) return;
    rt.term.write(data);
    sbxWatchInstall(id, data);
    const ses = sessionById(id);
    sbxWatchLoading(rt, data);
    sbxWatchGitRemote(ses, rt, data);
    watchApiBilling(ses, rt, data);
    const now = Date.now();
    rt.lastOutput = now;
    // L'écho des touches et le redessin après un redimensionnement ne comptent pas comme du travail.
    if (sessionById(id)?.kind === 'claude' && now - (rt.lastInput || 0) > 400 && now - (rt.lastResize || 0) > 800) rt.busy = true;
    if (id !== state.activeId && !rt.unread) {
      rt.unread = true;
      updateDot(id);
    }
  });
  api.onExit((id, code) => {
    const rt = runtime.get(id);
    if (!rt) return;
    rt.running = false;
    rt.exited = true;
    // Le shell s'est arrêté : Claude avec lui.
    setInClaude(sessionById(id), rt, false);
    sbxHideLoading(rt);
    showExitBar(id, code);
    updateDot(id);
  });

  setInterval(() => {
    const now = Date.now();
    for (const [id, rt] of runtime) {
      if (rt.busy && now - rt.lastOutput > CLAUDE_QUIET_MS) {
        rt.busy = false;
        attention(id, 'Claude attend ta réponse');
      }
    }
  }, 1000);
  api.onTunnelData(onTunnelData);
  api.onTunnelExit(onTunnelExit);
  setInterval(refreshBranches, 4000);
  window.addEventListener('focus', () => clearAttention(state.activeId));

  bindUI();
  watchScreenScale();
  if (info.platform !== 'win32') setInterval(pollCwds, 5000);
  $('#app-version').textContent = `v${info.version}`;
  render();
  applySshUi();
  if (sshEnabled()) startAutoTunnels();
  refreshBranches();
  api.onUpdateReady((version) => toast(`Younesh ${version} est téléchargé : il s'installera à la fermeture.`, 30000, { label: 'Redémarrer maintenant', run: api.installUpdate }));
  checkUpdate();
  setInterval(checkUpdate, 6 * 3600 * 1000);
  if (state.activeId && sessionById(state.activeId)) activate(state.activeId);
  else if (state.sessions[0]) activate(state.sessions[0].id);
  else showEmpty();
}

// ---------- Terminaux ----------

// xterm arrondit la largeur des cases vers le bas : sur un écran sans haute densité, Menlo passe de 8,4 à 8 pixels
// et les lettres se touchent. Un pixel de plus quand la perte est visible (letterSpacing est en pixels réels).
function cellSpacing(st) {
  const dpr = window.devicePixelRatio || 1;
  if (dpr >= 2) return 0;
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.font = `${st.fontSize}px ${st.fontFamily}`;
  const width = ctx.measureText('W').width * dpr;
  return width - Math.floor(width) >= 0.25 ? 1 : 0;
}

// La fenêtre change d'écran : la densité change, l'espacement aussi.
function watchScreenScale() {
  matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
    // À l'image suivante : xterm doit d'abord prendre en compte la nouvelle densité, sinon le nombre de colonnes est faux.
    requestAnimationFrame(applyFont);
    watchScreenScale();
  }, { once: true });
}

function ensureTerminal(s) {
  let rt = runtime.get(s.id);
  if (rt) return rt;
  const st = settings();
  const term = new Terminal({
    fontFamily: st.fontFamily,
    fontSize: st.fontSize,
    letterSpacing: cellSpacing(st),
    minimumContrastRatio: 4.5,
    lineHeight: 1.15,
    // Lissage en gris, comme Windows Terminal : sans transparence, xterm dessine en ClearType (franges colorées).
    allowTransparency: true,
    cursorBlink: st.cursorBlink,
    cursorStyle: st.cursorStyle,
    allowProposedApi: true,
    scrollback: st.scrollback,
    theme: themeOf(st.theme).term,
    macOptionIsMeta: true,
    // Liens OSC 8 (texte qui cache une adresse, comme en écrit Claude Code) : sans ce gestionnaire, xterm demande
    // « Do you want to navigate to… » puis ouvre une fenêtre vide que main.js refuse, et rien ne s'ouvre.
    // xterm ne passe ici que les adresses http(s) ; les autres schémas restent ignorés.
    linkHandler: {
      activate: (_e, url) => {
        if (/^https?:\/\//i.test(url)) window.open(url);
      },
    },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  const search = new SearchAddon.SearchAddon();
  term.loadAddon(search);
  const serialize = new SerializeAddon.SerializeAddon();
  term.loadAddon(serialize);
  search.onDidChangeResults(({ resultIndex, resultCount }) => {
    if (s.id === state.activeId) $('#find-count').textContent = resultCount ? `${resultIndex + 1}/${resultCount}` : 'Aucun';
  });
  term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, url) => window.open(url)));
  const el = document.createElement('div');
  el.className = 'term';
  el.innerHTML = '<div class="pane-head"><span class="pane-name"></span><button class="pane-close" title="Fermer le panneau">✕</button></div>';
  el.querySelector('.pane-close').addEventListener('click', (e) => {
    e.stopPropagation();
    closePane(s.id);
  });
  // Un clic dans le terminal active le panneau. Pas dans son en-tête : le ✕ d'un panneau inactif l'activerait avant
  // de le fermer, et c'est un voisin qui deviendrait actif au lieu du panneau qui l'était.
  el.addEventListener('mousedown', (e) => !e.target.closest('.pane-head') && panes.includes(s.id) && state.activeId !== s.id && activate(s.id));
  $('#terminals').appendChild(el);
  term.open(el);
  if (st.gpu) enableGpu(term);
  // Terminal où Claude tournait : startSession choisit, selon que Claude reprend ou non.
  if (!s.claudeLive) restoreBuffer(s, term);
  // Un fichier ou dossier glissé dans le terminal y colle son chemin.
  el.addEventListener('dragover', (e) => e.dataTransfer.types.includes('Files') && e.preventDefault());
  el.addEventListener('drop', (e) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    const shell = shells.find((x) => x.id === s.shell) || shells[0];
    const quote = (p) => (!/[\s'"()&;$`]/.test(p) ? p : shell?.family === 'posix' ? quotePosix(p) : `"${p}"`);
    api.write(s.id, [...e.dataTransfer.files].map((f) => quote(api.pathForFile(f))).join(' ') + ' ');
    term.focus();
  });
  term.attachCustomKeyEventHandler((e) => terminalKey(e, s.id));
  term.onData((data) => {
    rt.lastInput = Date.now();
    clearAttention(s.id);
    // Premier message envoyé dans une sandbox créée ici : --continue a désormais une conversation à reprendre.
    if (s.sbx?.talked === false && data.includes('\r')) {
      s.sbx.talked = true;
      save();
    }
    api.write(s.id, data);
  });
  term.onResize(({ cols, rows }) => {
    rt.lastResize = Date.now();
    api.resize(s.id, cols, rows);
  });
  // Sonnerie et notifications envoyées par les programmes (OSC 9 iTerm2, OSC 777 Ghostty, OSC 99 kitty).
  term.onBell(() => attention(s.id, 'Le terminal te signale quelque chose'));
  term.parser.registerOscHandler(7, (uri) => {
    const m = /^file:\/\/[^/]*(\/.*)$/.exec(uri);
    if (m) setLiveCwd(s.id, decodeURIComponent(m[1]).replace(/^\/([A-Za-z]:)/, '$1'));
    return true;
  });
  term.parser.registerOscHandler(9, (text) => {
    // L'invite annonce son dossier : le shell a repris la main, Claude ne tourne plus (son titre « ✳ » peut rester).
    if (text.startsWith('9;')) return setInClaude(s, rt, false), setLiveCwd(s.id, text.slice(2).replace(/^"|"$/g, '')), true;
    if (/^\d+;/.test(text)) return false;
    attention(s.id, text);
    return true;
  });
  term.parser.registerOscHandler(777, (text) => {
    const [kind, title, body] = text.split(';');
    if (kind === 'notify') attention(s.id, body || title);
    return true;
  });
  // Une application peut remplir le presse-papiers (OSC 52) : Claude Code le fait à chaque sélection à la souris.
  term.parser.registerOscHandler(52, (data) => {
    const text = clipboardFromOsc(data);
    if (text !== null) api.copy(text);
    return true;
  });
  term.parser.registerOscHandler(99, (text) => (attention(s.id, text.split(';').pop()), true));
  term.onTitleChange((title) => {
    // Claude Code tourne dans ce terminal tant que son titre commence par son symbole (« ✳ … ») ; il le vide en quittant.
    setInClaude(s, rt, CLAUDE_TITLE.test(title.trim()));
    applyClaudeTitle(s.id, title);
  });
  rt = { term, fit, search, serialize, el, running: false, unread: false, exited: false, busy: false, attention: false };
  runtime.set(s.id, rt);
  new ResizeObserver(() => el.classList.contains('visible') && safeFit(rt)).observe(el);
  return rt;
}

// Claude tourne-t-il dans ce terminal ? Gardé dans claudeLive pour le prochain lancement, figé à la fermeture de Younesh.
function setInClaude(s, rt, on) {
  rt.inClaude = on;
  if (s?.kind === 'shell' && !!s.claudeLive !== on) {
    s.claudeLive = on;
    save();
  }
}

// Contenu de la session précédente, réaffiché une seule fois.
function restoreBuffer(s, term) {
  if (!savedBuffers[s.id]) return;
  if (keepsBuffer(s)) {
    term.write(savedBuffers[s.id]);
    term.write('\r\n\x1b[2m──── session précédente ────\x1b[0m\r\n');
  }
  delete savedBuffers[s.id];
}

// Rendu par la carte graphique ; si le contexte WebGL est perdu, xterm repasse au rendu normal.
function enableGpu(term) {
  try {
    const gpu = new WebglAddon.WebglAddon();
    gpu.onContextLoss(() => gpu.dispose());
    term.loadAddon(gpu);
  } catch {}
}

// Un terminal classique rouvre là où il en était. Claude reste dans son dossier d'origine, dont dépend la reprise.
function followsCwd(s) {
  return s.kind === 'shell' && !s.helper && !s.command?.trim();
}

// PowerShell annonce son dossier à chaque invite (voir shellLaunch).
const PS_ANNOUNCE_CWD = "$global:__younesh_prompt=$function:prompt;function global:prompt{try{if($PWD.Provider.Name -eq 'FileSystem'){[Console]::Write(('{0}]9;9;{1}{0}\\' -f [char]27,$PWD.ProviderPath))}}catch{};& $global:__younesh_prompt}";

async function pollCwds() {
  for (const s of state.sessions) {
    if (followsCwd(s) && runtime.get(s.id)?.running) setLiveCwd(s.id, await api.ptyCwd(s.id));
  }
}

function setLiveCwd(id, dir) {
  const rt = runtime.get(id);
  if (!rt || !dir || rt.cwd === dir) return;
  rt.cwd = dir;
  const s = sessionById(id);
  if (s && followsCwd(s) && s.cwd !== dir) {
    s.cwd = dir;
    save();
  }
  refreshBranches();
  if (id === state.activeId) updateTopbar();
}

async function refreshBranches() {
  const dirs = [...new Set(state.sessions.filter((s) => !s.ssh).map(cwdOf).filter(Boolean))];
  if (!dirs.length) return;
  const next = await api.gitBranches(dirs);
  if (dirs.every((d) => next[d] === branches[d]) && Object.keys(next).length === Object.keys(branches).length) return;
  branches = next;
  render();
  updateTopbar();
}

function attention(id, message) {
  const rt = runtime.get(id);
  const s = sessionById(id);
  if (!rt || !s || (id === state.activeId && document.hasFocus())) return;
  rt.attentionAt = Date.now();
  if (rt.attention) return;
  rt.attention = true;
  updateDot(id);
  render();
  api.flash();
  if (settings().notify) {
    const n = new Notification(s.name, { body: message || 'Nouvelle activité' });
    n.onclick = () => {
      api.focusWindow();
      activate(id);
    };
  }
}

function clearAttention(id) {
  const rt = runtime.get(id);
  if (!rt?.attention) return;
  rt.attention = false;
  updateDot(id);
  render();
}

function jumpToAttention() {
  let best = null;
  for (const [id, rt] of runtime) if (rt.attention && (!best || rt.attentionAt > best.at)) best = { id, at: rt.attentionAt };
  if (best) activate(best.id);
}

// ---------- Sélecteur rapide ----------

const lastUsed = new Map(); // id -> date de dernière ouverture
let paletteItems = [];
let paletteIndex = 0;

function paletteActions() {
  return [
    { label: 'Nouvelle discussion', hint: 'Ctrl+Maj+T', run: () => openNewDialog() },
    { label: 'Nouvelle discussion Claude', hint: 'Ctrl+Maj+N', run: () => openNewDialog({ kind: 'claude' }) },
    { label: 'Terminal dans le dossier personnel', hint: 'Ctrl+Maj+Q', run: homeTerminal },
    { label: 'Nouvelle sandbox', run: () => openSbxNew() },
    { label: 'Ouvrir une sandbox existante', run: () => openSbxExisting() },
    { label: 'Préparer le poste pour sbx', run: openSbxSetup },
    { label: 'Configurer sbx', run: openSbxConfig },
    ...(sbxReady(sessionById(state.activeId)) ? [{ label: 'Réseau et commandes sbx de la sandbox', run: () => openSbxCommands(sessionById(state.activeId)) }] : []),
    ...(sshEnabled() ? [
      { label: 'Nouvelle connexion SSH', run: () => openSshDialog() },
      { label: 'Importer les serveurs de ~/.ssh/config', run: () => openSshImport() },
      { label: 'Tunnels SSH', run: () => openTunnels() },
      { label: 'Nouveau tunnel SSH', run: () => openTunnelForm() },
    ] : []),
    { label: 'Nouveau dossier', hint: 'Ctrl+Maj+D', run: () => createFolder() },
    { label: 'Chercher dans le terminal', hint: 'Ctrl+Maj+F', run: openFind },
    { label: panes.length ? 'Revenir à une seule discussion' : 'Discussions côte à côte', hint: 'Ctrl+Maj+E', run: toggleSplit },
    ...(panes.length ? [
      { label: 'Panneau suivant', hint: 'Ctrl+Maj+Pg suiv', run: () => cyclePane(1) },
      { label: 'Panneau précédent', hint: 'Ctrl+Maj+Pg préc', run: () => cyclePane(-1) },
    ] : []),
    { label: 'Discussion qui attend', hint: 'Ctrl+Maj+U', run: jumpToAttention },
    { label: 'Renommer la discussion', hint: 'F2', run: () => state.activeId && startRename('session', state.activeId) },
    { label: 'Fermer la discussion', hint: 'Ctrl+Maj+W', run: () => state.activeId && closeSession(state.activeId) },
    { label: 'Rouvrir la dernière discussion fermée', hint: 'Ctrl+Maj+R', run: reopenClosed },
    { label: 'Afficher ou masquer la barre latérale', hint: 'Ctrl+Maj+B', run: toggleSidebar },
    { label: 'Réglages', run: openSettings },
    { label: 'Exporter mes dossiers et réglages', run: exportBackup },
    { label: 'Importer une sauvegarde', run: importBackup },
  ];
}

// Score de correspondance floue : les lettres de la recherche dans l'ordre, bonus si consécutives ou en début de mot.
function fuzzy(query, text) {
  if (!query) return 1;
  const plain = (str) => str.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const q = plain(query);
  const t = plain(text);
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    const i = t.indexOf(ch, ti);
    if (i < 0) return 0;
    score += 1 + (i === prev + 1 ? 3 : 0) + (i === 0 || /[\s·/\\_-]/.test(t[i - 1]) ? 2 : 0);
    prev = i;
    ti = i + 1;
  }
  return score;
}

function openPalette() {
  closeMenu();
  $('#palette').hidden = false;
  $('#palette-input').value = '';
  renderPalette();
  $('#palette-input').focus();
}

function closePalette(refocus = true) {
  $('#palette').hidden = true;
  if (refocus) runtime.get(state.activeId)?.term.focus();
}

function renderPalette() {
  const q = $('#palette-input').value.trim();
  const sessions = state.sessions.map((s) => {
    const folder = folderById(s.folderId)?.name;
    const branch = branches[cwdOf(s)];
    const text = [s.name, folder, branch, shortPath(cwdOf(s))].filter(Boolean).join(' · ');
    const rt = runtime.get(s.id);
    return { session: s, label: s.name, sub: [folder, branch && '⎇ ' + branch, shortPath(cwdOf(s))].filter(Boolean).join('  ·  '), score: fuzzy(q, text) + (rt?.attention ? 50 : 0), recent: lastUsed.get(s.id) || 0, run: () => activate(s.id) };
  });
  const actions = paletteActions().map((a) => ({ ...a, action: true, score: fuzzy(q, a.label) }));
  paletteItems = [
    ...sessions.filter((x) => x.score > 0).sort((a, b) => b.score - a.score || b.recent - a.recent),
    ...actions.filter((x) => x.score > 0 && (q || x.label.startsWith('Nouvelle'))).sort((a, b) => b.score - a.score),
  ].slice(0, 30);
  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));
  if (!q) paletteIndex = paletteItems[0]?.session?.id === state.activeId && paletteItems.length > 1 ? 1 : 0;
  const list = $('#palette-list');
  list.innerHTML = '';
  paletteItems.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = 'palette-item' + (i === paletteIndex ? ' selected' : '');
    const s = item.session;
    const rt = s && runtime.get(s.id);
    row.innerHTML = `<span class="kind">${s ? KIND_ICON[s.kind] || '›_' : '⌘'}</span><div class="info"><div class="name"></div>${item.sub ? '<div class="sub"></div>' : ''}</div>${item.hint ? `<kbd>${item.hint}</kbd>` : ''}${rt?.attention ? '<span class="dot attention"></span>' : ''}`;
    row.querySelector('.name').textContent = item.label;
    if (item.sub) row.querySelector('.sub').textContent = item.sub;
    if (s && colorOf(s)) row.querySelector('.kind').style.color = colorOf(s);
    row.addEventListener('mousemove', () => {
      if (paletteIndex === i) return;
      paletteIndex = i;
      list.querySelectorAll('.palette-item').forEach((r, j) => r.classList.toggle('selected', j === i));
    });
    row.addEventListener('click', () => runPalette(i));
    list.appendChild(row);
  });
  if (!paletteItems.length) list.innerHTML = '<div class="palette-empty">Aucun résultat</div>';
}

function runPalette(i) {
  const item = paletteItems[i];
  if (!item) return;
  closePalette(!item.action);
  item.run();
}

function movePalette(delta) {
  if (!paletteItems.length) return;
  paletteIndex = (paletteIndex + delta + paletteItems.length) % paletteItems.length;
  const rows = $('#palette-list').querySelectorAll('.palette-item');
  rows.forEach((r, j) => r.classList.toggle('selected', j === paletteIndex));
  rows[paletteIndex]?.scrollIntoView({ block: 'nearest' });
}

// ---------- Recherche dans le terminal ----------

const FIND_DECORATIONS = { matchBackground: '#3a4a7a', activeMatchBackground: '#ff9f43', matchOverviewRuler: '#7c9cff', activeMatchColorOverviewRuler: '#ff9f43' };
let findCase = false;

function openFind() {
  const rt = runtime.get(state.activeId);
  if (!rt) return;
  $('#findbar').hidden = false;
  const selection = rt.term.getSelection();
  if (selection && !selection.includes('\n')) $('#find-input').value = selection;
  $('#find-input').focus();
  $('#find-input').select();
  find(1, true);
}

function closeFind() {
  $('#findbar').hidden = true;
  const rt = runtime.get(state.activeId);
  rt?.search.clearDecorations();
  rt?.term.focus();
}

function find(dir, incremental = false) {
  const rt = runtime.get(state.activeId);
  const q = $('#find-input').value;
  if (!rt) return;
  if (!q) {
    rt.search.clearDecorations();
    $('#find-count').textContent = '';
    return;
  }
  const opts = { caseSensitive: findCase, incremental, decorations: FIND_DECORATIONS };
  if (dir > 0) rt.search.findNext(q, opts);
  else rt.search.findPrevious(q, opts);
}

// Seuls les terminaux classiques et SSH sont gardés : Claude et la sandbox réaffichent déjà leur conversation.
function collectBuffers() {
  if (!settings().restore) return {};
  const out = { ...savedBuffers };
  for (const [id, rt] of runtime) {
    const s = sessionById(id);
    if (keepsBuffer(s)) out[id] = rt.serialize.serialize({ scrollback: RESTORE_LINES });
  }
  // Une discussion d'aide (préparation du poste, installation) n'est jamais gardée, ni ce qu'une version
  // précédente en avait gardé : une commande avec un secret y était tapée en clair.
  for (const id of Object.keys(out)) if (!keepsBuffer(sessionById(id) || state.closed.find((c) => c.id === id))) delete out[id];
  return out;
}

function safeFit(rt) {
  try { rt.fit.fit(); } catch {}
}

function quotePosix(str) {
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

// Chemin entre guillemets, selon le shell : il peut contenir espace, apostrophe ou accent (C:\Users\Prénom Nom).
function quoteFor(shell, p) {
  if (shell.family === 'powershell') return `'${p.replace(/'/g, "''")}'`;
  if (shell.family === 'cmd') return `"${p}"`;
  return quotePosix(p);
}

// Ce que Younesh lance pour Claude, avec son hook quand la discussion le reçoit.
function claudeCall(shell, rest) {
  return info.claude ? `claude --settings ${quoteFor(shell, info.claude.hook)} ${rest}` : `claude ${rest}`;
}

// Commande lancée à l'ouverture de la discussion, ou null pour un shell nu.
// found : la conversation de la discussion, { id, exists }, pour celles qui reçoivent le hook (claudeFind).
function startupCommand(s, shell, hasGit, found) {
  if (s.kind === 'claude') {
    const extra = s.claudeArgs ? ' ' + s.claudeArgs : '';
    // Reprise seulement si Claude a le transcript de la conversation : sinon, « No conversation found ».
    // PowerShell : claude y est une fonction, après laquelle $? reste vrai ; $LASTEXITCODE garde le code de claude.
    if (found?.id) {
      const fresh = claudeCall(shell, `--session-id ${found.id}${extra}`);
      if (!found.exists) return fresh;
      const resume = claudeCall(shell, `--resume ${found.id}${extra}`);
      return shell.family === 'powershell' ? `${resume}; if ($LASTEXITCODE) { ${fresh} }` : `${resume} || ${fresh}`;
    }
    if (!s.claudeStarted) return `claude --session-id ${s.claudeId}${extra}`;
    const resume = `claude --resume ${s.claudeId}${extra}`;
    const fresh = `claude --session-id ${s.claudeId}${extra}`;
    return shell.family === 'powershell' ? `${resume}; if ($LASTEXITCODE) { ${fresh} }` : `${resume} || ${fresh}`;
  }
  if (s.kind === 'sandbox' && s.sbx) return sbxStartup(s, shell, hasGit);
  if (s.kind === 'sandbox') {
    const tpl = settings().sandboxCommand?.trim();
    return tpl ? tpl.replaceAll('{dossier}', `"${s.cwd}"`) : null;
  }
  // Terminal où Claude tournait à la fermeture de Younesh : Claude reprend, après la commande de la discussion.
  const parts = [s.command?.trim(), resumesClaude(s, found) && claudeCall(shell, `--resume ${found.id}`)].filter(Boolean);
  return parts.join(shell.family === 'cmd' ? ' & ' : '; ') || null;
}

function resumesClaude(s, found) {
  return s.kind === 'shell' && !!s.claudeLive && !!found?.id && !!found.exists;
}

// Discussion locale qui reçoit le hook de Claude. Ni SSH, ni sandbox (sbx reprend avec --continue),
// ni WSL : leur claude est celui d'une autre machine. Ni les discussions d'aide de Younesh.
function hooked(s, shell) {
  return !!info.claude && (s.kind === 'claude' || s.kind === 'shell') && !s.ssh && !s.helper && !!shell && shell.id !== 'wsl';
}

// PowerShell : fonction claude définie après le profil de l'utilisateur, qui ajoute le hook de Younesh.
// Programme d'abord (claude.exe, claude.cmd de npm), puis claude.ps1, que la stratégie d'exécution peut bloquer.
// Une entrée pipée (Get-Content f | claude -p …) est transmise ; sinon rien, pour que claude garde le terminal.
// Aucun guillemet double : node-pty les échapperait en \".
const PS_CLAUDE = "function global:claude { $c = @(Get-Command claude -CommandType Application -ErrorAction SilentlyContinue) + @(Get-Command claude -CommandType ExternalScript -ErrorAction SilentlyContinue) | Select-Object -First 1; if (-not $c) { Write-Error 'claude introuvable'; return }; if ($args -contains '--settings' -or $args -like '--settings=*' -or -not $env:YOUNESH_CLAUDE_SETTINGS) { if ($MyInvocation.ExpectingInput) { $input | & $c.Source @args } else { & $c.Source @args } } else { if ($MyInvocation.ExpectingInput) { $input | & $c.Source --settings $env:YOUNESH_CLAUDE_SETTINGS @args } else { & $c.Source --settings $env:YOUNESH_CLAUDE_SETTINGS @args } } }";
// cmd : une macro doskey, qui ne s'applique qu'à ce qui est tapé en début de ligne. Pas de .cmd relais :
// Ctrl+C y ferait demander « Terminer le programme de commandes (O/N) ? ».
const CMD_CLAUDE = 'doskey claude=claude --settings "%YOUNESH_CLAUDE_SETTINGS%" $*';

const shellName = (shell) => basename(shell.path).replace(/\.exe$/i, '').toLowerCase();

// Arguments et environnement du shell : intégration de Claude, annonce du dossier, puis commande de démarrage,
// après laquelle le shell reste ouvert.
// announce : à chaque invite, le shell annonce son dossier (OSC 9;9), ce que PowerShell, cmd et Git Bash ne font pas seuls.
// Hors de Windows, zsh ne peut pas être configuré de l'extérieur : le dossier est lu sur son processus.
// integrate : un claude tapé à la main reçoit le hook. zsh passe par ZDOTDIR, posé par main.js ; fish et WSL, rien.
function shellLaunch(shell, cmd, { announce = false, integrate = false } = {}) {
  const env = {};
  if (shell.family === 'powershell') {
    const parts = [integrate && PS_CLAUDE, announce && PS_ANNOUNCE_CWD, cmd].filter(Boolean);
    return { args: parts.length ? [...shell.args, '-NoExit', '-Command', parts.join('; ')] : shell.args, env };
  }
  if (shell.family === 'cmd') {
    if (announce) env.PROMPT = '$e]9;9;$P$e\\$P$G';
    // Ligne de commande déjà prête : node-pty la passe telle quelle, sans échapper les guillemets.
    // /S : cmd retire seulement le premier et le dernier guillemet.
    const parts = [integrate && CMD_CLAUDE, cmd].filter(Boolean);
    return { args: parts.length ? `/S /K "${parts.join(' & ')}"` : shell.args, env };
  }
  if (shell.id === 'wsl') return { args: cmd ? ['-e', 'bash', '-lic', `${cmd}; exec bash -li`] : shell.args, env };
  if (announce && shell.id === 'gitbash') env.PROMPT_COMMAND = "printf '\\033]9;9;%s\\033\\\\' \"$(pwd -W)\"";
  let args = shell.args;
  let relaunch = '';
  if (integrate && shellName(shell) === 'bash' && info.claude.bashrc) {
    // bash ne lit pas --rcfile en shell de connexion : le bashrc de Younesh charge alors lui-même les fichiers de connexion.
    const login = args.some((a) => a === '--login' || a === '-l');
    const rcfile = info.platform === 'win32' ? info.claude.bashrc.replace(/\\/g, '/') : info.claude.bashrc;
    args = ['--rcfile', rcfile, ...args.filter((a) => a !== '--login' && a !== '-l')];
    if (login) env.YOUNESH_BASH_LOGIN = '1';
  }
  // zsh remet le ZDOTDIR de l'utilisateur en fin de démarrage : le shell relancé doit repasser par celui de Younesh.
  if (integrate && shellName(shell) === 'zsh' && info.claude.zdotdir) relaunch = `export ZDOTDIR=${quotePosix(info.claude.zdotdir)}; `;
  if (!cmd) return { args, env };
  const word = (a) => (/^[\w.,:=+\/-]+$/.test(a) ? a : quotePosix(a));
  return { args: [...args, '-i', '-c', `${cmd}; ${relaunch}exec ${quotePosix(shell.path)} ${args.map(word).join(' ')}`], env };
}

async function startSession(s) {
  const rt = ensureTerminal(s);
  rt.el.querySelector('.exit-bar')?.remove();
  const shell = shells.find((x) => x.id === s.shell) || shells[0];
  if (!shell && s.kind !== 'ssh') {
    rt.term.writeln('\x1b[31mAucun shell trouvé sur ce PC.\x1b[0m');
    return;
  }
  const hasGit = s.sbx && !s.sbx.created ? await api.hasGit(s.cwd) : undefined;
  // Fichiers d'intégration revérifiés au lancement d'une discussion qui peut les recevoir : un fichier disparu
  // n'est plus utilisé (main.js ne les réécrit qu'au démarrage de Younesh).
  if (hooked(s, shell)) info.claude = await api.claudeFiles().catch(() => null);
  const integrate = hooked(s, shell);
  // Conversation à reprendre : le dernier id noté par le hook, sinon celui que Younesh a donné à la discussion.
  const found = integrate && (s.kind === 'claude' || s.claudeLive) ? await api.claudeFind(s.id, s.kind === 'claude' ? s.claudeId : null).catch(() => null) : null;
  if (s.kind === 'claude' && found?.id && found.id !== s.claudeId) {
    s.claudeId = found.id;
    save();
  }
  // Claude qui reprend redessine sa conversation : l'ancien contenu du terminal ferait doublon.
  if (resumesClaude(s, found)) {
    delete savedBuffers[s.id];
  } else {
    restoreBuffer(s, rt.term);
    // Terminal relancé sans Claude.
    setInClaude(s, rt, false);
  }
  // Une connexion SSH lance ssh sans shell autour : quand elle se ferme, la barre propose de se reconnecter.
  const run = s.kind === 'ssh' ? { program: 'ssh', args: sshArgs(s.ssh), cwd: info.home }
    : { shellPath: shell.path, cwd: s.cwd, ...shellLaunch(shell, startupCommand(s, shell, hasGit, found), { announce: followsCwd(s), integrate }) };
  safeFit(rt);
  rt.running = true;
  rt.exited = false;
  updateDot(s.id);
  // Les secrets d'une étape vont dans l'environnement du shell, une seule fois : jamais tapés ni enregistrés.
  // withSecrets : ce shell a reçu des secrets, sbxHelper le relancera à neuf avant de le réutiliser.
  const secrets = secretEnvs.get(s.id);
  const env = { ...run.env, ...secrets };
  secretEnvs.delete(s.id);
  rt.withSecrets = !!secrets;
  try {
    // sandbox : sous Windows, main.js surveille les git bloqués tant que ce terminal tourne.
    // claude : main.js pose les variables du hook (fichier d'id, réglages) et, pour zsh, ZDOTDIR.
    await api.spawn({ id: s.id, ...run, env, cols: rt.term.cols, rows: rt.term.rows, sandbox: s.kind === 'sandbox', claude: integrate });
    if (s.kind === 'sandbox' && s.sbx) sbxShowLoading(rt, s.sbx.created ? 'Démarrage de la sandbox' : 'Création de la sandbox');
    if (s.kind === 'claude' && !s.claudeStarted) {
      s.claudeStarted = true;
      save();
    }
    if (s.sbx && !s.sbx.created) {
      s.sbx.created = true;
      save();
      if (s.id === state.activeId) updateTopbar();
    }
    // Commande tapée pour l'utilisateur (sans Entrée quand il doit d'abord attendre quelque chose).
    // Une commande qui attend un secret n'est tapée que si ce lancement a reçu les variables.
    if (s.prefill) {
      const { text, enter, secret } = s.prefill;
      delete s.prefill;
      save();
      if (!secret || secrets) setTimeout(() => api.write(s.id, text + (enter ? '\r' : '')), 1500);
    }
  } catch (err) {
    rt.running = false;
    rt.term.writeln(s.kind === 'ssh'
      ? '\x1b[31mssh est introuvable sur ce PC. Installe le « Client OpenSSH » : Paramètres › Système › Fonctionnalités facultatives.\x1b[0m'
      : `\x1b[31mImpossible de lancer ${shell.name} : ${err.message}\x1b[0m`);
    updateDot(s.id);
  }
}

function showExitBar(id, code) {
  const rt = runtime.get(id);
  if (!rt) return;
  rt.el.querySelector('.exit-bar')?.remove();
  const bar = document.createElement('div');
  bar.className = 'exit-bar';
  const ssh = sessionById(id)?.kind === 'ssh';
  bar.innerHTML = `<span>${ssh ? 'Connexion fermée' : 'Processus terminé'}${code ? ` (code ${code})` : ''}</span>`;
  const restart = button(ssh ? 'Se reconnecter' : 'Relancer', 'primary', () => startSession(sessionById(id)));
  const close = button('Fermer', '', () => closeSession(id, true));
  bar.append(restart, close);
  rt.el.appendChild(bar);
}

// Écriture seule : la demande de lecture (« ? ») reste sans réponse, un programme ne lit jamais le presse-papiers.
function clipboardFromOsc(data) {
  const m = /^(c?);([A-Za-z0-9+/]+={0,2})$/.exec(data);
  if (!m) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

function terminalKey(e, id) {
  // Maj+Entrée = retour à la ligne dans Claude Code, aussi quand on l'a lancé à la main dans un shell.
  // Ailleurs, on laisse passer la touche : Échap+Entrée effacerait la ligne de PowerShell.
  if (e.key === 'Enter' && !e.altKey && (e.shiftKey || (!isMac() && e.ctrlKey)) && (sessionById(id)?.kind === 'claude' || runtime.get(id)?.inClaude)) {
    // Sans preventDefault, xterm envoie aussi un Entrée au keypress qui suit, et Claude soumet la ligne.
    e.preventDefault();
    if (e.type === 'keydown') api.write(id, '\x1b\r');
    return false;
  }
  if (e.type !== 'keydown') return true;
  const term = runtime.get(id)?.term;
  const mod = isMac() ? e.metaKey : e.ctrlKey;
  const key = e.key.toLowerCase();
  // Copier / coller façon Windows Terminal.
  if (mod && !e.altKey && key === 'c' && (e.shiftKey || isMac() || term.hasSelection())) {
    if (term.hasSelection()) {
      api.copy(term.getSelection());
      term.clearSelection();
    }
    return false;
  }
  if (mod && !e.altKey && key === 'v') {
    e.preventDefault();
    term.paste(api.paste());
    return false;
  }
  if (isShortcut(e)) return false;
  return true;
}

// ---------- Discussions ----------

function activate(id) {
  const s = sessionById(id);
  if (!s) return;
  // Côte à côte, la discussion choisie prend la place de celle du panneau actif.
  panes = paneReplace(panes, state.activeId, id);
  state.activeId = id;
  if (!$('#findbar').hidden) closeFind();
  const rt = ensureTerminal(s);
  // Les autres panneaux aussi : au redémarrage, ils n'ont pas encore de terminal.
  const others = panes.map(sessionById).filter((x) => x && x.id !== id);
  others.forEach(ensureTerminal);
  layout();
  rt.unread = false;
  rt.attention = false;
  lastUsed.set(id, Date.now());
  $('#empty').hidden = true;
  // Démarrés une fois placés : le terminal a déjà sa taille quand le shell se lance.
  [s, ...others].forEach(wake);
  requestAnimationFrame(() => {
    safeFit(rt);
    rt.term.focus();
  });
  updateTopbar();
  render();
  save();
}

// Terminal de la discussion, démarré s'il est encore en veille (une seule fois, même appelé deux fois de suite).
function wake(s) {
  const rt = ensureTerminal(s);
  if (!rt.running && !rt.exited && !rt.waking) {
    rt.waking = true;
    startSession(s).finally(() => (rt.waking = false));
  }
  return rt;
}

// ---------- Panneaux (jusqu'à 4 discussions visibles) ----------

const PANES_MAX = 4;
const paneClamp = (v) => (Number.isFinite(v) ? Math.max(20, Math.min(80, v)) : 50);

// Ajoute id à côté. Sans panneau : la discussion active et id. Au-delà de 4 : id remplace le panneau actif.
function paneAdd(list, activeId, id) {
  if (list.includes(id)) return list;
  if (!list.length) return activeId && activeId !== id ? [activeId, id] : list;
  if (list.length < PANES_MAX) return [...list, id];
  return paneReplace(list, activeId, id);
}

// id prend la place du panneau actif (clic dans la barre de gauche). Déjà visible : rien ne bouge.
function paneReplace(list, activeId, id) {
  if (!list.length || list.includes(id)) return list;
  const i = Math.max(0, list.indexOf(activeId));
  return list.map((x, j) => (j === i ? id : x));
}

// Retire un panneau ; s'il n'en reste qu'un, on revient à une seule discussion.
function paneRemove(list, id) {
  const rest = list.filter((x) => x !== id);
  return rest.length >= 2 ? rest : [];
}

// Panneaux enregistrés : ceux dont la discussion existe encore, sans doublon, 4 au plus ; au moins 2, sinon aucun.
function paneRestore(ids, exists) {
  if (!Array.isArray(ids)) return [];
  const kept = [...new Set(ids.filter((id) => typeof id === 'string' && exists(id)))].slice(0, PANES_MAX);
  return kept.length >= 2 ? kept : [];
}

// Emplacement de chaque panneau, en % : x sépare les colonnes, y les lignes.
// 2 : gauche | droite. 3 : le premier à gauche sur toute la hauteur, les deux autres empilés à droite.
// 4 : en haut à gauche, en haut à droite, en bas à droite, puis en bas à gauche : passer de 3 à 4 ne déplace personne.
function paneBoxes(n, x = 50, y = 50) {
  const L = { left: 0, width: x };
  const R = { left: x, width: 100 - x };
  const full = { top: 0, height: 100 };
  const top = { top: 0, height: y };
  const bottom = { top: y, height: 100 - y };
  if (n === 2) return [{ ...L, ...full }, { ...R, ...full }];
  if (n === 3) return [{ ...L, ...full }, { ...R, ...top }, { ...R, ...bottom }];
  if (n === 4) return [{ ...L, ...top }, { ...R, ...top }, { ...R, ...bottom }, { ...L, ...bottom }];
  return [{ left: 0, width: 100, ...full }];
}

function layout() {
  const visible = panes.length ? panes : [state.activeId];
  const boxes = paneBoxes(panes.length, paneSplit.x, paneSplit.y);
  const box = $('#terminals');
  box.classList.toggle('split', panes.length > 1);
  box.dataset.panes = panes.length;
  for (const [id, rt] of runtime) {
    const i = panes.indexOf(id);
    rt.el.classList.toggle('visible', visible.includes(id));
    rt.el.classList.toggle('pane-focus', i >= 0 && id === state.activeId);
    const b = i >= 0 ? boxes[i] : null;
    // Un panneau garde un écart d'un pixel avec le séparateur, qui dessine le trait.
    Object.assign(rt.el.style, b ? { left: b.left + '%', top: b.top + '%', width: b.width + '%', height: b.height + '%' } : { left: '', top: '', width: '', height: '' });
    rt.el.querySelector('.pane-name').textContent = sessionById(id)?.name || '';
  }
  // Séparateur vertical dès deux panneaux ; horizontal dans la colonne de droite à trois, sur toute la largeur à quatre.
  $('#split-divider').style.left = paneSplit.x + '%';
  const h = $('#split-divider-h');
  h.hidden = panes.length < 3;
  h.style.top = paneSplit.y + '%';
  h.style.left = panes.length === 3 ? paneSplit.x + '%' : '0';
  requestAnimationFrame(() => visible.forEach((id) => runtime.get(id) && safeFit(runtime.get(id))));
}

// « Ouvrir à côté » : un panneau de plus tant qu'il y en a moins de 4, sinon à la place du panneau actif.
function openSplit(id) {
  const s = sessionById(id);
  if (!s || id === state.activeId) return;
  panes = paneAdd(panes, state.activeId, id);
  activate(id);
}

// Retire ce panneau seulement ; les autres se réarrangent.
function closePane(id) {
  if (!panes.includes(id)) return;
  const rest = panes.filter((x) => x !== id);
  panes = paneRemove(panes, id);
  const next = rest.includes(state.activeId) ? state.activeId : rest[0];
  if (next) return activate(next);
  layout();
  render();
  save();
}

function closeSplit() {
  panes = [];
  layout();
  render();
  save();
  runtime.get(state.activeId)?.term.focus();
}

// Ctrl+Maj+E : ouvre à côté la dernière discussion utilisée, ou revient à une seule discussion (celle du panneau actif).
function toggleSplit() {
  if (panes.length) return closeSplit();
  const other = [...lastUsed.entries()].filter(([id]) => id !== state.activeId && sessionById(id)).sort((a, b) => b[1] - a[1])[0]?.[0] || visibleOrder().find((id) => id !== state.activeId);
  if (other) openSplit(other);
}

// Panneau suivant (dir 1) ou précédent (-1), dans l'ordre des emplacements.
function cyclePane(dir) {
  if (panes.length < 2) return;
  const i = panes.indexOf(state.activeId);
  activate(panes[(i + dir + panes.length) % panes.length]);
}

function showEmpty() {
  state.activeId = null;
  $('#empty').hidden = false;
  updateTopbar();
}

function createSession(opts) {
  const st = settings();
  const s = {
    id: uid(),
    kind: opts.kind || 'shell',
    name: opts.name,
    shell: opts.shell || st.defaultShell,
    cwd: opts.cwd || st.defaultCwd,
    folderId: opts.folderId ?? null,
    command: opts.command || '',
    claudeArgs: opts.claudeArgs || '',
    color: null,
  };
  if (opts.sbx) s.sbx = { ...opts.sbx };
  if (opts.ssh) s.ssh = { ...opts.ssh };
  if (s.kind === 'claude') {
    s.claudeId = uid();
    s.claudeStarted = false;
  }
  if (!s.name) {
    const shellName = shells.find((x) => x.id === s.shell)?.name || 'Terminal';
    const label = { claude: 'Claude', sandbox: 'Sandbox' }[s.kind] || shellName;
    s.name = s.ssh ? sshTarget(s.ssh) : `${label} · ${basename(s.cwd)}`;
  }
  state.sessions.push(s);
  if (s.folderId) {
    const f = folderById(s.folderId);
    if (f) f.collapsed = false;
  }
  // background : ajoutée sans l'ouvrir (import de plusieurs serveurs SSH).
  if (opts.background) {
    render();
    save();
    return s;
  }
  activate(s.id);
  refreshBranches();
  return s;
}

function duplicateSession(id) {
  const s = sessionById(id);
  if (!s) return;
  const copy = createSession({ ...s, name: s.name + ' (copie)' });
  moveSession(copy.id, s.folderId, state.sessions.indexOf(s) + 1);
}

function closeSession(id, force) {
  const s = sessionById(id);
  if (!s) return;
  const rt = runtime.get(id);
  const running = !force && rt?.running;
  const linked = tunnelsOf(id);
  if ((running || linked.length) && !confirm(`Fermer « ${s.name} » ?${running ? ' Le processus en cours sera arrêté.' : ''}${linked.length ? ` Ses ${linked.length} tunnel(s) seront supprimés.` : ''}`)) return;
  linked.forEach(deleteTunnel);
  api.kill(id);
  const canReopen = !s.helper && !s.sbx?.removed;
  if (canReopen) {
    rememberClosed(s, rt);
    toast(`« ${s.name} » est fermée.`, 8000, { label: 'Rouvrir', run: reopenClosed });
  } else {
    api.claudeForget(id);
  }
  if (rt) {
    rt.term.dispose();
    rt.el.remove();
    runtime.delete(id);
  }
  const visible = visibleOrder();
  const idx = visible.indexOf(id);
  state.sessions = state.sessions.filter((x) => x.id !== id);
  if (panes.includes(id)) {
    const rest = panes.filter((x) => x !== id);
    panes = paneRemove(panes, id);
    if (state.activeId === id) {
      activate(rest[0]);
      render();
      save();
      return;
    }
    layout();
  }
  if (state.activeId === id) {
    const next = visible[idx + 1] || visible[idx - 1];
    if (next && next !== id) activate(next);
    else showEmpty();
  }
  render();
  save();
}

const CLOSED_MAX = 10;

// Contenu gardé d'une session à l'autre : shells et SSH, sauf les discussions d'aide de Younesh.
function keepsBuffer(s) {
  return (s?.kind === 'shell' || s?.kind === 'ssh') && !s.helper;
}

function rememberClosed(s, rt) {
  if (rt && settings().restore && keepsBuffer(s)) savedBuffers[s.id] = rt.serialize.serialize({ scrollback: RESTORE_LINES });
  state.closed.push(s);
  // Les plus anciennes ne peuvent plus être rouvertes : elles sont supprimées pour de bon.
  for (const old of state.closed.splice(0, Math.max(0, state.closed.length - CLOSED_MAX))) {
    delete savedBuffers[old.id];
    api.claudeForget(old.id);
  }
}

// Rouvre le dernier onglet fermé : son dossier, sa conversation Claude ou sa sandbox.
function reopenClosed() {
  const s = state.closed.pop();
  if (!s) return toast('Aucune discussion fermée à rouvrir.');
  if (s.folderId && !folderById(s.folderId)) s.folderId = null;
  state.sessions.push(s);
  activate(s.id);
  render();
  save();
}

function moveSession(id, folderId, index) {
  const s = sessionById(id);
  if (!s) return;
  const from = state.sessions.indexOf(s);
  state.sessions.splice(from, 1);
  if (index == null) index = state.sessions.length;
  else if (index > from) index -= 1;
  s.folderId = folderId;
  state.sessions.splice(Math.max(0, Math.min(index, state.sessions.length)), 0, s);
  render();
  save();
}

// Ordre d'affichage dans la barre latérale (dossiers puis sans dossier).
function visibleOrder() {
  const ids = [];
  for (const f of state.folders) {
    if (f.collapsed && !search) continue;
    for (const s of state.sessions) if (s.folderId === f.id && matches(s)) ids.push(s.id);
  }
  for (const s of state.sessions) if (!folderById(s.folderId) && matches(s)) ids.push(s.id);
  return ids;
}

function cycle(dir) {
  const ids = visibleOrder();
  if (!ids.length) return;
  const i = ids.indexOf(state.activeId);
  activate(ids[(i + dir + ids.length) % ids.length]);
}

// ---------- Dossiers ----------

// Démarre toutes les discussions d'un dossier sans changer de discussion active.
function launchFolder(f) {
  const items = state.sessions.filter((s) => s.folderId === f.id && !runtime.get(s.id)?.running);
  for (const s of items) {
    ensureTerminal(s);
    startSession(s);
  }
  toast(items.length ? `${items.length} discussion${items.length > 1 ? 's' : ''} lancée${items.length > 1 ? 's' : ''} dans « ${f.name} ».` : `Tout tourne déjà dans « ${f.name} ».`, 3000);
}

function stopFolder(f) {
  const items = state.sessions.filter((s) => s.folderId === f.id && runtime.get(s.id)?.running);
  if (items.length && confirm(`Arrêter les ${items.length} discussion(s) en cours dans « ${f.name} » ?`)) items.forEach((s) => api.kill(s.id));
}

function createFolder(rename = true) {
  const f = { id: uid(), name: 'Nouveau dossier', color: COLORS[(state.folders.length * 3) % COLORS.length], collapsed: false };
  state.folders.push(f);
  render();
  save();
  if (rename) startRename('folder', f.id);
  return f;
}

function deleteFolder(id) {
  const f = folderById(id);
  if (!f) return;
  const count = state.sessions.filter((s) => s.folderId === id).length;
  if (count && !confirm(`Supprimer le dossier « ${f.name} » ? Ses ${count} discussion(s) passeront dans « Sans dossier ».`)) return;
  for (const s of state.sessions) if (s.folderId === id) s.folderId = null;
  state.folders = state.folders.filter((x) => x.id !== id);
  render();
  save();
}

function moveFolder(id, index) {
  const from = state.folders.findIndex((f) => f.id === id);
  const [f] = state.folders.splice(from, 1);
  if (index > from) index -= 1;
  state.folders.splice(index, 0, f);
  render();
  save();
}

// ---------- Barre latérale ----------

function matches(s) {
  if (!search) return true;
  const q = search.toLowerCase();
  return s.name.toLowerCase().includes(q) || (s.cwd || '').toLowerCase().includes(q) || (folderById(s.folderId)?.name || '').toLowerCase().includes(q);
}

const FOLDER_SVG = (color) => `<svg class="folder-icon" viewBox="0 0 16 16"><path d="M1.5 3.2c0-.4.3-.7.7-.7h3.6l1.5 1.5h6.5c.4 0 .7.3.7.7v8.1c0 .4-.3.7-.7.7H2.2c-.4 0-.7-.3-.7-.7z" style="fill:${color || 'var(--muted-2)'}" fill-opacity=".9"/></svg>`;
const CHEV_SVG = '<svg class="chev" viewBox="0 0 12 12"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

function render() {
  const tree = $('#tree');
  const scroll = tree.scrollTop;
  tree.innerHTML = '';
  for (const f of state.folders) {
    const items = state.sessions.filter((s) => s.folderId === f.id && matches(s));
    if (search && !items.length && !f.name.toLowerCase().includes(search.toLowerCase())) continue;
    const el = document.createElement('div');
    el.className = 'folder' + (f.collapsed && !search ? ' collapsed' : '') + (f.color ? ' tinted' : '');
    el.dataset.folder = f.id;
    if (f.color) el.style.setProperty('--folder-color', f.color);
    const head = document.createElement('div');
    head.className = 'folder-head';
    head.draggable = true;
    const waiting = items.some((s) => runtime.get(s.id)?.attention);
    head.innerHTML = `${CHEV_SVG}${FOLDER_SVG(f.color)}<span class="name"></span>${waiting ? '<span class="dot attention" title="Une discussion attend ta réponse"></span>' : ''}<span class="count">${items.length}</span>`;
    head.querySelector('.name').textContent = f.name;
    const launch = button('▶', 'add', (e) => {
      e.stopPropagation();
      launchFolder(f);
    });
    launch.title = 'Tout lancer';
    head.appendChild(launch);
    const add = button('+', 'add', (e) => {
      e.stopPropagation();
      openNewDialog({ folderId: f.id });
    });
    add.title = 'Nouvelle discussion dans ce dossier';
    head.appendChild(add);
    head.addEventListener('click', () => {
      f.collapsed = !f.collapsed;
      render();
      save();
    });
    head.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      startRename('folder', f.id);
    });
    head.addEventListener('contextmenu', (e) => folderMenu(e, f));
    dragSource(head, { type: 'folder', id: f.id });
    dropFolderHead(head, f);
    el.appendChild(head);
    const body = document.createElement('div');
    body.className = 'folder-body';
    for (const s of items) body.appendChild(sessionEl(s));
    el.appendChild(body);
    tree.appendChild(el);
  }
  const unfiled = state.sessions.filter((s) => !folderById(s.folderId) && matches(s));
  const zone = document.createElement('div');
  zone.className = 'unfiled-zone';
  if (state.folders.length) {
    const label = document.createElement('div');
    label.className = 'unfiled-label';
    label.textContent = 'Sans dossier';
    zone.appendChild(label);
  }
  for (const s of unfiled) zone.appendChild(sessionEl(s));
  zone.style.minHeight = '48px';
  dropUnfiled(zone);
  tree.appendChild(zone);
  tree.scrollTop = scroll;
}

const KIND_ICON = { shell: '›_', claude: '✳', sandbox: '⧉', ssh: SSH_ICON };

function sessionEl(s) {
  const el = document.createElement('div');
  el.className = `session ${s.kind}` + (s.id === state.activeId ? ' active' : panes.includes(s.id) ? ' in-split' : '');
  el.dataset.session = s.id;
  el.draggable = true;
  const color = colorOf(s);
  if (color) el.style.setProperty('--folder-color', color);
  el.innerHTML = `<span class="kind">${KIND_ICON[s.kind] || '›_'}</span><div class="info"><div class="name"></div><div class="sub"></div></div><span class="dot"></span>`;
  el.querySelector('.name').textContent = s.name;
  const branch = s.ssh ? null : branches[cwdOf(s)];
  // Dans la liste : le nom et la branche en dessous (le serveur pour SSH). Le chemin reste dans la barre du haut et l'infobulle.
  const sub = el.querySelector('.sub');
  if (branch) sub.append(Object.assign(document.createElement('span'), { className: 'branch', textContent: '⎇ ' + branch }));
  if (s.ssh) {
    const open = tunnelsOf(s.id).filter(tunnelOpen).length;
    sub.textContent = sshLabel(s.ssh);
    if (open) sub.append(Object.assign(document.createElement('span'), { className: 'tunnels', textContent: `⇄ ${open}` }));
  }
  if (!sub.childNodes.length) sub.remove();
  if (s.color) el.querySelector('.kind').style.color = s.color;
  el.title = s.ssh ? `${s.name}\n${sshCommandLine(s.ssh)}` : `${s.name}\n${cwdOf(s) || ''}${branch ? `\nBranche : ${branch}` : ''}`;
  el.addEventListener('click', () => activate(s.id));
  el.addEventListener('dblclick', () => startRename('session', s.id));
  el.addEventListener('contextmenu', (e) => sessionMenu(e, s));
  el.addEventListener('auxclick', (e) => e.button === 1 && closeSession(s.id));
  dragSource(el, { type: 'session', id: s.id });
  dropSession(el, s);
  setDot(el.querySelector('.dot'), s.id);
  return el;
}

function setDot(dot, id) {
  const rt = runtime.get(id);
  dot.className = 'dot' + (rt?.attention ? ' attention' : rt?.unread ? ' unread' : rt?.running ? ' running' : rt?.exited ? ' exited' : '');
  dot.title = rt?.attention ? 'Attend ta réponse' : rt?.unread ? 'Nouvelle activité' : rt?.running ? 'En cours' : rt?.exited ? 'Terminé' : 'En veille — démarre au clic';
  dot.closest('.session')?.classList.toggle('attention', !!rt?.attention);
}

function updateDot(id) {
  const dot = document.querySelector(`.session[data-session="${id}"] .dot`);
  if (dot) setDot(dot, id);
  if (id === state.activeId) setDot($('#active-dot'), id);
}

// Claude connecté par clé d'API et non par l'abonnement : on propose une fois de taper /login dans cet onglet.
// Les anciennes versions affichent « API Usage Billing », les récentes « … · Claude API » dans l'en-tête
// (« Opus 5 with medium effort · Claude API »), là où un abonnement affiche « · Claude Pro » ou « · Claude Max ».
const API_BILLING = /API Usage Billing|·\s*Claude\s*API(?![\w-])/;
const CURSOR_RIGHT = /\x1b\[\d*C/g;

// Le terminal avance parfois le curseur au lieu d'écrire des espaces : on les remet avant de chercher.
function apiBilling(output) {
  return API_BILLING.test(output.replace(CURSOR_RIGHT, ' ').replace(ESCAPES, ''));
}

function watchApiBilling(s, rt, data) {
  if (!s || rt.loginOffered || !(s.kind === 'claude' || s.kind === 'sandbox')) return;
  // Recherche sur tout le bloc reçu (l'en-tête arrive au début d'un bloc d'un millier de caractères) ;
  // seule la fin est gardée, pour une mention coupée entre deux blocs.
  const text = (rt.billTail || '') + data;
  rt.billTail = text.slice(-300);
  if (!apiBilling(text)) return;
  rt.loginOffered = true;
  toast(`« ${s.name} » : Claude est facturé à l'API, pas sur ton abonnement.`, 60000, {
    label: 'Taper /login',
    run: () => {
      activate(s.id);
      api.write(s.id, '/login\r');
    },
  });
}

// Image d'une sandbox : celle choisie à la création, sinon celle que sbx a enregistrée (lue une fois par main.js).
const sbxImages = new Map();

function sbxImageLabel(s) {
  const p = s.sbx.projet;
  if (!sbxImages.has(p)) {
    sbxImages.set(p, null);
    api.sbxImage(p).then((img) => {
      // Fiche absente (sandbox pas encore créée) : on réessaiera au prochain affichage.
      if (img === null) sbxImages.delete(p);
      else sbxImages.set(p, img);
      if (img !== null && state.activeId === s.id) updateTopbar();
    });
  }
  const img = sbxImages.get(p) ?? s.sbx.image ?? null;
  return img === null ? 'non enregistrée' : img === '' ? 'par défaut' : img;
}

function updateTopbar() {
  const s = sessionById(state.activeId);
  $('#active-title').textContent = s ? s.name : '';
  const branch = s && !s.ssh && branches[cwdOf(s)];
  // SSH : le serveur, puis le dossier distant si son shell l'annonce (OSC 7).
  const remote = s?.ssh && runtime.get(s.id)?.cwd;
  const sbx = s?.sbx ? `  ·  sbx : ${s.sbx.projet}  ·  image : ${sbxImageLabel(s)}` : '';
  $('#active-path').textContent = !s ? '' : s.ssh ? sshLabel(s.ssh) + (remote ? `  ${remote}` : '') : shortPath(cwdOf(s)) + (branch ? `  ⎇ ${branch}` : '') + sbx;
  $('#active-dot').style.visibility = s ? 'visible' : 'hidden';
  $('#btn-sbx-cmds').hidden = !sbxReady(s);
  if (s) setDot($('#active-dot'), s.id);
  document.title = s ? `${s.name} — Younesh` : 'Younesh';
}

// Claude Code écrit le nom de la session dans le titre du terminal : « ✳ Nom », le symbole tourne
// pendant qu'il travaille. On reprend ce nom (après /rename par exemple). Les titres des shells
// (chemins, noms de programmes) commencent par une lettre et sont ignorés.
const CLAUDE_TITLE = /^[^\p{L}\p{N}\s]\s+(.+)$/u;

function claudeTitle(title) {
  const m = CLAUDE_TITLE.exec(title.trim());
  const name = m?.[1].trim();
  return name && name !== 'Claude Code' ? name : null;
}

function applyClaudeTitle(id, title) {
  const s = sessionById(id);
  const name = claudeTitle(title);
  // titleSeen évite de réécraser un nom choisi dans Younesh quand Claude renvoie le même titre à la reprise.
  if (!s || !name || name === s.titleSeen) return;
  s.titleSeen = name;
  s.name = name;
  save();
  updateTopbar();
  if (!document.querySelector('.rename-input')) render();
}

function startRename(type, id) {
  const sel = type === 'folder' ? `.folder[data-folder="${id}"] > .folder-head .name` : `.session[data-session="${id}"] .name`;
  const span = document.querySelector(sel);
  if (!span) return;
  const obj = type === 'folder' ? folderById(id) : sessionById(id);
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.value = obj.name;
  span.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    if (commit && input.value.trim()) obj.name = input.value.trim();
    render();
    updateTopbar();
    save();
    if (type === 'session' && id === state.activeId) runtime.get(id)?.term.focus();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('dblclick', (e) => e.stopPropagation());
}

// ---------- Glisser-déposer ----------

let dragData = null;

function dragSource(el, data) {
  el.addEventListener('dragstart', (e) => {
    e.stopPropagation();
    dragData = data;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', data.id);
    requestAnimationFrame(() => el.classList.add('dragging'));
  });
  el.addEventListener('dragend', () => {
    dragData = null;
    el.classList.remove('dragging');
    clearDropMarks();
  });
}

function clearDropMarks() {
  document.querySelectorAll('.drop-into, .drop-before, .drop-after').forEach((x) => x.classList.remove('drop-into', 'drop-before', 'drop-after'));
}

function half(e, el) {
  const r = el.getBoundingClientRect();
  return e.clientY < r.top + r.height / 2 ? 'before' : 'after';
}

function onDrop(el, over, drop) {
  el.addEventListener('dragover', (e) => {
    if (!dragData) return;
    const mark = over(e);
    if (!mark) return;
    e.preventDefault();
    e.stopPropagation();
    clearDropMarks();
    mark.el.classList.add('drop-' + mark.kind);
  });
  el.addEventListener('dragleave', (e) => {
    if (!el.contains(e.relatedTarget)) clearDropMarks();
  });
  el.addEventListener('drop', (e) => {
    if (!dragData) return;
    e.preventDefault();
    e.stopPropagation();
    const data = dragData;
    clearDropMarks();
    drop(e, data);
  });
}

function dropSession(el, target) {
  onDrop(
    el,
    (e) => (dragData.type === 'session' && dragData.id !== target.id ? { el, kind: half(e, el) } : null),
    (e, data) => {
      const idx = state.sessions.indexOf(target) + (half(e, el) === 'after' ? 1 : 0);
      moveSession(data.id, target.folderId ?? null, idx);
    },
  );
}

function dropFolderHead(head, f) {
  const folderEl = () => head.parentElement;
  onDrop(
    head,
    (e) => {
      if (dragData.type === 'session') return { el: folderEl(), kind: 'into' };
      if (dragData.type === 'folder' && dragData.id !== f.id) return { el: folderEl(), kind: half(e, head) };
      return null;
    },
    (e, data) => {
      if (data.type === 'session') {
        moveSession(data.id, f.id, null);
        f.collapsed = false;
        render();
      } else {
        const idx = state.folders.indexOf(f) + (half(e, head) === 'after' ? 1 : 0);
        moveFolder(data.id, idx);
      }
    },
  );
}

function dropUnfiled(zone) {
  onDrop(
    zone,
    () => (dragData.type === 'session' ? { el: zone, kind: 'into' } : dragData.type === 'folder' ? { el: zone, kind: 'into' } : null),
    (_e, data) => {
      if (data.type === 'session') moveSession(data.id, null, null);
      else moveFolder(data.id, state.folders.length);
    },
  );
}

// ---------- Menus contextuels ----------

function openMenu(e, build) {
  e.preventDefault();
  e.stopPropagation();
  const menu = $('#menu');
  menu.innerHTML = '';
  build(menu);
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(e.clientX, innerWidth - r.width - 8) + 'px';
  menu.style.top = Math.min(e.clientY, innerHeight - r.height - 8) + 'px';
}

function closeMenu() {
  $('#menu').hidden = true;
}

function menuItem(menu, label, fn, cls = '') {
  const el = document.createElement('div');
  el.className = 'menu-item ' + cls;
  el.innerHTML = label;
  el.addEventListener('click', () => {
    closeMenu();
    fn();
  });
  menu.appendChild(el);
}

function menuSep(menu) {
  menu.appendChild(Object.assign(document.createElement('div'), { className: 'menu-sep' }));
}

function swatches(menu, current, pick, allowNone) {
  const label = Object.assign(document.createElement('div'), { className: 'menu-label', textContent: 'Couleur' });
  const grid = Object.assign(document.createElement('div'), { className: 'swatches' });
  const list = allowNone ? [null, ...COLORS] : COLORS;
  for (const c of list) {
    const sw = document.createElement('div');
    sw.className = 'swatch' + (c === current ? ' selected' : '') + (c ? '' : ' none');
    if (c) sw.style.background = c;
    sw.title = c ? c : 'Aucune';
    sw.addEventListener('click', () => {
      closeMenu();
      pick(c);
    });
    grid.appendChild(sw);
  }
  const custom = document.createElement('input');
  custom.type = 'color';
  custom.value = current || '#7c9cff';
  custom.title = 'Couleur personnalisée';
  custom.className = 'swatch';
  custom.style.padding = '0';
  custom.addEventListener('change', () => {
    closeMenu();
    pick(custom.value);
  });
  grid.appendChild(custom);
  menu.append(label, grid);
}

function folderMenu(e, f) {
  openMenu(e, (m) => {
    menuItem(m, '+ Nouvelle discussion ici', () => openNewDialog({ folderId: f.id }));
    menuItem(m, '✳ Nouvelle discussion Claude ici', () => openNewDialog({ folderId: f.id, kind: 'claude' }));
    menuItem(m, '⧉ Nouvelle sandbox ici', () => openSbxNew({ folderId: f.id }));
    menuItem(m, '⧉ Ouvrir une sandbox existante ici', () => openSbxExisting({ folderId: f.id }));
    if (sshEnabled()) menuItem(m, `${SSH_ICON} Nouvelle connexion SSH ici`, () => openSshDialog(null, { folderId: f.id }));
    menuSep(m);
    menuItem(m, '▶ Tout lancer', () => launchFolder(f));
    menuItem(m, '■ Tout arrêter', () => stopFolder(f));
    menuSep(m);
    menuItem(m, 'Renommer', () => startRename('folder', f.id));
    menuItem(m, f.collapsed ? 'Déplier' : 'Replier', () => {
      f.collapsed = !f.collapsed;
      render();
      save();
    });
    swatches(m, f.color, (c) => {
      f.color = c;
      render();
      save();
    }, true);
    menuSep(m);
    menuItem(m, 'Supprimer le dossier', () => deleteFolder(f.id), 'danger');
  });
}

function sessionMenu(e, s) {
  const rt = runtime.get(s.id);
  openMenu(e, (m) => {
    if (s.sbx) sbxSessionMenu(m, s);
    if (s.ssh) sshSessionMenu(m, s);
    menuItem(m, 'Renommer', () => startRename('session', s.id));
    menuItem(m, 'Dupliquer', () => duplicateSession(s.id));
    if (s.id !== state.activeId && !panes.includes(s.id)) menuItem(m, panes.length >= PANES_MAX ? '◫ Ouvrir à la place du panneau actif' : '◫ Ouvrir à côté', () => openSplit(s.id));
    if (panes.includes(s.id)) menuItem(m, '◫ Fermer le panneau', () => closePane(s.id));
    menuItem(m, s.ssh ? (rt?.running ? 'Se reconnecter' : 'Se connecter') : rt?.running ? 'Redémarrer' : 'Démarrer', () => {
      activate(s.id);
      startSession(s);
    });
    menuItem(m, 'Modifier…', () => (s.ssh ? openSshDialog(s) : openEditDialog(s)));
    if (!s.ssh) menuItem(m, 'Copier le chemin', () => api.copy(s.cwd || ''));
    menuSep(m);
    m.appendChild(Object.assign(document.createElement('div'), { className: 'menu-label', textContent: 'Ranger dans' }));
    for (const f of state.folders) {
      if (f.id === s.folderId) continue;
      const item = document.createElement('span');
      item.innerHTML = `<span class="sw" style="background:${f.color || 'var(--muted-2)'}"></span>`;
      item.append(document.createTextNode(f.name));
      menuItem(m, item.innerHTML, () => moveSession(s.id, f.id, null));
    }
    if (s.folderId) menuItem(m, '<span class="sw" style="border:1px solid var(--muted-2)"></span>Sans dossier', () => moveSession(s.id, null, null));
    menuItem(m, '+ Nouveau dossier…', () => {
      const f = createFolder(false);
      moveSession(s.id, f.id, null);
      startRename('folder', f.id);
    });
    swatches(m, s.color, (c) => {
      s.color = c;
      render();
      save();
    }, true);
    menuSep(m);
    menuItem(m, 'Fermer la discussion', () => closeSession(s.id), 'danger');
  });
}

// ---------- Fenêtres ----------

function button(label, cls, fn) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = label;
  b.addEventListener('click', fn);
  return b;
}

function openModal(html, onReady) {
  const modal = $('#modal');
  modal.classList.remove('wide');
  modal.innerHTML = html;
  // #modal défile quand la fenêtre est trop haute : une fenêtre ouverte depuis une autre repart du haut.
  modal.scrollTop = 0;
  $('#modal-backdrop').hidden = false;
  onReady(modal);
  if (!modal.contains(document.activeElement)) modal.querySelector('input, select')?.focus();
}

function closeModal() {
  $('#modal-backdrop').hidden = true;
  $('#modal').innerHTML = '';
  runtime.get(state.activeId)?.term.focus();
}

const esc = (str) => String(str ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function sessionForm(s, title, submitLabel) {
  const shellOptions = shells.map((x) => `<option value="${x.id}" ${x.id === s.shell ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
  const folderOptions = ['<option value="">Sans dossier</option>', ...state.folders.map((f) => `<option value="${f.id}" ${f.id === s.folderId ? 'selected' : ''}>${esc(f.name)}</option>`)].join('');
  return `
    <h2>${title}</h2>
    <form id="session-form">
      <label class="field"><span>Type</span>
        <div class="segmented" id="kind">
          <button type="button" data-kind="shell">›_ Terminal</button>
          <button type="button" data-kind="claude">✳ Claude Code</button>
          ${s.kind === 'sandbox' ? '<button type="button" data-kind="sandbox">⧉ Sandbox</button>' : ''}
        </div>
      </label>
      <label class="field"><span>Nom</span><input name="name" value="${esc(s.name)}" placeholder="Automatique" spellcheck="false"></label>
      <div class="field"><span>Dossier de travail</span>
        <div class="row"><input name="cwd" value="${esc(s.cwd)}" spellcheck="false"><button type="button" id="browse">Parcourir…</button></div>
      </div>
      <label class="field"><span>Shell</span><select name="shell">${shellOptions}</select></label>
      <label class="field"><span>Ranger dans</span><select name="folderId">${folderOptions}</select></label>
      <label class="field" data-for="shell"><span>Commande au démarrage (facultatif)</span><input name="command" value="${esc(s.command)}" placeholder="ex. npm run dev" spellcheck="false"></label>
      <label class="field" data-for="claude"><span>Options Claude (facultatif)</span><input name="claudeArgs" value="${esc(s.claudeArgs)}" placeholder="ex. --model opus" spellcheck="false">
        <small>La conversation Claude est liée à cette discussion : elle reprend là où tu t'étais arrêté, même après avoir fermé Younesh.</small></label>
      <div class="field" data-for="sandbox"><span>Sandbox</span>
        <small>${s.sbx ? `Sandbox sbx « ${esc(s.sbx.projet)} ». Clic droit sur la discussion pour la rouvrir, y installer des outils ou la supprimer.` : 'Ancienne discussion sandbox : utilise le bouton ⧉ pour en créer une nouvelle.'}</small></div>
      <div class="modal-actions"><button type="button" id="cancel">Annuler</button><button type="submit" class="primary">${submitLabel}</button></div>
    </form>`;
}

function bindSessionForm(modal, s, onSubmit, lockKind) {
  let kind = s.kind || 'shell';
  const setKind = (k) => {
    kind = k;
    modal.querySelectorAll('#kind button').forEach((b) => b.classList.toggle('on', b.dataset.kind === k));
    modal.querySelectorAll('[data-for]').forEach((el) => (el.hidden = el.dataset.for !== k));
  };
  modal.querySelectorAll('#kind button').forEach((b) => {
    b.disabled = lockKind && b.dataset.kind !== kind;
    b.addEventListener('click', () => setKind(b.dataset.kind));
  });
  setKind(kind);
  const form = modal.querySelector('form');
  modal.querySelector('#browse').addEventListener('click', async () => {
    const dir = await api.pickFolder(form.cwd.value || info.home);
    if (dir) form.cwd.value = dir;
  });
  modal.querySelector('#cancel').addEventListener('click', closeModal);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    data.kind = kind;
    data.folderId = data.folderId || null;
    closeModal();
    onSubmit(data);
  });
}

function openNewDialog(preset = {}) {
  const st = settings();
  const active = sessionById(state.activeId);
  const s = {
    kind: preset.kind || 'shell',
    name: '',
    shell: st.defaultShell,
    cwd: preset.cwd || st.defaultCwd,
    folderId: preset.folderId !== undefined ? preset.folderId : active?.folderId ?? null,
    command: '',
    claudeArgs: '',
  };
  openModal(sessionForm(s, 'Nouvelle discussion', 'Créer'), (modal) => {
    bindSessionForm(modal, s, (data) => createSession(data));
    modal.querySelector('[name=name]').focus();
  });
}

function openEditDialog(s) {
  openModal(sessionForm(s, 'Modifier la discussion', 'Enregistrer'), (modal) => {
    bindSessionForm(modal, s, (data) => {
      const relaunch = data.shell !== s.shell || data.cwd !== s.cwd || data.command !== (s.command || '') || data.claudeArgs !== (s.claudeArgs || '');
      Object.assign(s, { name: data.name.trim() || s.name, shell: data.shell, cwd: data.cwd, folderId: data.folderId, command: data.command, claudeArgs: data.claudeArgs });
      render();
      updateTopbar();
      refreshBranches();
      save();
      if (relaunch && runtime.get(s.id)?.running && confirm('Relancer la discussion avec ces réglages ?')) startSession(s);
    }, true);
  });
}

function openSettings() {
  const st = settings();
  const shellOptions = shells.map((x) => `<option value="${x.id}" ${x.id === st.defaultShell ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
  openModal(`
    <h2>Réglages</h2>
    <form id="settings-form">
      <label class="field"><span>Shell par défaut</span><select name="defaultShell">${shellOptions}</select></label>
      <div class="field"><span>Dossier de travail par défaut</span>
        <div class="row"><input name="defaultCwd" value="${esc(st.defaultCwd)}" spellcheck="false"><button type="button" id="browse">Parcourir…</button></div>
      </div>
      <div class="field"><span>Sandbox sbx</span><div class="row"><button type="button" id="sbx-setup">Préparer le poste…</button><button type="button" id="sbx-config">Configurer sbx…</button></div></div>
      <div class="field"><span>Apparence</span>
        <div class="row">
          <select name="theme">${[['auto', 'Automatique (comme Windows)'], ...Object.entries(THEMES).map(([id, t]) => [id, t.name])].map(([id, n]) => `<option value="${id}" ${id === st.theme ? 'selected' : ''}>${n}</option>`).join('')}</select>
          <select name="cursorStyle">${[['block', 'Curseur bloc'], ['bar', 'Curseur barre'], ['underline', 'Curseur souligné']].map(([id, n]) => `<option value="${id}" ${id === st.cursorStyle ? 'selected' : ''}>${n}</option>`).join('')}</select>
        </div>
      </div>
      <label class="check"><input type="checkbox" name="cursorBlink" ${st.cursorBlink ? 'checked' : ''}> Curseur clignotant</label>
      <label class="check"><input type="checkbox" name="material" ${st.material ? 'checked' : ''}> Barre latérale translucide (effet Mica de Windows 11, expérimental)</label>
      <div class="field"><span>Sauvegarde de tes dossiers, discussions et réglages</span><div class="row"><button type="button" id="backup-export">Exporter…</button><button type="button" id="backup-import">Importer…</button></div></div>
      <label class="field"><span>Police</span><input name="fontFamily" value="${esc(st.fontFamily)}" spellcheck="false"></label>
      <label class="field"><span>Taille du texte</span><input name="fontSize" type="number" min="9" max="28" value="${st.fontSize}"></label>
      <label class="field"><span>Historique (lignes gardées par terminal)</span><input name="scrollback" type="number" min="1000" max="100000" step="1000" value="${st.scrollback}"></label>
      <label class="check"><input type="checkbox" name="restore" ${st.restore ? 'checked' : ''}> Retrouver le contenu des terminaux au redémarrage</label>
      <label class="check"><input type="checkbox" name="notify" ${st.notify ? 'checked' : ''}> Notification Windows quand Claude attend ta réponse</label>
      <label class="check"><input type="checkbox" name="autoUpdate" ${st.autoUpdate ? 'checked' : ''}> Mettre à jour Younesh automatiquement (Younesh-Setup et la portable ; le .msi signale les nouvelles versions)</label>
      <label class="check"><input type="checkbox" name="ssh" ${st.ssh ? 'checked' : ''}> Activer SSH : connexions aux serveurs et tunnels (redirection de ports)</label>
      <label class="check"><input type="checkbox" name="gpu" ${st.gpu ? 'checked' : ''}> Accélération graphique (plus fluide, à décocher en cas d'affichage bizarre)</label>
      <small style="color:var(--muted)">Raccourcis : Ctrl+Maj+P sélecteur rapide · Ctrl+Maj+T discussion · Ctrl+Maj+N Claude · Ctrl+Maj+Q terminal dans le dossier personnel · Ctrl+Maj+D dossier · Ctrl+Tab suivante · Ctrl+Maj+W fermer · F2 renommer · Ctrl+Maj+F chercher dans le terminal · Ctrl+Maj+B barre latérale · Ctrl+Maj+U discussion qui attend · Ctrl+Maj+E côte à côte (jusqu'à 4) · Ctrl+Maj+Pg suiv/préc panneau suivant · Ctrl +/− taille</small>
      <div class="modal-actions"><button type="button" id="cancel">Annuler</button><button type="submit" class="primary">Enregistrer</button></div>
    </form>`, (modal) => {
    const form = modal.querySelector('form');
    modal.querySelector('#browse').addEventListener('click', async () => {
      const dir = await api.pickFolder(form.defaultCwd.value || info.home);
      if (dir) form.defaultCwd.value = dir;
    });
    modal.querySelector('#cancel').addEventListener('click', closeModal);
    modal.querySelector('#sbx-setup').addEventListener('click', openSbxSetup);
    modal.querySelector('#backup-export').addEventListener('click', exportBackup);
    modal.querySelector('#backup-import').addEventListener('click', importBackup);
    modal.querySelector('#sbx-config').addEventListener('click', openSbxConfig);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(form));
      const gpuChanged = !!data.gpu !== settings().gpu;
      const sshChanged = !!data.ssh !== settings().ssh;
      state.settings = { ...state.settings, ...data, fontSize: Number(data.fontSize) || 14, scrollback: Number(data.scrollback) || 10000, gpu: !!data.gpu, notify: !!data.notify, autoUpdate: !!data.autoUpdate, ssh: !!data.ssh, restore: !!data.restore, cursorBlink: !!data.cursorBlink, material: !!data.material };
      applyFont();
      applyAppearance();
      // Désactiver SSH ferme les tunnels ; les discussions SSH restent dans la liste.
      if (sshChanged) data.ssh ? startAutoTunnels() : stopAllTunnels();
      applySshUi();
      if (gpuChanged) alert('L\'accélération graphique changera au prochain démarrage de Younesh.');
      save();
      closeModal();
    });
  });
}

async function checkUpdate() {
  if (!settings().autoUpdate) return;
  const version = await api.checkUpdate();
  if (version) toast(`Younesh ${version} est sorti.`, 30000, { label: 'Télécharger', run: () => window.open('https://github.com/jonasmelheb/younesh/releases/latest') });
}

function applyFont() {
  const st = settings();
  for (const rt of runtime.values()) {
    rt.term.options.fontSize = st.fontSize;
    rt.term.options.fontFamily = st.fontFamily;
    rt.term.options.letterSpacing = cellSpacing(st);
    rt.term.options.scrollback = st.scrollback;
    safeFit(rt);
  }
}

// ---------- Sauvegarde ----------

function backupJson() {
  const sessions = state.sessions.map(({ prefill, ...s }) => s);
  return JSON.stringify({ format: 'younesh-backup', version: 1, exportedAt: new Date().toISOString(), folders: state.folders, sessions, tunnels: tunnelList(), settings: state.settings }, null, 2);
}

function exportBackup() {
  api.saveJson(`younesh-sauvegarde-${new Date().toISOString().slice(0, 10)}.json`, backupJson());
}

async function importBackup() {
  const text = await api.openJson();
  if (text != null) importBackupText(text);
}

function importBackupText(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return alert('Ce fichier n\'est pas un JSON valide.');
  }
  if (data.format !== 'younesh-backup') return alert('Ce fichier n\'est pas une sauvegarde Younesh.');
  const newFolders = (data.folders || []).filter((f) => !folderById(f.id));
  const newSessions = (data.sessions || []).filter((s) => !sessionById(s.id));
  const newTunnels = (data.tunnels || []).filter((t) => !tunnelById(t.id));
  openModal(`
    <h2>Importer une sauvegarde</h2>
    <form>
      <label class="check"><input type="checkbox" name="items" checked> Ajouter ${newFolders.length} dossier(s), ${newSessions.length} discussion(s)${newTunnels.length ? ` et ${newTunnels.length} tunnel(s)` : ''} à ceux que tu as déjà</label>
      <label class="check"><input type="checkbox" name="settings"> Remplacer mes réglages (thème, police, configuration sbx…)</label>
      <p class="hint">Rien n'est supprimé. Les dossiers de travail qui n'existent pas sur ce PC s'ouvriront dans ton dossier personnel.</p>
      <div class="modal-actions"><button type="button" id="cancel">Annuler</button><button type="submit" class="primary">Importer</button></div>
    </form>`, (modal) => {
    const form = modal.querySelector('form');
    modal.querySelector('#cancel').addEventListener('click', closeModal);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (form.items.checked) {
        state.folders.push(...newFolders);
        state.sessions.push(...newSessions);
        tunnelList().push(...newTunnels);
      }
      if (form.settings.checked && data.settings) state.settings = { ...data.settings, sidebarWidth: state.settings.sidebarWidth };
      closeModal();
      applyAppearance();
      applyFont();
      render();
      applySshUi();
      refreshBranches();
      save();
      toast('Sauvegarde importée.', 3000);
    });
  });
}

function applyAppearance() {
  const st = settings();
  const theme = themeOf(st.theme);
  for (const [k, v] of Object.entries(theme.ui)) document.documentElement.style.setProperty('--' + k, v);
  document.documentElement.classList.toggle('material', st.material);
  api.setChrome({ bg: theme.ui.bg, fg: theme.ui.text, material: st.material });
  for (const rt of runtime.values()) {
    rt.term.options.theme = theme.term;
    rt.term.options.cursorStyle = st.cursorStyle;
    rt.term.options.cursorBlink = st.cursorBlink;
  }
}

function changeFontSize(delta) {
  const size = delta === 0 ? 14 : Math.max(9, Math.min(28, settings().fontSize + delta));
  state.settings.fontSize = size;
  applyFont();
  save();
}

// ---------- Raccourcis et interface ----------

function quickNew(kind) {
  const active = sessionById(state.activeId);
  createSession({ kind, folderId: active?.folderId ?? null, cwd: active && cwdOf(active) });
}

// Le bouton ›_ : un terminal tout de suite, avec le shell par défaut, dans le dossier personnel.
function homeTerminal() {
  createSession({ kind: 'shell', cwd: info.home, folderId: null });
}

function isShortcut(e) {
  const mod = isMac() ? e.metaKey : e.ctrlKey;
  const key = e.key.toLowerCase();
  if (e.ctrlKey && e.key === 'Tab') return true;
  if (e.key === 'F2') return true;
  if (mod && (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '0')) return true;
  if (mod && e.shiftKey && ['t', 'n', 'q', 'd', 'w', 'r', 'f', 'b', 'u', 'p', 'e'].includes(key)) return true;
  if (e.ctrlKey && (e.key === 'PageDown' || e.key === 'PageUp')) return true;
  return false;
}

function handleShortcut(e) {
  if (document.querySelector('.secret-layer')) return;
  if (!$('#modal-backdrop').hidden) {
    if (e.key === 'Escape') closeModal();
    return;
  }
  if (e.key === 'Escape') closeMenu();
  if (!isShortcut(e)) return;
  const key = e.key.toLowerCase();
  e.preventDefault();
  e.stopPropagation();
  if (e.ctrlKey && e.key === 'Tab') return cycle(e.shiftKey ? -1 : 1);
  // Avec Maj, d'un panneau à l'autre quand plusieurs sont ouverts ; sinon, d'une discussion à l'autre.
  if (e.key === 'PageDown') return e.shiftKey && panes.length ? cyclePane(1) : cycle(1);
  if (e.key === 'PageUp') return e.shiftKey && panes.length ? cyclePane(-1) : cycle(-1);
  if (e.key === 'F2') return state.activeId && startRename('session', state.activeId);
  if (e.key === '=' || e.key === '+') return changeFontSize(1);
  if (e.key === '-') return changeFontSize(-1);
  if (e.key === '0') return changeFontSize(0);
  if (key === 't') return quickNew('shell');
  if (key === 'n') return quickNew('claude');
  if (key === 'q') return homeTerminal();
  if (key === 'd') return createFolder();
  if (key === 'w') return state.activeId && closeSession(state.activeId);
  if (key === 'r') return reopenClosed();
  if (key === 'f') return openFind();
  if (key === 'b') return toggleSidebar();
  if (key === 'u') return jumpToAttention();
  if (key === 'p') return $('#palette').hidden ? openPalette() : closePalette();
  if (key === 'e') return toggleSplit();
}

function toggleSidebar() {
  const hidden = $('#sidebar').style.display === 'none';
  $('#sidebar').style.display = hidden ? '' : 'none';
  $('#resizer').style.display = hidden ? '' : 'none';
}

function bindUI() {
  $('#btn-new').addEventListener('click', () => openNewDialog({ kind: 'claude' }));
  $('#btn-new-sbx').addEventListener('click', () => openSbxNew());
  $('#btn-new-folder').addEventListener('click', () => createFolder());
  $('#btn-home').addEventListener('click', homeTerminal);
  $('#btn-sandbox').addEventListener('click', sbxButtonMenu);
  $('#btn-sandbox').addEventListener('contextmenu', sbxButtonMenu);
  $('#btn-ssh').addEventListener('click', sshButtonMenu);
  $('#btn-ssh').addEventListener('contextmenu', sshButtonMenu);
  $('#btn-tunnels').addEventListener('click', () => openTunnels());
  $('#btn-settings').addEventListener('click', openSettings);
  $('#btn-sbx-cmds').addEventListener('click', () => openSbxCommands(sessionById(state.activeId)));
  $('#palette-input').addEventListener('input', () => {
    paletteIndex = 0;
    renderPalette();
  });
  $('#palette-input').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') movePalette(1);
    else if (e.key === 'ArrowUp') movePalette(-1);
    else if (e.key === 'Enter') runPalette(paletteIndex);
    else if (e.key === 'Escape') closePalette();
    else return;
    e.preventDefault();
  });
  $('#palette-input').addEventListener('blur', () => setTimeout(() => !$('#palette').contains(document.activeElement) && closePalette(false), 120));
  $('#find-input').addEventListener('input', () => find(1, true));
  $('#find-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') find(e.shiftKey ? -1 : 1);
    if (e.key === 'Escape') closeFind();
  });
  $('#find-next').addEventListener('click', () => find(1));
  $('#find-prev').addEventListener('click', () => find(-1));
  $('#find-close').addEventListener('click', closeFind);
  $('#find-case').addEventListener('click', () => {
    findCase = !findCase;
    $('#find-case').classList.toggle('on', findCase);
    find(1, true);
  });
  $('#search').addEventListener('input', (e) => {
    search = e.target.value.trim();
    render();
  });
  $('#search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.target.value = '';
      search = '';
      render();
      runtime.get(state.activeId)?.term.focus();
    }
    if (e.key === 'Enter') {
      const first = visibleOrder()[0];
      if (first) activate(first);
    }
  });
  $('#tree').addEventListener('contextmenu', (e) => {
    if (e.target.closest('.session, .folder-head')) return;
    openMenu(e, (m) => {
      menuItem(m, '+ Nouvelle discussion', () => openNewDialog({ folderId: null }));
      menuItem(m, '✳ Nouvelle discussion Claude', () => openNewDialog({ folderId: null, kind: 'claude' }));
      menuItem(m, 'Nouveau dossier', () => createFolder());
      if (state.folders.length) {
        menuSep(m);
        menuItem(m, 'Tout replier', () => { state.folders.forEach((f) => (f.collapsed = true)); render(); save(); });
        menuItem(m, 'Tout déplier', () => { state.folders.forEach((f) => (f.collapsed = false)); render(); save(); });
      }
    });
  });
  document.addEventListener('keydown', handleShortcut, true);
  // Sans ça, lâcher un fichier hors du terminal ferait naviguer la fenêtre vers ce fichier.
  document.addEventListener('dragover', (e) => e.dataTransfer.types.includes('Files') && e.preventDefault());
  document.addEventListener('drop', (e) => e.dataTransfer.files.length && e.preventDefault());
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#menu')) closeMenu();
  });
  window.addEventListener('blur', closeMenu);
  $('#modal-backdrop').addEventListener('mousedown', (e) => e.target.id === 'modal-backdrop' && closeModal());

  // Séparateurs des panneaux : vertical (les deux colonnes) et horizontal (les lignes).
  const drag = (el, axis) => el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const box = $('#terminals').getBoundingClientRect();
    el.classList.add('active');
    const move = (ev) => {
      paneSplit[axis] = paneClamp(axis === 'x' ? ((ev.clientX - box.left) / box.width) * 100 : ((ev.clientY - box.top) / box.height) * 100);
      layout();
    };
    const up = () => {
      el.classList.remove('active');
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      save();
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
  drag($('#split-divider'), 'x');
  drag($('#split-divider-h'), 'y');

  // Largeur de la barre latérale.
  const resizer = $('#resizer');
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    resizer.classList.add('active');
    const move = (ev) => {
      const w = Math.max(200, Math.min(520, ev.clientX));
      document.documentElement.style.setProperty('--sidebar-w', w + 'px');
      state.settings.sidebarWidth = w;
    };
    const up = () => {
      resizer.classList.remove('active');
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      save();
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
}

init();
