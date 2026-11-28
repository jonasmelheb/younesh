'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('./helpers/load');

// Les objets créés dans le contexte vm ont d'autres prototypes : on les compare après passage en JSON.
const plain = (x) => JSON.parse(JSON.stringify(x));

const r = loadRenderer();
const {
  basename, shortPath, quotePosix, startupCommand, shellLaunch, fuzzy, clipboardFromOsc,
  apiBilling, claudeTitle, esc, followsCwd, isShortcut, settings, quoteFor, hooked, resumesClaude, setInClaude,
} = r.pick('basename', 'shortPath', 'quotePosix', 'startupCommand', 'shellLaunch', 'fuzzy', 'clipboardFromOsc',
  'apiBilling', 'claudeTitle', 'esc', 'followsCwd', 'isShortcut', 'settings', 'quoteFor', 'hooked', 'resumesClaude', 'setInClaude');
const shellArgs = (shell, cmd) => shellLaunch(shell, cmd).args;
const announceCwd = (shell) => shellLaunch(shell, null, { announce: true });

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
  assert.equal(startupCommand(s, pwsh), 'claude --resume abc --model opus; if ($LASTEXITCODE) { claude --session-id abc --model opus }');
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
  assert.equal(shellArgs(cmd, 'claude'), '/S /K "claude"');
  assert.equal(shellArgs(cmd, 'docker sandbox run "C:\\mon dossier"'), '/S /K "docker sandbox run "C:\\mon dossier""');
  assert.deepEqual(plain(shellArgs(wsl, 'claude')), ['-e', 'bash', '-lic', 'claude; exec bash -li']);
  assert.deepEqual(plain(shellArgs(gitbash, 'claude')), ['--login', '-i', '-i', '-c', "claude; exec 'C:\\Program Files\\Git\\bin\\bash.exe' --login -i"]);
  assert.deepEqual(plain(shellArgs(zsh, 'ls')), ['-l', '-i', '-c', "ls; exec '/bin/zsh' -l"]);
});

