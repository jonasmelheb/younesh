'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadMain } = require('./helpers/load');

// Les objets créés dans le contexte vm ont d'autres prototypes : on les compare après passage en JSON.
const plain = (x) => JSON.parse(JSON.stringify(x));

const { newer, cleanEnv, gitBranch, parseGitScan } = loadMain().pick('newer', 'cleanEnv', 'gitBranch', 'parseGitScan');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'younesh-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test('newer compare les versions numériquement', () => {
  assert.equal(newer('1.7.8', '1.7.7'), true);
  assert.equal(newer('1.10.0', '1.9.9'), true);
  assert.equal(newer('2.0.0', '1.99.99'), true);
  assert.equal(newer('1.7.7', '1.7.7'), false);
  assert.equal(newer('1.7.6', '1.7.7'), false);
  assert.equal(newer('1.8', '1.7.9'), true);
  assert.equal(newer('1.7', '1.7.0'), false);
});

test('cleanEnv retire les variables posées par une session Claude Code', () => {
  const parent = { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\git', NO_COLOR: '1', FORCE_COLOR: '0' };
  assert.deepEqual(plain(cleanEnv(parent)), { PATH: '/bin', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\git' });
  assert.equal(parent.CLAUDECODE, '1');
});

test('cleanEnv garde NO_COLOR hors de Claude Code', () => {
  assert.deepEqual(plain(cleanEnv({ PATH: '/bin', NO_COLOR: '1', CLAUDE_PID: '3' })), { PATH: '/bin', NO_COLOR: '1' });
});

test('gitBranch lit la branche dans .git/HEAD, aussi depuis un sous-dossier', (t) => {
  const repo = tempDir(t);
  write(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/feature/tests\n');
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  assert.equal(gitBranch(repo), 'feature/tests');
  assert.equal(gitBranch(path.join(repo, 'src', 'deep')), 'feature/tests');
});

test('gitBranch rend le début du commit quand HEAD est détachée', (t) => {
  const repo = tempDir(t);
  write(path.join(repo, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
  assert.equal(gitBranch(repo), '0123456');
});

test('gitBranch suit le fichier .git d\'un worktree', (t) => {
  const dir = tempDir(t);
  write(path.join(dir, 'main', '.git', 'worktrees', 'wt', 'HEAD'), 'ref: refs/heads/wt-branch\n');
  write(path.join(dir, 'wt', '.git'), 'gitdir: ../main/.git/worktrees/wt\n');
  assert.equal(gitBranch(path.join(dir, 'wt')), 'wt-branch');
});

test('gitBranch rend null pour un fichier .git illisible', (t) => {
  const dir = tempDir(t);
  write(path.join(dir, '.git'), 'pas un lien\n');
  assert.equal(gitBranch(dir), null);
  assert.equal(gitBranch(''), null);
});

test('parseGitScan garde les processus valides', () => {
  const out = JSON.stringify({ killed: { pid: 4, created: 10 }, alive: [{ pid: 5, created: 20 }, { pid: '6', created: 1 }, { pid: 7 }, null] });
  assert.deepEqual(plain(parseGitScan(out)), { killed: [{ pid: 4, created: 10 }], alive: [{ pid: 5, created: 20 }] });
  assert.deepEqual(plain(parseGitScan('{"killed":null,"alive":[]}')), { killed: [], alive: [] });
});

test('parseGitScan : réponse illisible, aucun git connu', () => {
  assert.deepEqual(plain(parseGitScan('')), { killed: [], alive: null });
  assert.deepEqual(plain(parseGitScan(undefined)), { killed: [], alive: null });
});

test('releaseLock ne retire le verrou que pour un git arrêté au même moment', (t) => {
  const dir = tempDir(t);
  const lock = path.join(dir, 'config.lock');
  const fresh = (kills) => {
    write(lock, '');
    const main = loadMain();
    const locked = fs.statSync(lock).mtimeMs;
    main.set('__kills', kills(locked));
    main.run('recentKills.push(...__kills)', 'kills');
    return { releaseLock: main.pick('releaseLock').releaseLock, locked };
  };

  let m = fresh(() => []);
  assert.equal(m.releaseLock(lock, []), false, 'aucun git arrêté');
  assert.equal(m.releaseLock(lock, null), false, 'git vivants inconnus');
  assert.ok(fs.existsSync(lock));

  m = fresh((locked) => [{ pid: 1, created: locked - 60000, at: Date.now() }]);
  assert.equal(m.releaseLock(lock, []), false, 'git arrêté trop tôt');

  m = fresh((locked) => [{ pid: 1, created: locked - 1000, at: Date.now() }]);
  assert.equal(m.releaseLock(lock, [{ pid: 2, created: m.locked + 1000 }]), false, 'un autre git du même moment vit encore');
  assert.ok(fs.existsSync(lock));
  assert.equal(m.releaseLock(lock, [{ pid: 2, created: m.locked + 60000 }]), true);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(m.releaseLock(lock, []), false, 'verrou déjà parti');
});

test('which cherche le programme dans le Path sous Windows seulement', (t) => {
  const dir = tempDir(t);
  write(path.join(dir, 'ssh.exe'), '');
  const win = loadMain('win32').pick('which').which;
  assert.equal(win({ Path: `C:\\absent; "${dir}" ` }, 'ssh'), path.join(dir, 'ssh.exe'));
  assert.equal(win({ PATH: dir }, 'ssh'), path.join(dir, 'ssh.exe'));
  assert.equal(win({ Path: '' }, 'ssh'), 'ssh');
  assert.equal(win({}, 'git'), 'git');
  const linux = loadMain('linux').pick('which').which;
  assert.equal(linux({ PATH: dir }, 'ssh'), 'ssh');
});

test('adminArgs ouvre un PowerShell administrateur avec la commande encodée, intacte', () => {
  const { adminArgs } = loadMain('win32').pick('adminArgs');
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const cmd = "Install-Module -Name Microsoft.WinGet.Client -Force; Write-Output \"fini $env:USERNAME\"";
  const args = adminArgs(ps, cmd);
  assert.deepEqual(plain(args.slice(0, 3)), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.match(args[3], /^Start-Process -FilePath 'C:\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe' -Verb RunAs -ArgumentList '-NoExit','-NoProfile','-EncodedCommand','[A-Za-z0-9+/=]+'$/);
  const encoded = /'-EncodedCommand','([^']+)'/.exec(args[3])[1];
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), cmd);
});

test('SBX_PREREQS : hyperviseur, winget puis sbx, dans cet ordre', () => {
  const { SBX_PREREQS } = loadMain('win32').pick('SBX_PREREQS');
  assert.deepEqual(plain(SBX_PREREQS).map((s) => s.id), ['windows-hyperv', 'windows-winget', 'windows-sbx']);
  assert.match(SBX_PREREQS[0].cmd, /Enable-WindowsOptionalFeature -Online -FeatureName HypervisorPlatform -All/);
  assert.equal(SBX_PREREQS[2].cmd, 'winget install -h Docker.sbx');
});
