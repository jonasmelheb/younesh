'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('./helpers/load');

// Les objets créés dans le contexte vm ont d'autres prototypes : on les compare après passage en JSON.
const plain = (x) => JSON.parse(JSON.stringify(x));

const r = loadRenderer();
const {
  splitArgs, sshTarget, sshLabel, sshArgs, sshCommandLine, readSsh, sshProblem, parseSshConfig,
  tunnelSpec, tunnelArgs, tunnelText, tunnelName, tunnelProblem, tunnelError, plainText,
} = r.pick('splitArgs', 'sshTarget', 'sshLabel', 'sshArgs', 'sshCommandLine', 'readSsh', 'sshProblem', 'parseSshConfig',
  'tunnelSpec', 'tunnelArgs', 'tunnelText', 'tunnelName', 'tunnelProblem', 'tunnelError', 'plainText');

const conn = (c) => ({ host: '', user: '', port: '', identity: '', jump: '', options: '', ...c });

test('splitArgs découpe comme un shell simple', () => {
  assert.deepEqual(plain(splitArgs('-A -o "ProxyCommand=ssh -W %h:%p bastion" \'a b\'  -v')), ['-A', '-o', 'ProxyCommand=ssh -W %h:%p bastion', 'a b', '-v']);
  assert.deepEqual(plain(splitArgs('')), []);
  assert.deepEqual(plain(splitArgs(undefined)), []);
  assert.deepEqual(plain(splitArgs('-o ""')), ['-o', '']);
});

test('sshTarget et sshLabel', () => {
  assert.equal(sshTarget(conn({ host: 'srv' })), 'srv');
  assert.equal(sshTarget(conn({ host: 'srv', user: 'moi' })), 'moi@srv');
  assert.equal(sshLabel(conn({ host: 'srv', user: 'moi', port: '2222' })), 'moi@srv:2222');
  assert.equal(sshLabel(conn({ host: 'srv' })), 'srv');
});

test('sshArgs place les options avant « -- » et le serveur', () => {
  assert.deepEqual(plain(sshArgs(conn({ host: 'srv' }))), ['--', 'srv']);
  assert.deepEqual(plain(sshArgs(conn({ host: 'srv', user: 'moi', port: '2222', identity: 'C:\\clés\\id', jump: 'admin@bastion', options: '-A -o "A=b c"' }), ['-N'])),
    ['-p', '2222', '-i', 'C:\\clés\\id', '-J', 'admin@bastion', '-A', '-o', 'A=b c', '-N', '--', 'moi@srv']);
});

test('sshCommandLine donne une commande à copier, sans « -- »', () => {
  assert.equal(sshCommandLine(conn({ host: 'srv', user: 'moi', port: 22 })), 'ssh -p 22 moi@srv');
  assert.equal(sshCommandLine(conn({ host: 'srv', identity: 'C:\\mes clés\\id', options: '-o "A=b c"' })), 'ssh -i "C:\\mes clés\\id" -o "A=b c" srv');
});

test('sshCommandLine met entre apostrophes un argument qui contient des guillemets', () => {
  assert.equal(sshCommandLine(conn({ host: 'h', options: `-o 'RemoteCommand=echo "hi"'` })), `ssh -o 'RemoteCommand=echo "hi"' h`);
  assert.equal(sshCommandLine(conn({ host: 'h', options: `-o X=l'a"b` })), `ssh -o 'X=l'\\''a"b' h`);
});

test('readSsh range « moi@serveur:port » dans les bons champs', () => {
  const read = (d) => plain(readSsh({ user: '', host: '', port: '', identity: '', jump: '', options: '', ...d }));
  assert.deepEqual(read({ host: '  moi@srv:2222 ' }), { host: 'srv', user: 'moi', port: '2222', identity: '', jump: '', options: '' });
  assert.deepEqual(read({ host: 'srv', user: ' moi ', port: ' 22 ', identity: ' k ', jump: ' j ', options: ' -A ' }), { host: 'srv', user: 'moi', port: '22', identity: 'k', jump: 'j', options: '-A' });
  // Champs déjà remplis : rien n'est déplacé.
  assert.deepEqual(read({ host: 'a@srv:22', user: 'autre', port: '2200' }), { host: 'a@srv:22', user: 'autre', port: '2200', identity: '', jump: '', options: '' });
  // « @ » en première position : ce n'est pas un utilisateur.
  assert.equal(read({ host: '@srv' }).user, '');
});

