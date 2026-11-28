'use strict';

// Reprise de Claude : hook SessionStart, fichiers d'intégration de shell, transcripts et environnement des terminaux.
// Hors de Windows, le hook et les shells sont lancés pour de vrai, avec un HOME de test et un faux claude.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadMain, loadRenderer } = require('./helpers/load');

const plain = (x) => JSON.parse(JSON.stringify(x));

const m = loadMain();
const { claudeHook, writeClaudeFiles, savedClaudeId, hasTranscript, claudeConfigDir, claudeEnv, cleanEnv, presentFiles } = m.pick(
  'claudeHook', 'writeClaudeFiles', 'savedClaudeId', 'hasTranscript', 'claudeConfigDir', 'claudeEnv', 'cleanEnv', 'presentFiles');

const ID = '0f8e5f2c-3b1d-4c55-9a2e-6d7f8a9b0c1d';
const OTHER = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const posixOnly = { skip: process.platform === 'win32' && 'shells posix seulement' };
const has = (file) => fs.existsSync(file);

// Dossier temporaire dont le nom contient espace, apostrophe et accent, comme « C:\Users\Prénom Nom ».
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "younesh l'été "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test('claudeHook : powershell sous Windows, /bin/sh ailleurs, sans shell autour', () => {
  const win = plain(claudeHook('win32', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'));
  const [hook] = win.hooks.SessionStart[0].hooks;
  assert.equal(hook.type, 'command');
  assert.equal(hook.command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(hook.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.match(hook.args[3], /\$env:YOUNESH_ID_FILE/);
  assert.match(hook.args[3], /\^\[0-9a-fA-F-\]\{36\}\$/);
  // Une erreur (JSON illisible, dossier absent) ne doit rien afficher.
  assert.match(hook.args[3], /^\$ProgressPreference='SilentlyContinue'; try\{.*\}catch\{\}; exit 0$/);
  assert.equal(plain(claudeHook('win32')).hooks.SessionStart[0].hooks[0].command, 'powershell.exe');
  for (const platform of ['darwin', 'linux']) {
    const [sh] = plain(claudeHook(platform)).hooks.SessionStart[0].hooks;
    assert.equal(sh.command, '/bin/sh');
    assert.equal(sh.args[0], '-c');
    assert.match(sh.args[1], />\/dev\/null 2>&1; exit 0$/);
  }
});

test('writeClaudeFiles écrit le hook en JSON, les fichiers zsh et le bashrc', (t) => {
  const dir = tempDir(t);
  const files = plain(writeClaudeFiles(dir, 'darwin'));
  assert.deepEqual(files, {
    hook: path.join(dir, 'claude-hook.json'),
    ids: path.join(dir, 'claude-ids'),
    zdotdir: path.join(dir, 'shell', 'zsh'),
    bashrc: path.join(dir, 'shell', 'bashrc'),
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(files.hook, 'utf8')), plain(claudeHook('darwin')));
  assert.ok(fs.statSync(files.ids).isDirectory());
  for (const name of ['.zshenv', '.zprofile', '.zshrc', '.zlogin']) assert.ok(has(path.join(files.zdotdir, name)), name);
  assert.match(fs.readFileSync(files.bashrc, 'utf8'), /function claude \{/);
  // Réécrit à chaque démarrage : l'id déjà noté d'une discussion reste.
  write(path.join(files.ids, 'discussion'), ID);
  writeClaudeFiles(dir, 'win32', 'powershell.exe');
  assert.equal(fs.readFileSync(path.join(files.ids, 'discussion'), 'utf8'), ID);
  assert.equal(JSON.parse(fs.readFileSync(files.hook, 'utf8')).hooks.SessionStart[0].hooks[0].command, 'powershell.exe');
});

test('writeClaudeFiles rend null si le dossier ne peut pas être écrit', (t) => {
  const dir = tempDir(t);
  write(path.join(dir, 'fichier'), '');
  assert.equal(writeClaudeFiles(path.join(dir, 'fichier', 'dessous'), 'darwin'), null);
});

test('savedClaudeId ne rend qu\'un UUID, et refuse un id de discussion qui sortirait du dossier', (t) => {
  const ids = tempDir(t);
  write(path.join(ids, 'a'), `${ID}\n`);
  write(path.join(ids, 'b'), 'pas un id');
  write(path.join(ids, 'c'), '');
  assert.equal(savedClaudeId(ids, 'a'), ID);
  assert.equal(savedClaudeId(ids, 'b'), null);
  assert.equal(savedClaudeId(ids, 'c'), null);
  assert.equal(savedClaudeId(ids, 'absent'), null);
  assert.equal(savedClaudeId(ids, '../a'), null);
  assert.equal(savedClaudeId(ids, undefined), null);
});

test('hasTranscript cherche <id>.jsonl dans chaque projet, sans lire les fichiers', (t) => {
  const config = tempDir(t);
  assert.equal(hasTranscript(config, ID), false);
  write(path.join(config, 'projects', '-Users-moi-projet', `${ID}.jsonl`), '');
  write(path.join(config, 'projects', '-Users-moi-autre', `${OTHER}.txt`), '');
  assert.equal(hasTranscript(config, ID), true);
  assert.equal(hasTranscript(config, OTHER), false);
  assert.equal(hasTranscript(config, '*'), false);
  assert.equal(hasTranscript(path.join(config, 'absent'), ID), false);
});

test('claudeConfigDir suit CLAUDE_CONFIG_DIR, sinon ~/.claude', () => {
  assert.equal(claudeConfigDir({ CLAUDE_CONFIG_DIR: '/ailleurs' }), '/ailleurs');
  assert.equal(claudeConfigDir({ Claude_Config_Dir: 'D:\\claude' }), 'D:\\claude');
  assert.equal(claudeConfigDir({}), path.join(os.homedir(), '.claude'));
  assert.equal(claudeConfigDir({ CLAUDE_CONFIG_DIR: '' }), path.join(os.homedir(), '.claude'));
});

test('claudeEnv : fichier d\'id et hook, ZDOTDIR pour zsh seulement', () => {
  const files = { hook: '/d/claude-hook.json', ids: '/d/claude-ids', zdotdir: '/d/shell/zsh', bashrc: '/d/shell/bashrc' };
  const base = { YOUNESH_ID_FILE: path.join('/d/claude-ids', 's1'), YOUNESH_CLAUDE_SETTINGS: '/d/claude-hook.json' };
  assert.deepEqual(plain(claudeEnv({}, 's1', '/bin/bash', files)), base);
  assert.deepEqual(plain(claudeEnv({}, 's1', '/bin/zsh', files)), { ...base, ZDOTDIR: '/d/shell/zsh' });
  assert.deepEqual(plain(claudeEnv({ ZDOTDIR: '/home/moi/.config/zsh' }, 's1', '/bin/zsh', files)),
    { ...base, ZDOTDIR: '/d/shell/zsh', YOUNESH_USER_ZDOTDIR: '/home/moi/.config/zsh' });
  // Younesh lancé depuis un de ses terminaux pas encore remis : son propre dossier n'est pas celui de l'utilisateur.
  assert.deepEqual(plain(claudeEnv({ ZDOTDIR: '/d/shell/zsh' }, 's1', '/bin/zsh', files)), { ...base, ZDOTDIR: '/d/shell/zsh' });
  assert.deepEqual(plain(claudeEnv({}, '../x', '/bin/zsh', files)), {});
  assert.deepEqual(plain(claudeEnv({}, 's1', '/bin/zsh', null)), {});
});

test('presentFiles ne garde que les fichiers d\'intégration encore là, vérifiés au lancement', (t) => {
  const files = plain(writeClaudeFiles(tempDir(t), 'darwin'));
  assert.deepEqual(plain(presentFiles(files)), files);
  fs.rmSync(path.join(files.zdotdir, '.zshrc'));
  assert.deepEqual(plain(presentFiles(files)), { ...files, zdotdir: null });
  fs.rmSync(files.bashrc);
  assert.deepEqual(plain(presentFiles(files)), { ...files, zdotdir: null, bashrc: null });
  // Sans ZDOTDIR de Younesh, zsh garde celui de l'utilisateur.
  assert.equal('ZDOTDIR' in plain(claudeEnv({}, 's1', '/bin/zsh', presentFiles(files))), false);
  fs.rmSync(files.hook);
  assert.equal(presentFiles(files), null);
  assert.equal(presentFiles(null), null);
});

test('cleanEnv retire aussi les variables que Younesh pose dans ses terminaux', () => {
  const parent = { PATH: '/bin', YOUNESH_ID_FILE: '/d/claude-ids/x', YOUNESH_CLAUDE_SETTINGS: '/d/h.json', YOUNESH_USER_ZDOTDIR: '/z', YOUNESH_BASH_LOGIN: '1' };
  assert.deepEqual(plain(cleanEnv(parent)), { PATH: '/bin' });
});

// ---------- Pour de vrai ----------

const hookScript = () => plain(claudeHook('darwin')).hooks.SessionStart[0].hooks[0].args[1];
const runHook = (input, env) => spawnSync('/bin/sh', ['-c', hookScript()], { input, env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' });

test('le hook sh note le session_id dans $YOUNESH_ID_FILE, sans rien écrire', posixOnly, (t) => {
  const file = path.join(tempDir(t), 'claude-ids', 'discussion');
  fs.mkdirSync(path.dirname(file));
  const start = runHook(JSON.stringify({ session_id: ID, transcript_path: '/x/y.jsonl', hook_event_name: 'SessionStart', source: 'startup' }), { YOUNESH_ID_FILE: file });
  assert.deepEqual([start.status, start.stdout, start.stderr], [0, '', '']);
  assert.equal(fs.readFileSync(file, 'utf8'), ID);
  // Après /clear, Claude change d'id : le fichier suit. Le JSON peut aussi être indenté.
  const clear = runHook(`{\n  "session_id" : "${OTHER}",\n  "source": "clear"\n}`, { YOUNESH_ID_FILE: file });
  assert.deepEqual([clear.status, clear.stdout, clear.stderr], [0, '', '']);
  assert.equal(fs.readFileSync(file, 'utf8'), OTHER);
});

test('le hook sh ignore un id invalide, une variable absente ou un dossier manquant', posixOnly, (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'discussion');
  for (const [input, env] of [
    [JSON.stringify({ session_id: 'court' }), { YOUNESH_ID_FILE: file }],
    ['pas du json', { YOUNESH_ID_FILE: file }],
    [JSON.stringify({ session_id: ID }), {}],
    [JSON.stringify({ session_id: ID }), { YOUNESH_ID_FILE: path.join(dir, 'absent', 'discussion') }],
  ]) {
    const r = runHook(input, env);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], input);
  }
  assert.equal(has(file), false);
});

// Un HOME de test avec un faux claude qui affiche ses arguments, un par ligne.
function fakeHome(t) {
  const root = tempDir(t);
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  write(path.join(bin, 'claude'), '#!/bin/sh\nfor a in "$@"; do printf "arg:%s\\n" "$a"; done\n');
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  fs.mkdirSync(home);
  const files = writeClaudeFiles(path.join(root, "données d'appli"), 'darwin');
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TERM: 'dumb', YOUNESH_CLAUDE_SETTINGS: files.hook };
  return { root, home, files, env };
}

const lines = (out) => out.split('\n').filter((l) => /^(arg|rc|ok|zdotdir|type):/.test(l));
const args = (out) => lines(out).filter((l) => l.startsWith('arg:')).map((l) => l.slice(4));
const zshExists = has('/bin/zsh') && process.platform !== 'win32';
const bashExists = has('/bin/bash') && process.platform !== 'win32';

test('zsh : la fonction claude existe après le .zshrc de l\'utilisateur, ZDOTDIR est remis', { skip: !zshExists && 'pas de zsh' }, (t) => {
  const { home, files, env } = fakeHome(t);
  write(path.join(home, '.zshenv'), 'export ENV_LU=1\n');
  write(path.join(home, '.zprofile'), 'export PROFILE_LU=1\n');
  write(path.join(home, '.zshrc'), 'export RC_LU=1\ntypeset -A table\ntable[cle]=valeur\n');
  write(path.join(home, '.zlogin'), 'export LOGIN_LU=1\n');
  const script = [
    'print -r -- "type:$(whence -w claude)"',
    'print -r -- "rc:$ENV_LU$PROFILE_LU$RC_LU$LOGIN_LU ${table[cle]}"',
    'print -r -- "zdotdir:${ZDOTDIR-absent}"',
    'claude --model opus',
  ].join('; ');
  const zenv = { ...env, ...plain(claudeEnv({}, 's1', '/bin/zsh', files)) };
  const r = spawnSync('/bin/zsh', ['-l', '-i', '-c', script], { env: zenv, encoding: 'utf8', input: '' });
  assert.deepEqual(lines(r.stdout).slice(0, 3), ['type:claude: function', 'rc:1111 valeur', 'zdotdir:absent']);
  assert.deepEqual(args(r.stdout), ['--settings', files.hook, '--model', 'opus']);
  // Des --settings déjà là : la commande passe telle quelle.
  const own = spawnSync('/bin/zsh', ['-l', '-i', '-c', 'claude --settings autre.json -p salut'], { env: zenv, encoding: 'utf8', input: '' });
  assert.deepEqual(args(own.stdout), ['--settings', 'autre.json', '-p', 'salut']);
  // Shell interactif sans connexion : .zshrc remet lui-même ZDOTDIR.
  const plainShell = spawnSync('/bin/zsh', ['-i', '-c', 'print -r -- "zdotdir:${ZDOTDIR-absent}"; claude'], { env: zenv, encoding: 'utf8', input: '' });
  assert.deepEqual(lines(plainShell.stdout), ['zdotdir:absent', 'arg:--settings', `arg:${files.hook}`]);
});

test('zsh : le ZDOTDIR de l\'utilisateur est suivi, aussi quand son .zshenv le change', { skip: !zshExists && 'pas de zsh' }, (t) => {
  const { home, files, env } = fakeHome(t);
  const mine = path.join(home, '.config', 'zsh');
  write(path.join(mine, '.zshrc'), 'export RC_LU=1\n');
  const r = spawnSync('/bin/zsh', ['-l', '-i', '-c', 'print -r -- "rc:$RC_LU"; print -r -- "zdotdir:$ZDOTDIR"; claude'],
    { env: { ...env, ...plain(claudeEnv({ ZDOTDIR: mine }, 's1', '/bin/zsh', files)) }, encoding: 'utf8', input: '' });
  assert.deepEqual(lines(r.stdout), ['rc:1', `zdotdir:${mine}`, 'arg:--settings', `arg:${files.hook}`]);
  // Le .zshenv de $HOME range le reste ailleurs.
  write(path.join(home, '.zshenv'), `export ZDOTDIR='${mine.replace(/'/g, "'\\''")}'\n`);
  const moved = spawnSync('/bin/zsh', ['-l', '-i', '-c', 'print -r -- "rc:$RC_LU"; print -r -- "zdotdir:$ZDOTDIR"; claude'],
    { env: { ...env, ...plain(claudeEnv({}, 's1', '/bin/zsh', files)) }, encoding: 'utf8', input: '' });
  assert.deepEqual(lines(moved.stdout), ['rc:1', `zdotdir:${mine}`, 'arg:--settings', `arg:${files.hook}`]);
});

test('zsh : l\'historique reste celui de l\'utilisateur quand /etc/zshrc pose HISTFILE avec ZDOTDIR', { skip: !zshExists && 'pas de zsh' }, (t) => {
  const { home, files, env } = fakeHome(t);
  const zenv = { ...env, ...plain(claudeEnv({}, 's1', '/bin/zsh', files)) };
  const script = 'print -r -- "zdotdir:$HISTFILE"';
  // /etc/zshrc simulé : HISTFILE=${ZDOTDIR:-$HOME}/.zsh_history, lu quand ZDOTDIR mène encore au dossier de Younesh.
  const simulated = spawnSync('/bin/zsh', ['-l', '-i', '-c', script], { env: { ...zenv, HISTFILE: path.join(files.zdotdir, '.zsh_history') }, encoding: 'utf8', input: '' });
  assert.deepEqual(lines(simulated.stdout), [`zdotdir:${path.join(home, '.zsh_history')}`]);
  // Avec un ZDOTDIR à l'utilisateur, l'historique va dans son dossier, comme sans Younesh.
  const mine = path.join(home, '.config', 'zsh');
  const custom = spawnSync('/bin/zsh', ['-l', '-i', '-c', script],
    { env: { ...env, ...plain(claudeEnv({ ZDOTDIR: mine }, 's1', '/bin/zsh', files)), HISTFILE: path.join(files.zdotdir, '.zsh_history') }, encoding: 'utf8', input: '' });
  assert.deepEqual(lines(custom.stdout), [`zdotdir:${path.join(mine, '.zsh_history')}`]);
  // Un HISTFILE choisi ailleurs n'est pas touché.
  const other = spawnSync('/bin/zsh', ['-i', '-c', script], { env: { ...zenv, HISTFILE: '/ailleurs/histo' }, encoding: 'utf8', input: '' });
  const etc = fs.existsSync('/etc/zshrc') && /HISTFILE=\$\{ZDOTDIR:-\$HOME\}/.test(fs.readFileSync('/etc/zshrc', 'utf8'));
  // Le vrai /etc/zshrc d'Apple, s'il le fait, réécrit HISTFILE : il doit finir dans $HOME aussi.
  assert.deepEqual(lines(other.stdout), [`zdotdir:${etc ? path.join(home, '.zsh_history') : '/ailleurs/histo'}`]);
});

test('bash : --rcfile charge ~/.bashrc, ou les fichiers de connexion, puis la fonction claude', { skip: !bashExists && 'pas de bash' }, (t) => {
  const { home, files, env } = fakeHome(t);
  write(path.join(home, '.bashrc'), 'export RC_LU=bashrc\n');
  write(path.join(home, '.bash_profile'), 'export RC_LU=profile\n');
  const script = 'echo "type:$(type -t claude)"; echo "rc:$RC_LU"; claude --resume x';
  const rc = spawnSync('/bin/bash', ['--rcfile', files.bashrc, '-i', '-c', script], { env, encoding: 'utf8', input: '' });
  assert.deepEqual(lines(rc.stdout), ['type:function', 'rc:bashrc', 'arg:--settings', `arg:${files.hook}`, 'arg:--resume', 'arg:x']);
  const login = spawnSync('/bin/bash', ['--rcfile', files.bashrc, '-i', '-c', script], { env: { ...env, YOUNESH_BASH_LOGIN: '1' }, encoding: 'utf8', input: '' });
  assert.deepEqual(lines(login.stdout).slice(0, 2), ['type:function', 'rc:profile']);
  // Sans hook connu, claude est lancé tel quel.
  const none = spawnSync('/bin/bash', ['--rcfile', files.bashrc, '-i', '-c', 'claude -c'], { env: { ...env, YOUNESH_CLAUDE_SETTINGS: '' }, encoding: 'utf8', input: '' });
  assert.deepEqual(args(none.stdout), ['-c']);
});

// Ce que le renderer lance pour de vrai, dans un pseudo-terminal comme celui de Younesh : la commande de démarrage,
// puis le shell relancé par exec, interactif, qui reçoit les lignes tapées.
function launchFor(t, shell, s, found, typed) {
  const { home, files, env } = fakeHome(t);
  write(path.join(home, '.zshrc'), 'export RC_LU=1\n');
  write(path.join(home, '.bashrc'), 'export RC_LU=1\n');
  write(path.join(home, '.bash_profile'), '. "$HOME/.bashrc"\n');
  const r = loadRenderer();
  r.set('info', { platform: process.platform, home, claude: files });
  const { startupCommand, shellLaunch } = r.pick('startupCommand', 'shellLaunch');
  const launch = plain(shellLaunch(shell, startupCommand(s, shell, undefined, found), { announce: true, integrate: true }));
  const fullEnv = { ...env, ...launch.env, ...plain(claudeEnv({}, 'discussion', shell.path, files)) };
  const pty = require('@lydell/node-pty');
  return new Promise((resolve, reject) => {
    const term = pty.spawn(shell.path, launch.args, { name: 'xterm', cols: 400, rows: 40, cwd: home, env: fullEnv });
    let out = '';
    const timer = setTimeout(() => (term.kill(), reject(new Error(`pas de fin : ${out}`))), 10000);
    term.onData((d) => (out += d));
    term.onExit(() => {
      clearTimeout(timer);
      resolve({ home, files, out: out.split('\n').map((l) => l.replace(/\r/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')).join('\n') });
    });
    setTimeout(() => term.write([...typed, 'exit'].join('\r') + '\r'), 500);
  });
}

test('de bout en bout, zsh : Claude reprend avec le hook, et le shell relancé garde la fonction', { skip: !zshExists && 'pas de zsh' }, async (t) => {
  const zsh = { id: 'zsh', path: '/bin/zsh', args: ['-l'], family: 'posix' };
  const { home, files, out } = await launchFor(t, zsh, { kind: 'shell', claudeLive: true }, { id: ID, exists: true },
    ['print -r -- "type:$(whence -w claude)"', 'print -r -- "rc:$RC_LU"']);
  assert.deepEqual(lines(out), ['arg:--settings', `arg:${files.hook}`, 'arg:--resume', `arg:${ID}`, 'type:claude: function', 'rc:1']);
  // Le shell relancé annonce son dossier à chaque invite (OSC 9;9) : Younesh sait que Claude ne tourne plus.
  assert.ok(out.includes(`\x1b]9;9;${home}\x1b\\`), out);
  assert.ok(out.indexOf('\x1b]9;9;') > out.indexOf(`arg:${ID}`), 'annonce après la sortie de claude');
});

test('de bout en bout, bash : nouvelle discussion Claude avec le hook, et le shell relancé garde la fonction', { skip: !bashExists && 'pas de bash' }, async (t) => {
  const bash = { id: 'bash', path: '/bin/bash', args: ['-l'], family: 'posix' };
  const { files, out } = await launchFor(t, bash, { kind: 'claude', claudeId: ID, claudeArgs: '--model opus' }, { id: ID, exists: false },
    ['echo "type:$(type -t claude)"', 'echo "rc:$RC_LU"']);
  assert.deepEqual(lines(out), ['arg:--settings', `arg:${files.hook}`, 'arg:--session-id', `arg:${ID}`, 'arg:--model', 'arg:opus', 'type:function', 'rc:1']);
});
