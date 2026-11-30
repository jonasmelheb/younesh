const { app, BrowserWindow, Menu, ipcMain, dialog, net, shell: electronShell } = require('electron');
const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const pty = require('@lydell/node-pty');

const isWin = process.platform === 'win32';
const storePath = () => path.join(app.getPath('userData'), 'younesh.json');
const buffersPath = () => path.join(app.getPath('userData'), 'buffers.json');
const ptys = new Map();
let win;

function createWindow() {
  const bounds = loadStore().window || {};
  win = new BrowserWindow({
    width: bounds.width || 1280,
    height: bounds.height || 800,
    x: bounds.x,
    y: bounds.y,
    minWidth: 640,
    minHeight: 400,
    backgroundColor: '#0e0f13',
    title: 'Younesh',
    icon: path.join(__dirname, 'build', isWin ? 'icon.ico' : 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: isWin ? { color: '#0e0f13', symbolColor: '#c9ccd6', height: 38 } : undefined,
    trafficLightPosition: { x: 14, y: 12 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  // La portable tourne depuis un dossier temporaire effacé à la fermeture : sans ça, une épingle viserait ce dossier.
  const portable = process.env.PORTABLE_EXECUTABLE_FILE;
  if (isWin && portable) {
    win.setAppDetails({
      appId: 'com.jonasmelheb.younesh',
      appIconPath: portable,
      relaunchCommand: `"${portable}"`,
      relaunchDisplayName: 'Younesh',
    });
  }
  if (bounds.maximized) win.maximize();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // Les liens cliqués dans le terminal s'ouvrent dans le navigateur.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) electronShell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('focus', () => win.flashFrame(false));
  win.on('close', () => {
    const store = loadStore();
    store.window = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    saveStore(store);
  });
}

function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(storePath(), 'utf8'));
  } catch {
    return {};
  }
}

function saveStore(data) {
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2));
  fs.renameSync(file + '.tmp', file);
}

// Variables qu'une session Claude Code pose pour ses propres commandes. Si Younesh a été lancé depuis Claude,
// les terminaux en héritent et le Claude qu'on y lance se croit « enfant » : il n'enregistre plus la
// conversation (plus de reprise) et peut couper les couleurs. Les réglages de l'utilisateur (CLAUDE_CODE_GIT_BASH_PATH…) restent.
const CLAUDE_MARKERS = ['CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_BRIDGE_SESSION_ID'];
// Variables que Younesh pose dans ses terminaux (claudeEnv) : un Younesh lancé depuis l'un d'eux ne doit pas en hériter.
const YOUNESH_MARKERS = ['YOUNESH_ID_FILE', 'YOUNESH_CLAUDE_SETTINGS', 'YOUNESH_USER_ZDOTDIR', 'YOUNESH_BASH_LOGIN'];

function cleanEnv(parent) {
  const env = { ...parent };
  const fromClaude = 'CLAUDECODE' in env || 'CLAUDE_CODE_CHILD_SESSION' in env;
  for (const k of [...CLAUDE_MARKERS, ...YOUNESH_MARKERS]) delete env[k];
  // Posées par l'outil de commandes de Claude, pas par l'utilisateur : un vrai terminal a des couleurs.
  if (fromClaude) {
    delete env.NO_COLOR;
    delete env.FORCE_COLOR;
  }
  return env;
}

// Environnement relu dans le registre avant chaque terminal, comme Windows Terminal pour chaque onglet :
// un programme installé après l'ouverture de Younesh (claude, sbx…) est trouvé, et Younesh ouvert par
// l'installateur .msi, qui lui passe l'environnement du service Windows Installer, retrouve le PATH de l'utilisateur.
// PowerShell plutôt que reg.exe : il rend les accents des chemins sans dépendre de la page de code de la console.
const ENV_SCRIPT = `[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$keys = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'HKCU:\\Volatile Environment', 'HKCU:\\Environment'
$out = for ($i = 0; $i -lt 3; $i++) {
  $key = Get-Item -LiteralPath $keys[$i] -ErrorAction SilentlyContinue
  if ($key) { foreach ($n in $key.GetValueNames()) { [pscustomobject]@{ s = $i; n = $n; v = [string]$key.GetValue($n, '', 'DoNotExpandEnvironmentNames') } } }
}
ConvertTo-Json -Compress -InputObject @($out)`;
let envCache;

function registryEnv() {
  if (!isWin) return Promise.resolve([]);
  if (envCache && Date.now() - envCache.at < 10000) return envCache.promise;
  const promise = new Promise((resolve) => {
    const encoded = Buffer.from(ENV_SCRIPT, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      try {
        resolve(err ? [] : JSON.parse(stdout.replace(/^\uFEFF/, '')));
      } catch {
        resolve([]);
      }
    });
  });
  envCache = { at: Date.now(), promise };
  return promise;
}

// Même ordre que Windows : système, session, puis utilisateur ; le Path de l'utilisateur s'ajoute à celui du système.
// Les noms de variables ne tiennent pas compte de la casse sous Windows.
async function freshEnv() {
  const env = { ...process.env };
  const keyOf = (name) => Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
  const set = (name, value) => {
    const k = keyOf(name);
    if (k) delete env[k];
    env[name] = value;
  };
  const expand = (v) => v.replace(/%([^%]+)%/g, (m, n) => (keyOf(n) ? env[keyOf(n)] : m));
  let systemPath = '';
  for (const { s, n, v } of await registryEnv()) {
    if (n.toLowerCase() !== 'path') set(n, expand(v));
    else if (s === 0) set('Path', (systemPath = expand(v)));
    else if (s === 2) set('Path', [systemPath, expand(v)].filter(Boolean).join(';'));
  }
  return cleanEnv(env);
}