test('announceCwd fait annoncer le dossier courant par le shell', () => {
  const ps = plain(announceCwd(pwsh));
  assert.deepEqual(ps.args.slice(0, 3), ['-NoLogo', '-NoExit', '-Command']);
  assert.match(ps.args[3], /9;9;/);
  // Entre les parenthèses de Write, la virgule sépare ses arguments : -f doit être dans ses propres parenthèses.
  assert.ok(ps.args[3].includes("[Console]::Write(('{0}]9;9;{1}{0}\\' -f [char]27,$PWD.ProviderPath))"));
  assert.deepEqual(plain(announceCwd(cmd)), { args: [], env: { PROMPT: '$e]9;9;$P$e\\$P$G' } });
  assert.match(announceCwd(gitbash).env.PROMPT_COMMAND, /pwd -W/);
  assert.deepEqual(plain(announceCwd(zsh)), { args: ['-l'], env: {} });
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

// ---------- Reprise de Claude ----------

// Chemins avec espace, apostrophe et accent, comme C:\Users\Prénom Nom.
const WIN_DATA = "C:\\Users\\Prénom D'Été\\AppData\\Roaming\\Younesh";
const winClaude = { hook: `${WIN_DATA}\\claude-hook.json`, ids: `${WIN_DATA}\\claude-ids`, zdotdir: `${WIN_DATA}\\shell\\zsh`, bashrc: `${WIN_DATA}\\shell\\bashrc` };
const MAC_DATA = "/Users/moi/Library/Application Support/Younesh l'été";
const macClaude = { hook: `${MAC_DATA}/claude-hook.json`, ids: `${MAC_DATA}/claude-ids`, zdotdir: `${MAC_DATA}/shell/zsh`, bashrc: `${MAC_DATA}/shell/bashrc` };
const bash = { id: 'bash', path: '/bin/bash', args: ['-l'], family: 'posix' };
const fish = { id: 'fish', path: '/opt/homebrew/bin/fish', args: ['-l'], family: 'posix' };
const ID = '0f8e5f2c-3b1d-4c55-9a2e-6d7f8a9b0c1d';

// Les appels à claudeFind et claudeForget ne répondent jamais ici : seules les fonctions pures sont testées.
function withInfo(platform, claude, fn) {
  r.set('info', { platform, home: platform === 'win32' ? 'C:\\Users\\moi' : '/Users/moi', claude });
  try {
    fn();
  } finally {
    r.set('info', { platform: 'win32', home: 'C:\\Users\\moi' });
  }
}

test('quoteFor entoure un chemin selon le shell', () => {
  assert.equal(quoteFor(pwsh, "C:\\Pré D'Été\\h.json"), "'C:\\Pré D''Été\\h.json'");
  assert.equal(quoteFor(cmd, "C:\\Pré D'Été\\h.json"), "\"C:\\Pré D'Été\\h.json\"");
  assert.equal(quoteFor(gitbash, "C:\\Pré D'Été\\h.json"), "'C:\\Pré D'\\''Été\\h.json'");
});

test('startupCommand : discussion Claude avec le hook, reprise seulement si le transcript existe', () => withInfo('win32', winClaude, () => {
  const s = { kind: 'claude', claudeId: ID, claudeArgs: '--model opus', claudeStarted: true };
  const hookPs = "'C:\\Users\\Prénom D''Été\\AppData\\Roaming\\Younesh\\claude-hook.json'";
  // Pas de transcript : plus de --resume voué à l'échec, même si Claude a déjà été lancé.
  assert.equal(startupCommand(s, pwsh, undefined, { id: ID, exists: false }), `claude --settings ${hookPs} --session-id ${ID} --model opus`);
  assert.equal(startupCommand(s, pwsh, undefined, { id: ID, exists: true }),
    `claude --settings ${hookPs} --resume ${ID} --model opus; if ($LASTEXITCODE) { claude --settings ${hookPs} --session-id ${ID} --model opus }`);
  const hookCmd = `"${winClaude.hook}"`;
  assert.equal(startupCommand(s, cmd, undefined, { id: ID, exists: true }), `claude --settings ${hookCmd} --resume ${ID} --model opus || claude --settings ${hookCmd} --session-id ${ID} --model opus`);
  const hookSh = "'C:\\Users\\Prénom D'\\''Été\\AppData\\Roaming\\Younesh\\claude-hook.json'";
  assert.equal(startupCommand({ kind: 'claude', claudeId: ID }, gitbash, undefined, { id: ID, exists: false }), `claude --settings ${hookSh} --session-id ${ID}`);
  // L'id noté par le hook (après /clear ou /resume) passe avant celui de Younesh.
  assert.equal(startupCommand({ kind: 'claude', claudeId: 'ancien' }, pwsh, undefined, { id: ID, exists: false }), `claude --settings ${hookPs} --session-id ${ID}`);
  // Sans réponse de main.js (WSL, erreur) : comme avant.
  assert.equal(startupCommand(s, wsl, undefined, null), `claude --resume ${ID} --model opus || claude --session-id ${ID} --model opus`);
}));

test('startupCommand : un terminal où Claude tournait le reprend, s\'il a un transcript', () => withInfo('darwin', macClaude, () => {
  const hook = "'/Users/moi/Library/Application Support/Younesh l'\\''été/claude-hook.json'";
  const s = { kind: 'shell', claudeLive: true };
  assert.equal(startupCommand(s, zsh, undefined, { id: ID, exists: true }), `claude --settings ${hook} --resume ${ID}`);
  assert.equal(startupCommand(s, zsh, undefined, { id: ID, exists: false }), null);
  assert.equal(startupCommand(s, zsh, undefined, { id: null, exists: false }), null);
  assert.equal(startupCommand(s, zsh, undefined, null), null);
  assert.equal(startupCommand({ kind: 'shell', claudeLive: false }, zsh, undefined, { id: ID, exists: true }), null);
  // La commande de la discussion passe d'abord, puis Claude reprend.
  assert.equal(startupCommand({ ...s, command: ' source .venv/bin/activate ' }, zsh, undefined, { id: ID, exists: true }), `source .venv/bin/activate; claude --settings ${hook} --resume ${ID}`);
  assert.equal(startupCommand({ ...s, command: 'npm run dev' }, zsh, undefined, { id: ID, exists: false }), 'npm run dev');
  assert.equal(resumesClaude(s, { id: ID, exists: true }), true);
  assert.equal(resumesClaude({ kind: 'claude', claudeLive: true }, { id: ID, exists: true }), false);
}));

test('startupCommand : cmd enchaîne la commande et la reprise avec &', () => withInfo('win32', winClaude, () => {
  assert.equal(startupCommand({ kind: 'shell', claudeLive: true, command: 'cd src' }, cmd, undefined, { id: ID, exists: true }),
    `cd src & claude --settings "${winClaude.hook}" --resume ${ID}`);
}));

test('hooked : discussions locales claude et shell seulement', () => {
  withInfo('win32', winClaude, () => {
    assert.equal(hooked({ kind: 'claude' }, pwsh), true);
    assert.equal(hooked({ kind: 'shell' }, cmd), true);
    assert.equal(hooked({ kind: 'shell' }, wsl), false);
    assert.equal(hooked({ kind: 'shell', helper: 'sbx-prereqs' }, pwsh), false);
    assert.equal(hooked({ kind: 'sandbox' }, pwsh), false);
    assert.equal(hooked({ kind: 'ssh', ssh: { host: 'x' } }, pwsh), false);
    assert.equal(hooked({ kind: 'shell' }, undefined), false);
  });
  assert.equal(hooked({ kind: 'shell' }, pwsh), false);
});

test('shellLaunch : PowerShell définit la fonction claude après le profil, sans guillemet double', () => withInfo('win32', winClaude, () => {
  const { args } = plain(shellLaunch(pwsh, 'claude --version', { announce: true, integrate: true }));
  assert.deepEqual(args.slice(0, 3), ['-NoLogo', '-NoExit', '-Command']);
  const [def, ...rest] = args[3].split('; $global:__younesh_prompt=');
  assert.match(def, /^function global:claude \{/);
  assert.match(def, /-CommandType Application/);
  assert.match(def, /-CommandType ExternalScript/);
  assert.match(def, /\$args -contains '--settings'/);
  assert.match(def, /--settings \$env:YOUNESH_CLAUDE_SETTINGS @args/);
  // Entrée pipée transmise seulement quand il y en a une : $input sans condition priverait claude du terminal.
  assert.equal(def.match(/\$input \| & \$c\.Source/g).length, 2);
  assert.equal(def.match(/if \(\$MyInvocation\.ExpectingInput\) \{ \$input \|/g).length, 2);
  assert.doesNotMatch(def, /\$\?/);
  assert.equal(rest.length, 1);
  assert.match(args[3], /9;9;/);
  assert.match(args[3], /; claude --version$/);
  assert.doesNotMatch(args[3], /"/);
  // Intégration seule, sans commande ni annonce.
  const only = plain(shellLaunch(pwsh, null, { integrate: true })).args;
  assert.equal(only.length, 4);
  assert.match(only[3], /^function global:claude \{.*\}$/);
}));

test('shellLaunch : cmd pose une macro doskey, puis la commande, dans une ligne déjà prête', () => withInfo('win32', winClaude, () => {
  const launch = plain(shellLaunch(cmd, `claude --settings "${winClaude.hook}" --resume ${ID}`, { announce: true, integrate: true }));
  assert.equal(launch.args, `/S /K "doskey claude=claude --settings "%YOUNESH_CLAUDE_SETTINGS%" $* & claude --settings "${winClaude.hook}" --resume ${ID}"`);
  assert.equal(launch.env.PROMPT, '$e]9;9;$P$e\\$P$G');
  assert.equal(plain(shellLaunch(cmd, null, { integrate: true })).args, '/S /K "doskey claude=claude --settings "%YOUNESH_CLAUDE_SETTINGS%" $*"');
  assert.deepEqual(plain(shellLaunch(cmd, null, {})).args, []);
}));

test('shellLaunch : Git Bash passe par le bashrc de Younesh, sans --login, et le garde après exec', () => withInfo('win32', winClaude, () => {
  const rc = "C:/Users/Prénom D'Été/AppData/Roaming/Younesh/shell/bashrc";
  const bare = plain(shellLaunch(gitbash, null, { announce: true, integrate: true }));
  assert.deepEqual(bare.args, ['--rcfile', rc, '-i']);
  assert.equal(bare.env.YOUNESH_BASH_LOGIN, '1');
  assert.match(bare.env.PROMPT_COMMAND, /pwd -W/);
  const withCmd = plain(shellLaunch(gitbash, 'claude', { integrate: true }));
  assert.deepEqual(withCmd.args, ['--rcfile', rc, '-i', '-i', '-c', `claude; exec 'C:\\Program Files\\Git\\bin\\bash.exe' --rcfile ${quotePosix(rc)} -i`]);
  // WSL ne change pas : son claude est celui de Linux.
  assert.deepEqual(plain(shellLaunch(wsl, 'claude', { integrate: true })), { args: ['-e', 'bash', '-lic', 'claude; exec bash -li'], env: {} });
}));

test('shellLaunch : zsh garde ses arguments et repasse par le ZDOTDIR de Younesh après exec ; fish ne change pas', () => withInfo('darwin', macClaude, () => {
  assert.deepEqual(plain(shellLaunch(zsh, null, { announce: true, integrate: true })), { args: ['-l'], env: {} });
  assert.deepEqual(plain(shellLaunch(zsh, 'ls', { integrate: true })).args,
    ['-l', '-i', '-c', `ls; export ZDOTDIR=${quotePosix(macClaude.zdotdir)}; exec '/bin/zsh' -l`]);
  const b = plain(shellLaunch(bash, 'ls', { integrate: true }));
  assert.deepEqual(b.args, ['--rcfile', macClaude.bashrc, '-i', '-c', `ls; exec '/bin/bash' --rcfile ${quotePosix(macClaude.bashrc)}`]);
  assert.deepEqual(b.env, { YOUNESH_BASH_LOGIN: '1' });
  assert.deepEqual(plain(shellLaunch(fish, 'ls', { integrate: true })), { args: ['-l', '-i', '-c', "ls; exec '/opt/homebrew/bin/fish' -l"], env: {} });
}));

test('setInClaude : claudeLive suit Claude dans un terminal, retombe quand l\'invite revient ou le shell s\'arrête', () => {
  const s = { kind: 'shell' };
  const rt = {};
  setInClaude(s, rt, true);
  assert.deepEqual([rt.inClaude, s.claudeLive], [true, true]);
  // Invite revenue (OSC 9;9), shell arrêté ou relancé sans Claude : même appel.
  setInClaude(s, rt, false);
  assert.deepEqual([rt.inClaude, s.claudeLive], [false, false]);
  // Une discussion Claude ne garde rien : elle reprend toujours sa conversation.
  const c = { kind: 'claude' };
  setInClaude(c, rt, true);
  assert.deepEqual([rt.inClaude, c.claudeLive], [true, undefined]);
  setInClaude(undefined, rt, false);
  assert.equal(rt.inClaude, false);
});

test('shellLaunch : sans bashrc ni dossier zsh de Younesh, bash et zsh gardent leurs arguments', () => withInfo('darwin', { ...macClaude, bashrc: null, zdotdir: null }, () => {
  assert.deepEqual(plain(shellLaunch(bash, 'ls', { integrate: true })), { args: ['-l', '-i', '-c', "ls; exec '/bin/bash' -l"], env: {} });
  assert.deepEqual(plain(shellLaunch(zsh, 'ls', { integrate: true })).args, ['-l', '-i', '-c', "ls; exec '/bin/zsh' -l"]);
}));
