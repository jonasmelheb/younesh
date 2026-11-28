'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('./helpers/load');

// Les objets créés dans le contexte vm ont d'autres prototypes : on les compare après passage en JSON.
const plain = (x) => JSON.parse(JSON.stringify(x));

const r = loadRenderer();
const {
  basename, shortPath, quotePosix, startupCommand, shellArgs, announceCwd, fuzzy, clipboardFromOsc,
  apiBilling, claudeTitle, esc, followsCwd, isShortcut, settings,
} = r.pick('basename', 'shortPath', 'quotePosix', 'startupCommand', 'shellArgs', 'announceCwd', 'fuzzy', 'clipboardFromOsc',
  'apiBilling', 'claudeTitle', 'esc', 'followsCwd', 'isShortcut', 'settings');

const pwsh = { id: 'pwsh', path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoLogo'], family: 'powershell' };
const cmd = { id: 'cmd', path: 'C:\\Windows\\System32\\cmd.exe', args: [], family: 'cmd' };
const gitbash = { id: 'gitbash', path: 'C:\\Program Files\\Git\\bin\\bash.exe', args: ['--login', '-i'], family: 'posix' };
const wsl = { id: 'wsl', path: 'C:\\Windows\\System32\\wsl.exe', args: [], family: 'posix' };
const zsh = { id: 'zsh', path: '/bin/zsh', args: ['-l'], family: 'posix' };

test('basename rend le dernier élément d\'un chemin Windows ou Unix', () => {
  assert.equal(basename('C:\\code\\projet\\'), 'projet');
  assert.equal(basename('/home/moi/projet'), 'projet');
  assert.equal(basename('C:\\'), 'C:');
  assert.equal(basename('/'), '/');
  assert.equal(basename(''), '');
  assert.equal(basename(undefined), '');
});

test('shortPath remplace le dossier personnel par ~', () => {
  assert.equal(shortPath('C:\\Users\\moi\\code'), '~\\code');
  assert.equal(shortPath('D:\\autre'), 'D:\\autre');
  assert.equal(shortPath(''), '~');
});

test('quotePosix entoure de guillemets simples et échappe les siens', () => {
  assert.equal(quotePosix('/bin/bash'), "'/bin/bash'");
  assert.equal(quotePosix("l'été"), "'l'\\''été'");
});

test('startupCommand : nouvelle discussion Claude, puis reprise', () => {
  const s = { kind: 'claude', claudeId: 'abc', claudeArgs: '--model opus' };
  assert.equal(startupCommand(s, pwsh), 'claude --session-id abc --model opus');
  s.claudeStarted = true;
  assert.equal(startupCommand(s, pwsh), 'claude --resume abc --model opus; if (-not $?) { claude --session-id abc --model opus }');
  assert.equal(startupCommand(s, gitbash), 'claude --resume abc --model opus || claude --session-id abc --model opus');
  assert.equal(startupCommand({ kind: 'claude', claudeId: 'x' }, cmd), 'claude --session-id x');
});

test('startupCommand : sandbox sbx, ancienne commande de sandbox, shell', () => {
  assert.equal(startupCommand({ kind: 'sandbox', cwd: '/w', sbx: { projet: 'demo', created: false } }, zsh, false), 'sbx run --name=demo claude .');
  assert.equal(startupCommand({ kind: 'sandbox', cwd: 'C:\\w' }, pwsh), null);
  r.run("state.settings.sandboxCommand = ' docker sandbox run {dossier} '", 'settings');
  assert.equal(startupCommand({ kind: 'sandbox', cwd: 'C:\\mon dossier' }, pwsh), 'docker sandbox run "C:\\mon dossier"');
  r.run('delete state.settings.sandboxCommand', 'settings');
  assert.equal(startupCommand({ kind: 'shell', command: '  npm run dev ' }, pwsh), 'npm run dev');
  assert.equal(startupCommand({ kind: 'shell', command: '   ' }, pwsh), null);
  assert.equal(startupCommand({ kind: 'shell' }, pwsh), null);
});

test('shellArgs lance la commande selon le shell, puis garde le shell ouvert', () => {
  assert.deepEqual(plain(shellArgs(pwsh, null)), ['-NoLogo']);
  assert.deepEqual(plain(shellArgs(pwsh, 'claude')), ['-NoLogo', '-NoExit', '-Command', 'claude']);
  assert.deepEqual(plain(shellArgs(cmd, 'claude')), ['/K', 'claude']);
  assert.deepEqual(plain(shellArgs(wsl, 'claude')), ['-e', 'bash', '-lic', 'claude; exec bash -li']);
  assert.deepEqual(plain(shellArgs(gitbash, 'claude')), ['--login', '-i', '-i', '-c', "claude; exec 'C:\\Program Files\\Git\\bin\\bash.exe' --login -i"]);
  assert.deepEqual(plain(shellArgs(zsh, 'ls')), ['-l', '-i', '-c', "ls; exec '/bin/zsh' -l"]);
});

test('announceCwd fait annoncer le dossier courant par le shell', () => {
  const ps = plain(announceCwd(pwsh));
  assert.deepEqual(ps.args.slice(0, 3), ['-NoLogo', '-NoExit', '-Command']);
  assert.match(ps.args[3], /9;9;/);
  assert.deepEqual(plain(announceCwd(cmd)), { args: [], env: { PROMPT: '$e]9;9;$P$e\\$P$G' } });
  assert.match(announceCwd(gitbash).env.PROMPT_COMMAND, /pwd -W/);
  assert.deepEqual(plain(announceCwd(zsh)), { args: ['-l'] });
});

test('fuzzy : lettres dans l\'ordre, sans tenir compte des accents ni de la casse', () => {
  assert.equal(fuzzy('', 'peu importe'), 1);
  assert.equal(fuzzy('xyz', 'projet'), 0);
  assert.equal(fuzzy('tj', 'projet'), 0);
  assert.ok(fuzzy('ETE', 'été') > 0);
  // Consécutives et en début de mot : meilleur score.
  assert.ok(fuzzy('pro', 'projet') > fuzzy('pro', 'p-r-o'));
  assert.ok(fuzzy('ab', 'x ab') > fuzzy('ab', 'xab'));
  assert.equal(fuzzy('ab', 'ab'), 1 + 2 + 1 + 3);
});

test('clipboardFromOsc décode l\'écriture OSC 52, ignore la lecture', () => {
  const b64 = Buffer.from('copié ✓').toString('base64');
  assert.equal(clipboardFromOsc(`c;${b64}`), 'copié ✓');
  assert.equal(clipboardFromOsc(`;${b64}`), 'copié ✓');
  assert.equal(clipboardFromOsc('c;?'), null);
  assert.equal(clipboardFromOsc('p;aGk='), null);
  assert.equal(clipboardFromOsc('c;/w=='), null); // octet 0xFF : pas de l'UTF-8
});

test('apiBilling reconnaît Claude facturé à l\'API', () => {
  assert.equal(apiBilling('Opus 5 with medium effort · Claude API'), true);
  assert.equal(apiBilling('API Usage Billing'), true);
  assert.equal(apiBilling('Opus 5 ·\x1b[1CClaude\x1b[1CAPI\x1b[0m'), true);
  assert.equal(apiBilling('Opus 5 · Claude Max'), false);
  assert.equal(apiBilling('Opus 5 · Claude API-key'), false);
  assert.equal(apiBilling('· Claude APIs'), false);
});

test('claudeTitle lit le nom de la session dans le titre du terminal', () => {
  assert.equal(claudeTitle('✳ Refonte du menu'), 'Refonte du menu');
  assert.equal(claudeTitle('  ⠂ Tests  '), 'Tests');
  assert.equal(claudeTitle('✳ Claude Code'), null);
  assert.equal(claudeTitle('C:\\Windows\\System32\\cmd.exe'), null);
  assert.equal(claudeTitle('vim'), null);
  assert.equal(claudeTitle('✳'), null);
});

test('esc échappe le HTML', () => {
  assert.equal(esc('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(3), '3');
});

test('followsCwd : seuls les shells nus suivent le dossier courant', () => {
  assert.equal(followsCwd({ kind: 'shell' }), true);
  assert.equal(followsCwd({ kind: 'shell', command: '  ' }), true);
  assert.equal(followsCwd({ kind: 'shell', command: 'npm run dev' }), false);
  assert.equal(followsCwd({ kind: 'shell', helper: 'Installation' }), false);
  assert.equal(followsCwd({ kind: 'claude' }), false);
});

test('isShortcut : raccourcis de Younesh, le reste va au terminal', () => {
  const key = (k, mods = {}) => ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, ...mods });
  assert.equal(isShortcut(key('Tab', { ctrlKey: true })), true);
  assert.equal(isShortcut(key('F2')), true);
  assert.equal(isShortcut(key('T', { ctrlKey: true, shiftKey: true })), true);
  assert.equal(isShortcut(key('=', { ctrlKey: true })), true);
  assert.equal(isShortcut(key('PageDown', { ctrlKey: true })), true);
  assert.equal(isShortcut(key('c', { ctrlKey: true })), false);
  assert.equal(isShortcut(key('x', { ctrlKey: true, shiftKey: true })), false);
  assert.equal(isShortcut(key('t', { metaKey: true, shiftKey: true })), false);
});

test('isShortcut utilise Cmd sur Mac', () => {
  const mac = loadRenderer();
  mac.run("info = { platform: 'darwin', home: '/Users/moi' }", 'mac');
  const { isShortcut: macShortcut } = mac.pick('isShortcut');
  assert.equal(macShortcut({ key: 't', ctrlKey: false, metaKey: true, shiftKey: true }), true);
  assert.equal(macShortcut({ key: 't', ctrlKey: true, metaKey: false, shiftKey: true }), false);
});

test('settings complète les réglages enregistrés par les valeurs par défaut', () => {
  r.run('state.settings = { fontSize: 18, theme: "clair" }', 'settings');
  const st = settings();
  assert.equal(st.fontSize, 18);
  assert.equal(st.theme, 'clair');
  assert.equal(st.scrollback, 10000);
  assert.equal(st.defaultCwd, 'C:\\Users\\moi');
  assert.match(st.fontFamily, /Cascadia/);
  r.run('state.settings = {}', 'settings');
});

test('keepsBuffer : shells et SSH gardés, jamais une discussion d\'aide', () => {
  const { keepsBuffer } = r.pick('keepsBuffer');
  assert.equal(keepsBuffer({ kind: 'shell' }), true);
  assert.equal(keepsBuffer({ kind: 'ssh' }), true);
  assert.equal(keepsBuffer({ kind: 'shell', helper: 'Préparation du poste (sbx)' }), false);
  assert.equal(keepsBuffer({ kind: 'claude' }), false);
  assert.equal(keepsBuffer(undefined), false);
});

test('collectBuffers n\'enregistre pas une discussion d\'aide et oublie ce qu\'une ancienne version en avait gardé', () => {
  const box = loadRenderer();
  box.run(`state.closed = [{ id: 'aide-fermee', kind: 'shell', helper: 'Installation · demo' }];
    state.sessions = [{ id: 'shell', kind: 'shell' }, { id: 'aide', kind: 'shell', helper: 'Préparation du poste (sbx)' }]`, 'etat');
  box.set('savedBuffers', { aide: 'sbx secret … --value jeton-en-clair', 'aide-fermee': 'jeton-en-clair' });
  const { runtime, collectBuffers } = box.pick('runtime', 'collectBuffers');
  const rt = (text) => ({ serialize: { serialize: () => text } });
  runtime.set('shell', rt('ls'));
  runtime.set('aide', rt('sbx secret … --value jeton-en-clair'));
  assert.deepEqual(plain(collectBuffers()), { shell: 'ls' });
});

test('storedState n\'enregistre jamais une commande d\'aide qui attend un secret', () => {
  const box = loadRenderer();
  box.run(`state.sessions = [
    { id: 'aide', kind: 'shell', helper: 'Préparation du poste (sbx)', prefill: { text: 'sbx login --token $env:T', enter: true, secret: true } },
    { id: 'install', kind: 'shell', helper: 'Installation · demo', prefill: { text: 'sbx exec …', enter: false } }]`, 'etat');
  const { storedState, state } = box.pick('storedState', 'state');
  const stored = plain(storedState());
  assert.equal(stored.sessions[0].prefill, undefined);
  assert.equal(stored.sessions[0].helper, 'Préparation du poste (sbx)');
  assert.deepEqual(stored.sessions[1].prefill, { text: 'sbx exec …', enter: false });
  // L'état en mémoire garde la commande : startSession doit encore la taper.
  assert.equal(state.sessions[0].prefill.secret, true);
});

// startSession avec un faux terminal et un faux pty : rend les commandes tapées et l'environnement donné au shell.
async function launch(prefill, secrets) {
  const writes = [];
  const spawns = [];
  const box = loadRenderer({ spawn: async (opts) => (spawns.push(opts), { pid: 1 }), write: (id, text) => writes.push(text) });
  box.run(`shells = [{ id: 'powershell', path: 'pwsh.exe', args: [], family: 'powershell' }];
    state.sessions = [{ id: 'h1', kind: 'shell', helper: 'Préparation du poste (sbx)', shell: 'powershell', cwd: 'C:\\\\Users\\\\moi' }]`, 'etat');
  const rt = { el: { querySelector: () => null }, term: { cols: 80, rows: 24 } };
  box.set('ensureTerminal', () => rt);
  for (const name of ['safeFit', 'updateDot', 'save']) box.set(name, () => {});
  box.set('setTimeout', (fn) => fn());
  const { startSession, sessionById, secretEnvs } = box.pick('startSession', 'sessionById', 'secretEnvs');
  const s = sessionById('h1');
  s.prefill = prefill;
  if (secrets) secretEnvs.set('h1', secrets);
  await startSession(s);
  return { writes, spawns, rt, s };
}

test('startSession ne tape pas une commande à secret si ce lancement n\'a pas reçu la variable', async () => {
  const { writes, rt, s } = await launch({ text: 'sbx login --token $env:T', enter: true, secret: true });
  assert.deepEqual(writes, []);
  assert.equal(s.prefill, undefined);
  assert.equal(rt.withSecrets, false);
});

test('startSession tape la commande à secret quand la variable est là, et marque le shell', async () => {
  const { writes, spawns, rt } = await launch({ text: 'sbx login --token $env:T', enter: true, secret: true }, { T: 'jeton' });
  assert.deepEqual(writes, ['sbx login --token $env:T\r']);
  assert.equal(spawns[0].env.T, 'jeton');
  assert.equal(rt.withSecrets, true);
});

test('startSession tape toujours une commande d\'aide sans secret', async () => {
  const { writes } = await launch({ text: 'sbx version', enter: false });
  assert.deepEqual(writes, ['sbx version']);
});