test('sshProblem vérifie le serveur, l\'utilisateur et le port', () => {
  assert.equal(sshProblem(conn({ host: 'srv', user: 'moi', port: '22' })), null);
  assert.equal(sshProblem(conn({ host: 'srv' })), null);
  assert.match(sshProblem(conn({})), /adresse du serveur/);
  assert.match(sshProblem(conn({ host: '-oProxyCommand=x' })), /tiret/);
  assert.match(sshProblem(conn({ host: 'a b' })), /espace/);
  assert.match(sshProblem(conn({ host: 'srv', user: '-x' })), /tiret/);
  assert.match(sshProblem(conn({ host: 'srv', user: 'a@b' })), /utilisateur/);
  for (const port of ['0', '65536', 'abc', '22a', '-1']) assert.match(sshProblem(conn({ host: 'srv', port })), /port/, port);
  assert.equal(sshProblem(conn({ host: 'srv', port: '65535' })), null);
});

test('parseSshConfig lit les serveurs de ~/.ssh/config', () => {
  const text = [
    '# commentaire',
    'Host *',
    '  User partout',
    '',
    'Host web web-alias',
    '  HostName web.exemple.fr',
    '  User deploy',
    '  Port 2222',
    '  port 9999',
    '  IdentityFile "C:\\Users\\moi\\.ssh\\id web"',
    'Host db?',
    '  HostName ignore',
    'Host base',
    '  HostName=10.0.0.5',
    '  # User commenté',
    'Match host x',
    '  User apres-match',
  ].join('\r\n');
  const hosts = plain(parseSshConfig(text));
  assert.deepEqual(hosts.map((h) => h.alias), ['web', 'web-alias', 'base']);
  assert.deepEqual(hosts[0].props, { hostname: 'web.exemple.fr', user: 'deploy', port: '2222', identityfile: 'C:\\Users\\moi\\.ssh\\id web' });
  assert.deepEqual(hosts[1].props, hosts[0].props);
  assert.deepEqual(hosts[2].props, { hostname: '10.0.0.5' });
});

test('parseSshConfig : alias partagés et fichier vide', () => {
  const hosts = parseSshConfig('Host a b\n  User u');
  assert.equal(hosts[0].props, hosts[1].props);
  assert.deepEqual(plain(parseSshConfig('')), []);
});

test('tunnelSpec construit -L, -R et -D', () => {
  assert.deepEqual(plain(tunnelSpec({ type: 'L', port: '5432', host: 'db', hostPort: '5433' })), ['-L', '5432:db:5433']);
  assert.deepEqual(plain(tunnelSpec({ type: 'L', port: 8080, host: '', hostPort: 80 })), ['-L', '8080:localhost:80']);
  assert.deepEqual(plain(tunnelSpec({ type: 'R', port: '9000', host: 'localhost', hostPort: '3000' })), ['-R', '9000:localhost:3000']);
  assert.deepEqual(plain(tunnelSpec({ type: 'D', port: 1080 })), ['-D', '1080']);
});

test('tunnelArgs : pas de shell, arrêt si le port ne s\'ouvre pas, serveur en dernier', () => {
  const args = plain(tunnelArgs({ type: 'L', port: '5432', host: 'db', hostPort: '5432' }, conn({ host: 'srv', user: 'moi', port: '2222' })));
  assert.deepEqual(args, ['-p', '2222', '-N', '-T', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'LogLevel=VERBOSE', '-L', '5432:db:5432', '--', 'moi@srv']);
});