// Chemin complet d'un programme d'après le Path donné : sous Windows, node-pty le chercherait sinon
// dans le PATH de Younesh, peut-être ancien.
function which(env, name) {
  if (!isWin) return name;
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  for (const dir of (env[key] || '').split(';')) {
    const file = path.join(dir.trim().replace(/"/g, ''), name + '.exe');
    if (dir.trim() && fs.existsSync(file)) return file;
  }
  return name;
}

function detectShells() {
  const shells = [];
  const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
  if (isWin) {
    const sys = process.env.SystemRoot || 'C:\\Windows';
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pwsh = [path.join(pf, 'PowerShell', '7', 'pwsh.exe'), path.join(pf, 'PowerShell', '7-preview', 'pwsh.exe')].find(exists);
    if (pwsh) shells.push({ id: 'pwsh', name: 'PowerShell 7', path: pwsh, args: ['-NoLogo'], family: 'powershell' });
    shells.push({ id: 'powershell', name: 'Windows PowerShell', path: path.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args: ['-NoLogo'], family: 'powershell' });
    shells.push({ id: 'cmd', name: 'Invite de commandes', path: path.join(sys, 'System32', 'cmd.exe'), args: [], family: 'cmd' });
    const gitBash = [path.join(pf, 'Git', 'bin', 'bash.exe'), path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe')].find(exists);
    if (gitBash) shells.push({ id: 'gitbash', name: 'Git Bash', path: gitBash, args: ['--login', '-i'], family: 'posix' });
    const wsl = path.join(sys, 'System32', 'wsl.exe');
    if (exists(wsl)) shells.push({ id: 'wsl', name: 'WSL', path: wsl, args: [], family: 'posix' });
  } else {
    const seen = new Set();
    for (const p of [process.env.SHELL, '/bin/zsh', '/bin/bash', '/opt/homebrew/bin/fish']) {
      if (p && !seen.has(p) && exists(p)) {
        seen.add(p);
        shells.push({ id: path.basename(p), name: path.basename(p), path: p, args: ['-l'], family: 'posix' });
      }
    }
  }
  return shells;
}

// Branche git lue directement dans .git/HEAD : pas de processus git lancé.
function gitBranch(dir) {
  for (let d = dir, i = 0; d && i < 40; i++) {
    const dotGit = path.join(d, '.git');
    try {
      let gitDir = dotGit;
      if (fs.statSync(dotGit).isFile()) {
        const m = /gitdir:\s*(.+)/.exec(fs.readFileSync(dotGit, 'utf8'));
        if (!m) return null;
        gitDir = path.resolve(d, m[1].trim());
      }
      const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
      const ref = /^ref: refs\/heads\/(.+)$/.exec(head);
      return ref ? ref[1] : head.slice(0, 7);
    } catch {}
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}

// ---------- Reprise de Claude ----------

// Claude Code lance un hook SessionStart au démarrage, à la reprise, après /clear et /compact : il reçoit sur
// son entrée un JSON avec le session_id du moment. Le hook de Younesh l'écrit dans le fichier $YOUNESH_ID_FILE,
// un par discussion. Il passe par --settings, pour ce lancement seulement, sans toucher aux réglages de l'utilisateur.
// Ce que SessionStart écrit est ajouté au contexte de Claude : le hook n'écrit rien, ni sortie ni erreur.
// PowerShell : sans $ProgressPreference, le premier chargement de module (ConvertFrom-Json) peut écrire « #< CLIXML » sur stderr.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Id d'une discussion de Younesh : il sert de nom de fichier.
const SESSION_ID = /^[\w-]{1,64}$/;

const HOOK_SH = '{ in=$(cat); id=$(printf \'%s\' "$in" | sed -n \'s/.*"session_id" *: *"\\([0-9a-fA-F-]*\\)".*/\\1/p\' | head -n 1); '
  + 'if [ ${#id} -eq 36 ] && [ -n "$YOUNESH_ID_FILE" ]; then printf \'%s\' "$id" > "$YOUNESH_ID_FILE"; fi; } >/dev/null 2>&1; exit 0';
const HOOK_PS = "$ProgressPreference='SilentlyContinue'; try{$j=[Console]::In.ReadToEnd()|ConvertFrom-Json; if($env:YOUNESH_ID_FILE -and $j.session_id -match '^[0-9a-fA-F-]{36}$'){[IO.File]::WriteAllText($env:YOUNESH_ID_FILE,$j.session_id)}}catch{}; exit 0";

// Réglages passés à claude --settings. Le hook est lancé sans shell autour (command et args).
function claudeHook(platform, powershell = 'powershell.exe') {
  const hook = platform === 'win32'
    ? { type: 'command', command: powershell, args: ['-NoProfile', '-NonInteractive', '-Command', HOOK_PS] }
    : { type: 'command', command: '/bin/sh', args: ['-c', HOOK_SH] };
  return { hooks: { SessionStart: [{ hooks: [hook] }] } };
}

// Fonction claude des shells posix : elle ajoute le hook, sauf si la commande a déjà ses propres --settings.
const POSIX_CLAUDE = [
  'function claude {',
  '  case " $* " in',
  '    *" --settings "*|*" --settings="*) command claude "$@" ;;',
  '    *) if [ -n "${YOUNESH_CLAUDE_SETTINGS:-}" ]; then command claude --settings "$YOUNESH_CLAUDE_SETTINGS" "$@"; else command claude "$@"; fi ;;',
  '  esac',
  '}',
];

// zsh : ZDOTDIR pointe sur le dossier de Younesh le temps du démarrage, comme le fait VS Code. Chaque fichier
// charge celui de l'utilisateur ($YOUNESH_USER_ZDOTDIR, sinon $HOME), puis le dernier remet le ZDOTDIR d'origine.
const ZSH_RESTORE = 'if [[ -n ${YOUNESH_USER_ZDOTDIR:-} ]]; then ZDOTDIR=$YOUNESH_USER_ZDOTDIR; else unset ZDOTDIR; fi; unset _younesh_zdotdir';
const zshLoad = (name) => [
  '_younesh_zdotdir=$ZDOTDIR',
  'ZDOTDIR=${YOUNESH_USER_ZDOTDIR:-$HOME}',
  `[[ -f "$ZDOTDIR/${name}" ]] && builtin source "$ZDOTDIR/${name}"`,
];
const ZSH_FILES = {
  '.zshenv': [
    '# Younesh : intégration de shell. Charge le .zshenv de l\'utilisateur.',
    '[[ ${YOUNESH_USER_ZDOTDIR:-} == "$ZDOTDIR" ]] && unset YOUNESH_USER_ZDOTDIR',
    ...zshLoad('.zshenv'),
    '# Le .zshenv de l\'utilisateur peut ranger ses autres fichiers ailleurs.',
    '[[ $ZDOTDIR != "$HOME" ]] && export YOUNESH_USER_ZDOTDIR=$ZDOTDIR',
    'ZDOTDIR=$_younesh_zdotdir',
  ],
  '.zprofile': ['# Younesh : intégration de shell.', ...zshLoad('.zprofile'), 'ZDOTDIR=$_younesh_zdotdir'],
  '.zshrc': [
    '# Younesh : intégration de shell. Le .zshrc de l\'utilisateur, puis la fonction claude.',
    '_younesh_zdotdir=$ZDOTDIR',
    'ZDOTDIR=${YOUNESH_USER_ZDOTDIR:-$HOME}',
    '# Le /etc/zshrc d\'Apple pose HISTFILE=${ZDOTDIR:-$HOME}/.zsh_history pendant que ZDOTDIR mène ici :',
    '# l\'historique de l\'utilisateur reste le sien.',
    '[[ ${HISTFILE:-} == "$_younesh_zdotdir/.zsh_history" ]] && HISTFILE=$ZDOTDIR/.zsh_history',
    '[[ -f "$ZDOTDIR/.zshrc" ]] && builtin source "$ZDOTDIR/.zshrc"',
    ...POSIX_CLAUDE,
    '# À chaque invite, zsh annonce son dossier (OSC 9;9), comme les autres shells de Younesh : Claude ne tourne plus.',
    'function _younesh_prompt { builtin printf \'\\e]9;9;%s\\e\\\\\' "$PWD"; }',
    'typeset -ag precmd_functions; precmd_functions+=(_younesh_prompt)',
    '# Shell de connexion : .zlogin vient encore après et remettra le dossier de l\'utilisateur.',
    `if [[ -o login ]]; then ZDOTDIR=$_younesh_zdotdir; else ${ZSH_RESTORE}; fi`,
  ],
  '.zlogin': ['# Younesh : intégration de shell.', ...zshLoad('.zlogin'), ZSH_RESTORE],
};

// bash : chargé à la place de ~/.bashrc (--rcfile). bash ne lit pas --rcfile en shell de connexion : Younesh le
// lance sans --login et charge lui-même les fichiers de connexion quand YOUNESH_BASH_LOGIN est posé.
const BASHRC = [
  '# Younesh : intégration de shell. Les fichiers de l\'utilisateur, puis la fonction claude.',
  'if [ -n "${YOUNESH_BASH_LOGIN:-}" ]; then',
  '  [ -f /etc/profile ] && . /etc/profile',
  '  if [ -f "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"; elif [ -f "$HOME/.bash_login" ]; then . "$HOME/.bash_login"; elif [ -f "$HOME/.profile" ]; then . "$HOME/.profile"; fi',
  'else',
  '  [ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"',
  'fi',
  ...POSIX_CLAUDE,
];

// Fichiers réécrits à chaque démarrage dans le dossier de données de Younesh. null si l'écriture échoue :
// les discussions se lancent alors comme avant.
function writeClaudeFiles(dir, platform, powershell) {
  const files = {
    hook: path.join(dir, 'claude-hook.json'),
    ids: path.join(dir, 'claude-ids'),
    zdotdir: path.join(dir, 'shell', 'zsh'),
    bashrc: path.join(dir, 'shell', 'bashrc'),
  };
  try {
    fs.mkdirSync(files.ids, { recursive: true });
    fs.mkdirSync(files.zdotdir, { recursive: true });
    fs.writeFileSync(files.hook, JSON.stringify(claudeHook(platform, powershell), null, 2));
    for (const [name, lines] of Object.entries(ZSH_FILES)) fs.writeFileSync(path.join(files.zdotdir, name), lines.join('\n') + '\n');
    fs.writeFileSync(files.bashrc, BASHRC.join('\n') + '\n');
    return files;
  } catch {
    return null;
  }
}

// Dernier id de conversation noté par le hook pour cette discussion, ou null.
function savedClaudeId(ids, sid) {
  if (!SESSION_ID.test(sid || '')) return null;
  try {
    const id = fs.readFileSync(path.join(ids, sid), 'utf8').trim();
    return UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

function claudeConfigDir(env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'CLAUDE_CONFIG_DIR');
  return (key && env[key]) || path.join(os.homedir(), '.claude');
}

// Une conversation existe quand Claude Code garde son transcript, <config>/projects/<projet>/<id>.jsonl.
// Seul le nom des fichiers compte : leur contenu, propre à Claude Code, n'est jamais lu.
function hasTranscript(config, id) {
  if (!UUID.test(id || '')) return false;
  const projects = path.join(config, 'projects');
  try {
    return fs.readdirSync(projects).some((p) => fs.existsSync(path.join(projects, p, `${id}.jsonl`)));
  } catch {
    return false;
  }
}

// Environnement d'une discussion locale qui reçoit le hook. Pour zsh, ZDOTDIR mène d'abord aux fichiers de Younesh.
function claudeEnv(env, sid, shellPath, files) {
  if (!files || !SESSION_ID.test(sid || '')) return {};
  const out = { YOUNESH_ID_FILE: path.join(files.ids, sid), YOUNESH_CLAUDE_SETTINGS: files.hook };
  if (path.basename(shellPath || '') === 'zsh' && files.zdotdir) {
    out.ZDOTDIR = files.zdotdir;
    if (env.ZDOTDIR && env.ZDOTDIR !== files.zdotdir) out.YOUNESH_USER_ZDOTDIR = env.ZDOTDIR;
  }
  return out;
}

// Fichiers d'intégration encore présents au lancement d'un terminal. Sans eux, ZDOTDIR ou --rcfile feraient perdre
// à zsh ou bash le profil de l'utilisateur : zdotdir ou bashrc valent alors null. Sans le hook, rien du tout.
function presentFiles(files) {
  if (!files || !fs.existsSync(files.hook)) return null;
  const zsh = Object.keys(ZSH_FILES).every((name) => fs.existsSync(path.join(files.zdotdir, name)));
  return { ...files, zdotdir: zsh ? files.zdotdir : null, bashrc: fs.existsSync(files.bashrc) ? files.bashrc : null };
}

let claudeFiles = null;

ipcMain.handle('claude:files', () => presentFiles(claudeFiles));

ipcMain.handle('claude:find', async (_e, sid, claudeId) => {
  if (!claudeFiles) return null;
  const id = savedClaudeId(claudeFiles.ids, sid) || (UUID.test(claudeId || '') ? claudeId : null);
  return { id, exists: !!id && hasTranscript(claudeConfigDir(await freshEnv()), id) };
});
// Discussion supprimée pour de bon : son fichier d'id part avec elle.
ipcMain.handle('claude:forget', (_e, sid) => {
  if (!claudeFiles || !SESSION_ID.test(sid || '')) return;
  try { fs.rmSync(path.join(claudeFiles.ids, sid), { force: true }); } catch {}
});

ipcMain.handle('store:load', () => loadStore());
// Contenu des terminaux, gardé à part pour ne pas alourdir le fichier de réglages.
ipcMain.handle('buffers:load', () => {
  try {
    return JSON.parse(fs.readFileSync(buffersPath(), 'utf8'));
  } catch {
    return {};
  }
});
ipcMain.on('buffers:save', (e, data) => {
  try {
    fs.writeFileSync(buffersPath(), JSON.stringify(data));
  } catch {}
  e.returnValue = true;
});
ipcMain.handle('git:branches', (_e, dirs) => Object.fromEntries(dirs.map((d) => [d, gitBranch(d)])));
ipcMain.handle('store:save', (_e, data) => {
  const store = loadStore();
  saveStore({ ...data, window: store.window });
});
ipcMain.handle('shells:list', () => detectShells());
// claude : chemins du hook et de l'intégration de shell, ou null s'ils n'ont pas pu être écrits.
ipcMain.handle('app:info', () => ({ platform: process.platform, home: os.homedir(), version: app.getVersion(), claude: claudeFiles }));
ipcMain.handle('dialog:folder', async (_e, defaultPath) => {
  const res = await dialog.showOpenDialog(win, { properties: ['openDirectory'], defaultPath });
  return res.canceled ? null : res.filePaths[0];
});

ipcMain.handle('dialog:file', async (_e, defaultPath) => {
  const res = await dialog.showOpenDialog(win, { properties: ['openFile', 'showHiddenFiles'], defaultPath });
  return res.canceled ? null : res.filePaths[0];
});

// program : un programme lancé sans shell (ssh), cherché dans le Path relu.
// Dossier courant d'un terminal, lu sur son processus (Mac et Linux ; Windows passe par l'invite du shell).
ipcMain.handle('pty:cwd', (_e, id) => new Promise((resolve) => {
  const term = ptys.get(id);
  if (!term || isWin) return resolve(null);
  if (process.platform !== 'darwin') return fs.readlink(`/proc/${term.pid}/cwd`, (err, dir) => resolve(err ? null : dir));
  execFile('lsof', ['-a', '-p', String(term.pid), '-d', 'cwd', '-Fn'], { timeout: 3000 }, (_err, out) => resolve(/^n(.+)$/m.exec(out || '')?.[1] || null));
}));

// claude : discussion locale qui reçoit le hook de Claude (claudeEnv).
ipcMain.handle('pty:spawn', async (e, { id, shellPath, program, args, cwd, cols, rows, env: extraEnv, sandbox, claude }) => {
  const env = await freshEnv();
  ptys.get(id)?.kill();
  const dir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
  const term = pty.spawn(program ? which(env, program) : shellPath, args || [], {
    name: 'xterm-256color',
    cols: cols || 80,
    rows: rows || 24,
    cwd: dir,
    env: { ...env, ...(claude ? claudeEnv(env, id, shellPath, presentFiles(claudeFiles)) : {}), ...extraEnv, TERM_PROGRAM: 'Younesh', COLORTERM: 'truecolor' },
    useConpty: isWin ? true : undefined,
  });
  ptys.set(id, term);
  watchSandbox(id, !!sandbox, dir);
  term.onData((data) => !e.sender.isDestroyed() && e.sender.send('pty:data', id, data));
  // Seule la fin du processus actuel compte : un redémarrage remplace l'ancien sans le signaler.
  term.onExit(({ exitCode }) => {
    if (ptys.get(id) !== term) return;
    ptys.delete(id);
    watchSandbox(id, false);
    if (!e.sender.isDestroyed()) e.sender.send('pty:exit', id, exitCode);
  });
  return { pid: term.pid, cwd: dir };
});
const SBX_MISSING = 'sbx est introuvable sur ce PC : installe-le avec « Préparer le poste ».';

// Sandboxes déjà créées avec sbx. « sbx ls --json » renvoie une liste ; les anciennes versions l'emballent dans { sandboxes }.
ipcMain.handle('sbx:list', async () => {
  const env = await freshEnv();
  return new Promise((resolve) => execFile('sbx', ['ls', '--json'], { windowsHide: true, timeout: 30000, env }, (err, stdout, stderr) => {
    if (err) return resolve({ error: err.code === 'ENOENT' ? SBX_MISSING : (stderr || err.message).trim() });
    try {
      const data = JSON.parse(stdout);
      const text = (v) => (typeof v === 'string' ? v : '');
      const sandboxes = (Array.isArray(data) ? data : data.sandboxes || []).filter((x) => x && x.name).map((x) => ({
        name: x.name,
        status: text(x.status),
        agent: text(x.agent),
        workspace: text((x.workspaces || [])[0] || x.workspace).replace(/:ro$/, ''),
      }));
      resolve({ sandboxes });
    } catch {
      resolve({ error: 'Réponse de « sbx ls » illisible.' });
    }
  }));
});

// Commandes de la fenêtre « Sandbox <projet> » (réseau, ports, détails, arrêt). La fenêtre n'envoie qu'une demande
// ({ action, projet, champs… }) : les arguments sont reconstruits et revérifiés ici par sbx-commands.js, puis sbx est
// lancé sans shell. Sa sortie et son erreur reviennent telles quelles.
const { sbxArgs } = require(path.join(__dirname, 'renderer', 'sbx-commands.js'));
const SBX_TIMEOUT = 30000;

function sbxRun(req, exec = execFile, envPromise = freshEnv()) {
  let built;
  try {
    built = sbxArgs(req);
  } catch {
    built = { error: 'Demande invalide.' };
  }
  if (built.error) return Promise.resolve({ ok: false, error: built.error });
  return envPromise.then((env) => new Promise((resolve) => exec('sbx', built.args, { windowsHide: true, timeout: SBX_TIMEOUT, env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
    const out = { stdout: String(stdout || ''), stderr: String(stderr || '') };
    if (!err) return resolve({ ok: true, ...out });
    if (err.code === 'ENOENT') return resolve({ ok: false, ...out, error: SBX_MISSING });
    if (err.killed) return resolve({ ok: false, ...out, error: `sbx n'a pas répondu en ${SBX_TIMEOUT / 1000} s.` });
    resolve({ ok: false, ...out, error: (out.stderr || out.stdout || err.message).trim() });
  })));
}

ipcMain.handle('sbx:run', (_e, req) => sbxRun(req));

// Ce qu'il faut sur un PC Windows avant sbx, d'après la doc de Docker. Chaque étape demande les droits
// d'administrateur : elle s'ouvre dans un PowerShell à part, après la confirmation de Windows (UAC).
// La fenêtre ne peut lancer que ces commandes-ci, par leur id.
const SBX_PREREQS = [
  { id: 'windows-hyperv', label: "Activer la plateforme d'hyperviseur Windows, puis redémarrer le PC", cmd: 'Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All' },
  { id: 'windows-winget', label: 'Installer winget (inutile si « winget --version » répond déjà)', cmd: 'Install-PackageProvider -Name NuGet -Force; Install-Module -Name Microsoft.WinGet.Client -Force -Repository PSGallery; Repair-WinGetPackageManager -AllUsers' },
  { id: 'windows-sbx', label: 'Installer sbx', cmd: 'winget install -h Docker.sbx' },
];

// Arguments du PowerShell caché qui ouvre l'autre, administrateur, laissé ouvert pour qu'on lise le résultat.
// La commande passe encodée (-EncodedCommand) : ni guillemets ni « $ » à échapper.
function adminArgs(ps, cmd) {
  const encoded = Buffer.from(cmd, 'utf16le').toString('base64');
  return ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath '${ps}' -Verb RunAs -ArgumentList '-NoExit','-NoProfile','-EncodedCommand','${encoded}'`];
}

ipcMain.handle('sbx:prereqs', () => (isWin ? SBX_PREREQS : []));
ipcMain.handle('sbx:admin', (_e, id) => new Promise((resolve) => {
  const step = SBX_PREREQS.find((x) => x.id === id);
  if (!isWin || !step) return resolve({ error: 'Étape inconnue.' });
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  execFile(ps, adminArgs(ps, step.cmd), { windowsHide: true, timeout: 120000 }, (err, _out, stderr) => {
    if (!err) return resolve({});
    const why = (stderr || err.message).trim();
    resolve({ error: /annul|cancel/i.test(why) ? "Annulé : Windows n'a pas donné les droits d'administrateur." : why });
  });
}));

// Tunnels SSH : un « ssh -N » par tunnel, dans un pseudo-terminal caché pour qu'il puisse demander un mot de passe
// ou faire confirmer un nouveau serveur. La fenêtre affiche ces questions et renvoie la réponse.
const tunnels = new Map();
ipcMain.handle('tunnel:start', async (e, id, args) => {
  const env = await freshEnv();
  tunnels.get(id)?.kill();
  let term;
  try {
    term = pty.spawn(which(env, 'ssh'), args, { name: 'xterm-256color', cols: 200, rows: 24, cwd: os.homedir(), env, useConpty: isWin ? true : undefined });
  } catch (err) {
    return { error: err.message };
  }
  tunnels.set(id, term);
  term.onData((data) => !e.sender.isDestroyed() && e.sender.send('tunnel:data', id, data));
  term.onExit(({ exitCode }) => {
    if (tunnels.get(id) !== term) return;
    tunnels.delete(id);
    if (!e.sender.isDestroyed()) e.sender.send('tunnel:exit', id, exitCode);
  });
  return {};
});
ipcMain.on('tunnel:write', (_e, id, data) => tunnels.get(id)?.write(data));
ipcMain.on('tunnel:stop', (_e, id) => {
  const term = tunnels.get(id);
  tunnels.delete(id);
  term?.kill();
});
ipcMain.handle('ssh:config', () => {
  try {
    return fs.readFileSync(path.join(os.homedir(), '.ssh', 'config'), 'utf8');
  } catch {
    return '';
  }
});

// Mises à jour depuis les versions GitHub. La version installée avec Younesh-Setup télécharge la nouvelle
// en arrière-plan et l'installe à la fermeture. La portable fait de même en remplaçant son propre .exe,
// et signale juste la sortie si elle n'y arrive pas. Celle du .msi (souvent installée par la DSI) la signale aussi.
let updater;
function nsisUpdater() {
  if (!updater) {
    updater = require('electron-updater').autoUpdater;
    updater.on('update-downloaded', ({ version }) => win && !win.isDestroyed() && win.webContents.send('update:ready', version));
    updater.on('error', () => {});
  }
  return updater;
}

// Le nouvel .exe est posé à côté de l'ancien, après contrôle de l'empreinte publiée par GitHub.
let portableUpdate = null;
async function downloadPortable(release, tag) {
  const asset = (release.assets || []).find((a) => a.name === `Younesh-Portable-${tag}.exe`);
  const sha256 = /^sha256:([0-9a-f]{64})$/.exec(asset?.digest || '')?.[1];
  if (!sha256) return false;
  try {
    const res = await net.fetch(asset.browser_download_url);
    if (!res.ok) return false;
    const data = Buffer.from(await res.arrayBuffer());
    if (crypto.createHash('sha256').update(data).digest('hex') !== sha256) return false;
    const target = process.env.PORTABLE_EXECUTABLE_FILE;
    const file = `${target}.download`;
    fs.writeFileSync(file, data);
    portableUpdate = { file, target, version: tag };
    return true;
  } catch {
    return false;
  }
}

// Le .exe est verrouillé tant que Younesh tourne : un petit script attend sa fermeture pour le remplacer.
function applyPortableUpdate(relaunch) {
  const { file, target } = portableUpdate;
  portableUpdate = null;
  const quote = (p) => `"${p.replace(/%/g, '%%')}"`;
  const script = path.join(os.tmpdir(), `younesh-update-${process.pid}.cmd`);
  fs.writeFileSync(script, [
    '@echo off',
    'chcp 65001 >nul',
    'set /a tries=0',
    ':retry',
    `move /y ${quote(file)} ${quote(target)} >nul 2>&1 && goto done`,
    'set /a tries+=1',
    'if %tries% geq 60 goto end',
    'ping -n 2 127.0.0.1 >nul',
    'goto retry',
    ':done',
    ...(relaunch ? [`start "" ${quote(target)}`] : []),
    ':end',
    '(goto) 2>nul & del "%~f0"',
  ].join('\r\n'));
  spawn('cmd.exe', ['/d', '/c', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function newer(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

ipcMain.handle('update:check', async () => {
  if (!app.isPackaged) return null;
  // Seul l'installateur .exe laisse son désinstalleur à côté de Younesh.exe. Sur Mac, Younesh signale la nouvelle version.
  const fromSetup = isWin && !process.env.PORTABLE_EXECUTABLE_DIR && fs.existsSync(path.join(path.dirname(process.execPath), 'Uninstall Younesh.exe'));
  if (fromSetup) {
    nsisUpdater().checkForUpdates().catch(() => {});
    return null;
  }
  try {
    const res = await net.fetch('https://api.github.com/repos/jonasmelheb/younesh/releases/latest');
    const release = await res.json();
    const tag = String(release.tag_name || '').replace(/^v/, '');
    if (!tag || !newer(tag, app.getVersion())) return null;
    if (!process.env.PORTABLE_EXECUTABLE_FILE) return tag;
    if (portableUpdate?.version === tag) return null;
    if (!(await downloadPortable(release, tag))) return tag;
    if (win && !win.isDestroyed()) win.webContents.send('update:ready', tag);
    return null;
  } catch {
    return null;
  }
});
ipcMain.on('update:install', () => {
  if (!portableUpdate) return nsisUpdater().quitAndInstall(true, true);
  applyPortableUpdate(true);
  app.quit();
});
app.on('will-quit', () => portableUpdate && applyPortableUpdate(false));
ipcMain.handle('file:openJson', async () => {
  const res = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  return res.canceled ? null : fs.readFileSync(res.filePaths[0], 'utf8');
});
ipcMain.handle('file:saveJson', async (_e, name, text) => {
  const res = await dialog.showSaveDialog(win, { defaultPath: name, filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (!res.canceled) fs.writeFileSync(res.filePath, text);
  return !res.canceled;
});
// Couleurs de la fenêtre selon le thème, et effet Mica (Windows 11) ou vibrance (macOS).
ipcMain.on('win:chrome', (_e, { bg, fg, material }) => {
  if (!win) return;
  win.setBackgroundColor(material ? '#00000000' : bg);
  if (isWin) {
    win.setTitleBarOverlay?.({ color: bg, symbolColor: fg });
    win.setBackgroundMaterial?.(material ? 'mica' : 'none');
  } else if (process.platform === 'darwin') {
    win.setVibrancy(material ? 'sidebar' : null);
  }
});
ipcMain.on('win:flash', () => win && !win.isFocused() && win.flashFrame(true));
ipcMain.on('win:focus', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});
ipcMain.on('pty:write', (_e, id, data) => ptys.get(id)?.write(data));
ipcMain.on('pty:resize', (_e, id, cols, rows) => {
  try { ptys.get(id)?.resize(cols, rows); } catch {}
});
ipcMain.on('pty:kill', (_e, id) => ptys.get(id)?.kill());

// ---------- sbx et git ----------

ipcMain.handle('fs:hasGit', (_e, dir) => !!dir && fs.existsSync(path.join(dir, '.git')));

// sbx garde la description de chaque sandbox dans …\DockerSandboxes\sandboxes\state\sandboxd\runtimes\<nom>.json :
// « Spec.Template » est l'image. Seul ce champ est lu. null si le fichier est absent ou illisible.
ipcMain.handle('sbx:image', (_e, projet) => {
  if (!isWin || !/^[\w.-]+$/.test(projet || '')) return null;
  const file = path.join(process.env.LOCALAPPDATA || '', 'DockerSandboxes', 'sandboxes', 'state', 'sandboxd', 'runtimes', `${projet}.json`);
  try {
    const t = JSON.parse(fs.readFileSync(file, 'utf8'))?.Spec?.Template;
    return typeof t === 'string' ? t : '';
  } catch {
    return null;
  }
});

// Sur certains PC Windows, des git restent suspendus dès leur lancement quand leur parent disparaît.
// Celui de sbx garde alors .git\config.lock : le remote de la sandbox n'est pas posé et sbx attend, écran noir.
// Un git orphelin qui n'a jamais tourné (moins de 20 ms de processeur) depuis 30 s est arrêté, s'il est apparu
// après l'ouverture de la sandbox (« since », en ms) : les git plus anciens du PC ne sont jamais touchés.
// Le script renvoie en JSON les git arrêtés et ceux encore vivants ({ pid, created } en ms), pour releaseLock.
const stuckGitScript = (since) => `
$since = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(since)}).LocalDateTime
$old = (Get-Date).AddSeconds(-30)
$ms = { param($d) [DateTimeOffset]::new($d).ToUnixTimeMilliseconds() }
$killed = @()
foreach ($p in Get-CimInstance Win32_Process -Filter "Name = 'git.exe'") {
  if (-not $p.CreationDate -or $p.CreationDate -lt $since -or $p.CreationDate -gt $old) { continue }
  if (($p.KernelModeTime + $p.UserModeTime) -ge 200000) { continue }
  if (Get-Process -Id $p.ParentProcessId -ErrorAction SilentlyContinue) { continue }
  try {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
    $killed += [pscustomobject]@{ pid = [int]$p.ProcessId; created = & $ms $p.CreationDate }
  } catch {}
}
if ($killed.Count) { Wait-Process -Id ($killed | ForEach-Object { $_.pid }) -Timeout 5 -ErrorAction SilentlyContinue }
$alive = @(Get-CimInstance Win32_Process -Filter "Name = 'git.exe'" | Where-Object { $_.CreationDate } | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; created = & $ms $_.CreationDate } })
ConvertTo-Json -Compress -InputObject @{ killed = $killed; alive = $alive }`;

// Réponse du script. alive vaut null si elle est illisible : on ne sait pas quels git vivent, aucun verrou n'est retiré.
function parseGitScan(out) {
  try {
    const j = JSON.parse(out);
    const list = (x) => [].concat(x ?? []).filter((p) => Number.isInteger(p?.pid) && Number.isFinite(p?.created));
    return { killed: list(j.killed), alive: list(j.alive) };
  } catch {
    return { killed: [], alive: null };
  }
}

// git arrêtés ces 10 dernières minutes : le verrou d'un git arrêté lors d'une passe précédente peut être retiré plus tard.
const recentKills = [];

// Une seule passe à la fois : sur un PC lent, PowerShell peut mettre plus de 15 s. Renvoie les git encore vivants.
let killing = null;
function killStuckGit(since) {
  killing ??= new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', stuckGitScript(since)], { windowsHide: true, timeout: 30000 }, (_err, stdout) => {
    killing = null;
    const { killed, alive } = parseGitScan(stdout);
    const now = Date.now();
    recentKills.push(...killed.map((k) => ({ ...k, at: now })));
    while (recentKills.length && now - recentKills[0].at > 10 * 60000) recentKills.shift();
    resolve(alive);
  }));
  return killing;
}

// Un git tué ne retire pas son verrou : le dépôt resterait bloqué. Le verrou est retiré seulement si un git a été
// arrêté pour lui (lancé entre 30 s avant et 5 s après la pose du verrou, comme holdsLock dans la version Java),
// que ce git est bien mort, qu'aucun autre git lancé à ce moment-là ne vit encore, et que le verrou n'a pas été reposé.
function releaseLock(lock, alive) {
  if (!alive) return false;
  let locked;
  try {
    locked = fs.statSync(lock).mtimeMs;
  } catch {
    return false;
  }
  const sameTime = (created) => created >= locked - 30000 && created <= locked + 5000;
  if (!recentKills.some((k) => sameTime(k.created))) return false;
  if (alive.some((p) => sameTime(p.created))) return false;
  try {
    if (fs.statSync(lock).mtimeMs !== locked) return false;
    fs.unlinkSync(lock);
    return true;
  } catch {
    // Windows garde parfois le fichier ouvert un instant après la mort du processus : on réessaiera à la passe suivante.
    return false;
  }
}

const configLock = (dir) => path.join(dir, '.git', 'config.lock');

// Sandbox ouvertes : id du terminal → heure de lancement et dossier. Le nettoyage ne tourne que tant qu'il y en a une.
const sandboxes = new Map();
let gitTimer = null;
const oldestSandbox = () => (sandboxes.size ? Math.min(...[...sandboxes.values()].map((x) => x.since)) : null);

async function cleanSandboxes() {
  const alive = await killStuckGit(oldestSandbox());
  for (const dir of new Set([...sandboxes.values()].map((x) => x.dir).filter(Boolean))) releaseLock(configLock(dir), alive);
}

function watchSandbox(id, open, dir) {
  if (!isWin) return;
  if (open) sandboxes.set(id, { since: Date.now(), dir });
  else sandboxes.delete(id);
  if (sandboxes.size && !gitTimer) gitTimer = setInterval(cleanSandboxes, 15000);
  if (!sandboxes.size && gitTimer) {
    clearInterval(gitTimer);
    gitTimer = null;
  }
}

// « Git remote sandbox-NOM is not ready » : le remote est reposé ici, une fois le verrou parti.
// La commande affichée par sbx n'est jamais exécutée : seuls le nom et le port, vérifiés, sont repris.
ipcMain.handle('git:repairRemote', async (_e, dir, remote, port, repo) => {
  if (!isWin || !/^sandbox-[\w.-]+$/.test(remote) || !/^\d{2,5}$/.test(port) || !/^[\w.-]+$/.test(repo) || !fs.existsSync(path.join(dir, '.git'))) return false;
  const lock = configLock(dir);
  // Le git qui tient le verrou est apparu après l'ouverture de la sandbox ; à défaut, dans les 10 dernières minutes.
  const since = oldestSandbox() ?? Date.now() - 10 * 60000;
  for (let i = 0; i < 24 && fs.existsSync(lock); i++) {
    if (releaseLock(lock, await killStuckGit(since))) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (fs.existsSync(lock)) return false;
  const env = await freshEnv();
  const git = (...args) => new Promise((resolve) => execFile('git', ['-C', dir, ...args], { windowsHide: true, timeout: 30000, env }, (err) => resolve(!err)));
  return await git('config', '--replace-all', `remote.${remote}.url`, `git://127.0.0.1:${port}/${repo}`)
    && await git('config', '--replace-all', `remote.${remote}.fetch`, `+refs/heads/*:refs/remotes/${remote}/*`)
    && await git('config', '--add', `remote.${remote}.fetch`, `+refs/heads/*:refs/sandboxes/${remote.slice('sandbox-'.length)}/*`);
});

// Pas de menu par défaut : ses raccourcis (Ctrl+W, Ctrl+R…) voleraient les touches du terminal.
// Nécessaire pour que les notifications Windows portent le nom de l'app.
if (isWin) app.setAppUserModelId('com.jonasmelheb.younesh');

app.whenReady().then(() => {
  Menu.setApplicationMenu(isWin ? null : Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]));
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  claudeFiles = writeClaudeFiles(app.getPath('userData'), process.platform, powershell);
  createWindow();
});
app.on('window-all-closed', () => {
  for (const term of [...ptys.values(), ...tunnels.values()]) term.kill();
  app.quit();
});