test('tunnelName et tunnelText décrivent le tunnel', () => {
  r.run("state.sessions = [{ id: 's1', name: 'Prod' }]", 'sessions');
  assert.equal(tunnelName({ name: 'Ma base', type: 'L' }), 'Ma base');
  assert.equal(tunnelName({ type: 'D', port: '1080' }), 'SOCKS 1080');
  assert.equal(tunnelName({ type: 'L', port: '5432', host: '', hostPort: '5432' }), 'Local 5432 → localhost:5432');
  assert.equal(tunnelName({ type: 'R', port: '9000', host: 'web', hostPort: '80' }), 'Distant 9000 → web:80');
  assert.equal(tunnelText({ sessionId: 's1', type: 'L', port: '5432', host: 'db', hostPort: '5432' }), 'localhost:5432 sur ce PC → db:5432 vu depuis Prod');
  assert.equal(tunnelText({ sessionId: 's1', type: 'R', port: '9000', host: '', hostPort: '3000' }), 'Port 9000 de Prod → localhost:3000 vu depuis ce PC');
  assert.equal(tunnelText({ sessionId: 'absent', type: 'D', port: '1080' }), 'Proxy SOCKS sur ce PC (localhost:1080), via serveur supprimé');
});

test('tunnelProblem vérifie les ports et la destination', () => {
  assert.equal(tunnelProblem({ type: 'L', port: '5432', host: 'db', hostPort: '5432' }), null);
  assert.equal(tunnelProblem({ type: 'D', port: '1080', host: '', hostPort: '' }), null);
  assert.match(tunnelProblem({ type: 'D', port: '0' }), /port/);
  assert.match(tunnelProblem({ type: 'L', port: '80', host: 'db', hostPort: '' }), /port de destination/);
  assert.match(tunnelProblem({ type: 'R', port: '80', host: 'db', hostPort: '70000' }), /port de destination/);
  assert.match(tunnelProblem({ type: 'L', port: '80', host: 'a b', hostPort: '80' }), /destination/);
  assert.match(tunnelProblem({ type: 'L', port: '80', host: '::1', hostPort: '80' }), /destination/);
});

test('tunnelError reconnaît les erreurs de ssh', () => {
  const t = { port: '5432' };
  const err = (tail, code = 255) => plain(tunnelError(tail, t, code));
  assert.equal(err('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@').final, true);
  assert.deepEqual(err('Host key verification failed.'), { final: true, message: 'Serveur non confirmé : connexion annulée.' });
  assert.match(err('bind [127.0.0.1]:5432: Address already in use').message, /5432 est déjà pris/);
  assert.equal(err('channel_setup_fwd_listener_tcpip: cannot listen to port: 5432').final, true);
  assert.match(err('Error: remote port forwarding failed for listen port 5432').message, /refuse d'ouvrir son port 5432/);
  assert.equal(err('moi@srv: Permission denied (publickey).').final, true);
  assert.deepEqual(err('ssh: Could not resolve hostname srv: Name or service not known'), { final: false, message: 'Adresse du serveur inconnue (ou pas de réseau).' });
  assert.deepEqual(err('ssh: connect to host srv port 22: Connection timed out'), { final: false, message: 'Serveur injoignable ou connexion perdue.' });
  assert.equal(err('Connection to srv closed by remote host.').final, false);
});

test('tunnelError reprend la dernière ligne utile, sinon le code de sortie', () => {
  const t = { port: '1' };
  assert.deepEqual(plain(tunnelError('Authenticated to srv\nquelque chose d\'inattendu\n  \nTransferred: sent 1\n', t, 1)), { final: false, message: 'quelque chose d\'inattendu' });
  assert.deepEqual(plain(tunnelError('', t, 255)), { final: false, message: 'ssh s\'est arrêté (code 255).' });
  assert.equal(tunnelError('x'.repeat(500), t, 1).message.length, 200);
});

test('plainText enlève les séquences ANSI et remet les retours à la ligne de ConPTY', () => {
  assert.equal(plainText('\x1b[32mvert\x1b[0m'), 'vert');
  assert.equal(plainText('a\x1b[5;1Hb'), 'a\nb');
  assert.equal(plainText('mot\x1b[3Cde passe'), 'mot de passe');
  assert.equal(plainText('\x1b]0;titre\x07Password:'), 'Password:');
  assert.equal(plainText('\x1b[?25l\x1b(Bok\x1b='), 'ok');
});
