'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('./helpers/load');

// Les objets créés dans le contexte vm ont d'autres prototypes : on les compare après passage en JSON.
const plain = (x) => JSON.parse(JSON.stringify(x));

function setup(sbx) {
  const r = loadRenderer();
  if (sbx) r.run(`state.settings.sbx = ${JSON.stringify(sbx)}`, 'settings');
  return { r, ...r.pick('SBX_DEFAULT', 'SBX_INSTALL_DONE', 'sbxConfig', 'sbxImageOf', 'sbxCreateTemplate', 'sbxSlug', 'sbxFill', 'base64', 'sbxInnerScript', 'sbxInstallCommand', 'sbxStartup', 'validateSbx', 'askSecrets') };
}

const decode = (b64) => Buffer.from(b64, 'base64').toString('utf8');

test('sbxFill remplace les variables connues et laisse les autres', () => {
  const { sbxFill } = setup();
  assert.equal(sbxFill('sbx run --name={projet} {dossier}', { projet: 'demo', dossier: '"C:\\code"' }), 'sbx run --name=demo "C:\\code"');
  assert.equal(sbxFill('{projet} {inconnu}', { projet: 'demo' }), 'demo {inconnu}');
  assert.equal(sbxFill('{projet}-{projet}', { projet: 'a' }), 'a-a');
});

test('sbxFill ne touche pas à {secret:NOM}, demandé plus tard', () => {
  const { sbxFill } = setup();
  assert.equal(sbxFill('login {secret:TOKEN} {projet}', { projet: 'p', secret: 'x' }), 'login {secret:TOKEN} p');
});

test('askSecrets ne demande rien sans {secret:…}', async () => {
  const { askSecrets } = setup();
  assert.deepEqual(plain(await askSecrets('sbx login')), {});
});

test('sbxSecretCommand : la commande tapée nomme la variable, jamais la valeur, puis l\'efface', () => {
  const { r } = setup();
  const { sbxSecretCommand } = r.pick('sbxSecretCommand');
  const cmd = 'sbx secret set-custom --host git.example.com --env GITLAB_TOKEN --value {secret:GITLAB_TOKEN}';
  assert.equal(sbxSecretCommand(cmd, { family: 'powershell' }),
    'try { sbx secret set-custom --host git.example.com --env GITLAB_TOKEN --value $env:GITLAB_TOKEN } finally { Remove-Item Env:GITLAB_TOKEN -ErrorAction SilentlyContinue }');
  assert.equal(sbxSecretCommand(cmd, { family: 'cmd' }),
    'sbx secret set-custom --host git.example.com --env GITLAB_TOKEN --value "%GITLAB_TOKEN%" & set "GITLAB_TOKEN="');
  assert.equal(sbxSecretCommand(cmd, { family: 'posix' }),
    'sbx secret set-custom --host git.example.com --env GITLAB_TOKEN --value "$GITLAB_TOKEN"; unset GITLAB_TOKEN');
});

test('sbxSecretCommand : guillemets autour du secret retirés, plusieurs secrets, commande sans secret intacte', () => {
  const { r } = setup();
  const { sbxSecretCommand } = r.pick('sbxSecretCommand');
  assert.equal(sbxSecretCommand('login \'{secret:A}\' "{secret:B}" {secret:A}', { family: 'powershell' }),
    'try { login $env:A $env:B $env:A } finally { Remove-Item Env:A, Env:B -ErrorAction SilentlyContinue }');
  assert.equal(sbxSecretCommand('login \'{secret:A}\' "{secret:B}"', { family: 'cmd' }), 'login "%A%" "%B%" & set "A=" & set "B="');
  assert.equal(sbxSecretCommand('login --user={secret:U}', { family: 'posix' }), 'login --user="$U"; unset U');
  assert.equal(sbxSecretCommand('sbx login', { family: 'powershell' }), 'sbx login');
});

test('sbxSlug donne un nom de sandbox sans accents ni caractères spéciaux', () => {
  const { sbxSlug } = setup();
  assert.equal(sbxSlug('Mon Projet Été'), 'mon-projet-ete');
  assert.equal(sbxSlug('--a__b..c--'), 'a-b-c');
  assert.equal(sbxSlug('déjà-vu_2'), 'deja-vu-2');
  assert.equal(sbxSlug(''), 'projet');
  assert.equal(sbxSlug(undefined), 'projet');
  assert.equal(sbxSlug('!!!'), 'projet');
});

test('sbxImageOf lit --template dans la commande de création', () => {
  const { sbxImageOf } = setup();
  assert.equal(sbxImageOf('sbx run --template=docker/img:1 --name={projet} claude .'), 'docker/img:1');
  assert.equal(sbxImageOf('sbx run --name={projet} claude .'), '');
});

test('sbxCreateTemplate pose, remplace ou retire --template après « sbx run »', () => {
  const { sbxCreateTemplate } = setup();
  const create = 'sbx run --name={projet} --clone claude .';
  assert.equal(sbxCreateTemplate(create, 'img:2'), 'sbx run --template=img:2 --name={projet} --clone claude .');
  assert.equal(sbxCreateTemplate('sbx run --template=old --name={projet} claude .', 'new'), 'sbx run --template=new --name={projet} claude .');
  assert.equal(sbxCreateTemplate('sbx run --template=old --name={projet} claude .', ''), 'sbx run --name={projet} claude .');
});

test('sbxConfig rend la configuration par défaut, sans la partager', () => {
  const { r, sbxConfig, SBX_DEFAULT } = setup();
  const cfg = sbxConfig();
  assert.deepEqual(plain(cfg), plain(SBX_DEFAULT));
  cfg.cli.open = 'autre';
  assert.equal(r.run('SBX_DEFAULT.cli.open'), 'sbx run --name={projet}');
});

test('sbxConfig passe l\'ancienne commande « sbx run {projet} » à --name', () => {
  const { sbxConfig } = setup({ cli: { create: 'c', open: '  sbx run {projet} ', exec: '{script}', remove: 'r' }, setup: [], installs: [] });
  assert.equal(sbxConfig().cli.open, 'sbx run --name={projet}');
});

test('sbxConfig garde une commande d\'ouverture personnalisée', () => {
  const { sbxConfig } = setup({ cli: { create: 'c', open: 'sbx run --name={projet} --x', exec: '{script}', remove: 'r' }, setup: [], installs: [] });
  assert.equal(sbxConfig().cli.open, 'sbx run --name={projet} --x');
});

test('base64 encode en UTF-8', () => {
  const { base64 } = setup();
  assert.equal(decode(base64('Été « ok » ✓')), 'Été « ok » ✓');
  assert.equal(base64(''), '');
});

test('sbxInnerScript garde l\'intérieur d\'une commande « sbx exec … bash -lc »', () => {
  const { sbxInnerScript } = setup();
  assert.equal(sbxInnerScript('sbx exec -it demo bash -lc \'claude plugin install x\''), 'claude plugin install x');
  assert.equal(sbxInnerScript('sbx exec -it demo sh -c "apt-get update"'), 'apt-get update');
  assert.equal(sbxInnerScript('sbx exec -it demo npm i -g pnpm'), 'npm i -g pnpm');
  assert.equal(sbxInnerScript('claude update\n  sbx exec demo ls'), 'claude update\nls');
});

test('sbxInstallCommand envoie les étapes en base64 dans cli.exec', () => {
  const { sbxInstallCommand, SBX_INSTALL_DONE } = setup();
  const cmd = sbxInstallCommand('demo', [
    { label: 'Mettre à jour "Claude"', script: 'claude update' },
    { label: 'Plugin', script: 'sbx exec -it demo bash -lc \'claude plugin install x\'' },
  ]);
  const m = /^sbx exec -it demo bash -lc "echo (\S+) \| base64 -d > \/tmp\/younesh-install\.sh && bash \/tmp\/younesh-install\.sh"$/.exec(cmd);
  assert.ok(m, cmd);
  const lines = decode(m[1]).split('\n');
  assert.deepEqual(lines.slice(0, 5), ['set -e', 'echo; echo "==> Mettre à jour Claude"', 'claude update', 'echo; echo "==> Plugin"', 'claude plugin install x']);
  assert.ok(lines[5].includes(SBX_INSTALL_DONE));
  assert.equal(lines.length, 6);
});

test('sbxStartup crée la sandbox à la première ouverture', () => {
  const { sbxStartup } = setup();
  const s = { cwd: 'C:\\code\\demo', sbx: { projet: 'demo', created: false } };
  assert.equal(sbxStartup(s, { family: 'powershell' }, true), 'sbx run --name=demo --clone claude .');
  assert.equal(sbxStartup(s, { family: 'powershell' }, undefined), 'sbx run --name=demo --clone claude .');
});

test('sbxStartup enlève --clone sans dépôt git', () => {
  const { sbxStartup } = setup();
  const s = { cwd: 'C:\\code\\demo', sbx: { projet: 'demo', created: false } };
  assert.equal(sbxStartup(s, { family: 'powershell' }, false), 'sbx run --name=demo claude .');
});

test('sbxStartup applique l\'image choisie à la création', () => {
  const { sbxStartup } = setup();
  const s = (image) => ({ cwd: '/w', sbx: { projet: 'demo', created: false, image } });
  assert.equal(sbxStartup(s('img:1'), { family: 'posix' }, true), 'sbx run --template=img:1 --name=demo --clone claude .');
  assert.equal(sbxStartup(s(''), { family: 'posix' }, true), 'sbx run --name=demo --clone claude .');
});

test('sbxStartup remplace {dossier} par le dossier entre guillemets', () => {
  const { sbxStartup } = setup({ cli: { create: 'sbx create {projet} {dossier}', open: 'sbx open {projet}', exec: '{script}', remove: 'r' }, setup: [], installs: [] });
  assert.equal(sbxStartup({ cwd: 'C:\\mon code', sbx: { projet: 'p', created: false } }, { family: 'cmd' }, true), 'sbx create p "C:\\mon code"');
});

test('sbxStartup reprend la conversation d\'une sandbox existante', () => {
  const { sbxStartup } = setup();
  const s = { cwd: '/w', sbx: { projet: 'demo', created: true } };
  assert.equal(sbxStartup(s, { family: 'powershell' }), 'sbx run --name=demo -- --continue; if (-not $?) { sbx run --name=demo }');
  assert.equal(sbxStartup(s, { family: 'posix' }), 'sbx run --name=demo -- --continue || sbx run --name=demo');
});

test('sbxStartup ouvre sans --continue quand aucun message n\'a été envoyé', () => {
  const { sbxStartup } = setup();
  assert.equal(sbxStartup({ cwd: '/w', sbx: { projet: 'demo', created: true, talked: false } }, { family: 'posix' }), 'sbx run --name=demo');
});

test('sbxStartup ouvre sans --continue si la commande a déjà « -- » ou ne lance pas Claude', () => {
  const s = { cwd: '/w', sbx: { projet: 'demo', created: true } };
  const withArgs = setup({ cli: { create: 'sbx run --name={projet} claude .', open: 'sbx run --name={projet} -- --x', exec: '{script}', remove: 'r' }, setup: [], installs: [] });
  assert.equal(withArgs.sbxStartup(s, { family: 'posix' }), 'sbx run --name=demo -- --x');
  const noClaude = setup({ cli: { create: 'sbx run --name={projet} codex .', open: 'sbx run --name={projet}', exec: '{script}', remove: 'r' }, setup: [], installs: [] });
  assert.equal(noClaude.sbxStartup(s, { family: 'posix' }), 'sbx run --name=demo');
});

test('validateSbx accepte la configuration par défaut', () => {
  const { validateSbx, SBX_DEFAULT } = setup();
  assert.equal(validateSbx(structuredClone(SBX_DEFAULT)), null);
  assert.equal(validateSbx({ cli: { create: '', open: '', exec: '{script}', remove: '' }, setup: [], installs: [] }), null);
});

test('validateSbx explique ce qui ne va pas', () => {
  const { validateSbx } = setup();
  const ok = () => ({ cli: { create: 'c', open: 'o', exec: 'x {script}', remove: 'r' }, setup: [], installs: [] });
  assert.equal(validateSbx(null), 'Le fichier doit contenir un objet JSON.');
  assert.equal(validateSbx('texte'), 'Le fichier doit contenir un objet JSON.');
  assert.equal(validateSbx({}), 'Il manque la commande cli.create.');
  assert.equal(validateSbx({ ...ok(), cli: { ...ok().cli, remove: 3 } }), 'Il manque la commande cli.remove.');
  assert.equal(validateSbx({ ...ok(), cli: { ...ok().cli, exec: 'sbx exec' } }), 'cli.exec doit contenir {script}.');
  assert.equal(validateSbx({ ...ok(), setup: {} }), '« setup » doit être une liste.');
  assert.equal(validateSbx({ ...ok(), installs: undefined }), '« installs » doit être une liste.');
  assert.equal(validateSbx({ ...ok(), setup: [{ id: 'a', label: 'A' }] }), 'Chaque élément de « setup » doit avoir id, label et cmd.');
  assert.equal(validateSbx({ ...ok(), installs: [{ id: 'a', script: 's' }] }), 'Chaque élément de « installs » doit avoir id, label et script.');
  assert.equal(validateSbx({ ...ok(), setup: [null] }), 'Chaque élément de « setup » doit avoir id, label et cmd.');
  assert.equal(validateSbx({ ...ok(), installs: ['texte'] }), 'Chaque élément de « installs » doit avoir id, label et script.');
});

test('validateSbx valide un JSON importé', () => {
  const { validateSbx } = setup();
  const text = '{"cli":{"create":"c","open":"o","exec":"e {script}","remove":"r"},"setup":[{"id":"v","label":"V","cmd":"sbx version"}],"installs":[{"id":"i","label":"I","script":"ls"}]}';
  assert.equal(validateSbx(JSON.parse(text)), null);
});

test('sbxHelper avec un secret : relance le shell avec la variable, ne tape que son nom', () => {
  const { r } = setup();
  const calls = [];
  r.run(`shells = [{ id: 'powershell', family: 'powershell' }];
    state.sessions = [{ id: 'h1', kind: 'shell', helper: 'Préparation du poste (sbx)', shell: 'powershell' }];
    runtime.set('h1', { running: true });`, 'etat');
  r.set('activate', (id) => calls.push(`activate ${id}`));
  r.set('startSession', (s) => calls.push(`start ${s.id}`));
  r.set('save', () => {});
  const { sbxHelper, secretEnvs } = r.pick('sbxHelper', 'secretEnvs');
  const h = sbxHelper('Préparation du poste (sbx)', 'C:\\Users\\moi', null, 'sbx login --token {secret:TOKEN}', true, { TOKEN: 'jeton-en-clair' });
  assert.equal(h.prefill.text, 'try { sbx login --token $env:TOKEN } finally { Remove-Item Env:TOKEN -ErrorAction SilentlyContinue }');
  assert.equal(h.prefill.secret, true);
  assert.doesNotMatch(JSON.stringify(r.run('state', 'lire')), /jeton-en-clair/);
  assert.deepEqual(plain(secretEnvs.get('h1')), { TOKEN: 'jeton-en-clair' });
  assert.deepEqual(calls, ['activate h1', 'start h1']);
});

test('sbxHelper avec fresh : relance le shell pour relire le Path, sans secret à poser', () => {
  const { r } = setup();
  const calls = [];
  r.run(`shells = [{ id: 'wsl', family: 'posix' }];
    state.sessions = [{ id: 'h1', kind: 'shell', helper: 'Préparation du poste (sbx)', shell: 'wsl' }];
    runtime.set('h1', { running: true });`, 'etat');
  r.set('activate', (id) => calls.push(`activate ${id}`));
  r.set('startSession', (s) => calls.push(`start ${s.id}`));
  r.set('save', () => {});
  const { sbxHelper, secretEnvs } = r.pick('sbxHelper', 'secretEnvs');
  const h = sbxHelper('Préparation du poste (sbx)', '/home/moi', null, 'sbx version', true, {}, true);
  assert.equal(h.prefill.text, 'sbx version');
  assert.equal(secretEnvs.has('h1'), false);
  assert.deepEqual(calls, ['activate h1', 'start h1']);
});

test('sbxSecretCommand : un secret au milieu d\'un texte entre guillemets reste dans ces guillemets', () => {
  const { r } = setup();
  const { sbxSecretCommand } = r.pick('sbxSecretCommand');
  const cmd = 'curl --header "Authorization: Bearer {secret:T}" https://x';
  assert.equal(sbxSecretCommand(cmd, { family: 'powershell' }),
    'try { curl --header "Authorization: Bearer $env:T" https://x } finally { Remove-Item Env:T -ErrorAction SilentlyContinue }');
  assert.equal(sbxSecretCommand(cmd, { family: 'cmd' }), 'curl --header "Authorization: Bearer %T%" https://x & set "T="');
  assert.equal(sbxSecretCommand(cmd, { family: 'posix' }), 'curl --header "Authorization: Bearer ${T}" https://x; unset T');
});

test('sbxSecretCommand : un caractère collé derrière le secret ne prolonge pas le nom de la variable', () => {
  const { r } = setup();
  const { sbxSecretCommand } = r.pick('sbxSecretCommand');
  assert.equal(sbxSecretCommand('login --pass={secret:P}abc', { family: 'powershell' }),
    'try { login --pass=${env:P}abc } finally { Remove-Item Env:P -ErrorAction SilentlyContinue }');
  assert.equal(sbxSecretCommand('login "{secret:P}:x"', { family: 'powershell' }),
    'try { login "${env:P}:x" } finally { Remove-Item Env:P -ErrorAction SilentlyContinue }');
  assert.equal(sbxSecretCommand('login "{secret:P}abc"', { family: 'posix' }), 'login "${P}abc"; unset P');
  assert.equal(sbxSecretCommand('login {secret:P}abc', { family: 'posix' }), 'login "$P"abc; unset P');
});

test('sbxSecretCommand : guillemets échappés dans un texte entre guillemets', () => {
  const { r } = setup();
  const { sbxSecretCommand } = r.pick('sbxSecretCommand');
  assert.equal(sbxSecretCommand('echo "a \\" b {secret:T}"', { family: 'posix' }), 'echo "a \\" b ${T}"; unset T');
  assert.equal(sbxSecretCommand('echo "a `" b {secret:T}"', { family: 'powershell' }),
    'try { echo "a `" b $env:T" } finally { Remove-Item Env:T -ErrorAction SilentlyContinue }');
});

test('sbxSecretCommand : \\ (bash) et ` (PowerShell) échappent aussi hors guillemets, jamais entre apostrophes', () => {
  const { r } = setup();
  const { sbxSecretCommand, sbxSecretProblem } = r.pick('sbxSecretCommand', 'sbxSecretProblem');
  // bash : 'it'\''s …' reste un seul texte entre apostrophes, le secret n'y serait pas remplacé.
  const bash = "echo 'it'\\''s {secret:T}'";
  assert.match(sbxSecretProblem(bash, '\\'), /entre apostrophes/);
  assert.match(sbxSecretProblem(bash), /entre apostrophes/);
  assert.throws(() => sbxSecretCommand(bash, { family: 'posix' }), /entre apostrophes/);
  // PowerShell : `' est une apostrophe écrite, '{secret:T}' est le secret seul entre apostrophes, retirées.
  const pwsh = "echo `' '{secret:T}'";
  assert.equal(sbxSecretProblem(pwsh), null);
  assert.equal(sbxSecretCommand(pwsh, { family: 'powershell' }), "try { echo `' $env:T } finally { Remove-Item Env:T -ErrorAction SilentlyContinue }");
  // Hors guillemets, \" et `" ne commencent pas un texte entre guillemets.
  assert.equal(sbxSecretCommand('echo \\" {secret:T}', { family: 'posix' }), 'echo \\" "$T"; unset T');
  assert.equal(sbxSecretCommand('echo `" {secret:T}', { family: 'powershell' }), 'try { echo `" $env:T } finally { Remove-Item Env:T -ErrorAction SilentlyContinue }');
  // Entre apostrophes, \ n'échappe rien en bash : 'a\' ferme bien le texte, le secret qui suit est seul.
  assert.equal(sbxSecretCommand("echo 'a\\' {secret:T}", { family: 'posix' }), "echo 'a\\' \"$T\"; unset T");
});

test('sbxSecretProblem sans shell connu refuse dès qu\'une lecture des échappements voit des apostrophes', () => {
  const { r } = setup();
  const { sbxSecretProblem, validateSbx } = r.pick('sbxSecretProblem', 'validateSbx');
  const bash = "echo 'it'\\''s {secret:T}'";
  // Lu sans échappement (cmd), le secret paraît seul : c'est la lecture bash qui le refuse.
  assert.equal(sbxSecretProblem(bash, null), null);
  assert.match(sbxSecretProblem(bash), /entre apostrophes/);
  const cfg = { cli: { create: 'c', open: 'o', exec: 'x {script}', remove: 'r' }, setup: [{ id: 's', label: 'S', cmd: bash }], installs: [] };
  assert.match(validateSbx(cfg), /^Étape « S » : \{secret:T\} est entre apostrophes/);
});

test('sbxSecretCommand refuse un secret au milieu d\'un texte entre apostrophes, au lieu d\'envoyer « $env:T »', () => {
  const { r } = setup();
  const { sbxSecretCommand, sbxSecretProblem } = r.pick('sbxSecretCommand', 'sbxSecretProblem');
  const cmd = "curl --header 'Authorization: Bearer {secret:T}' https://x";
  const problem = sbxSecretProblem(cmd);
  assert.match(problem, /\{secret:T\} est entre apostrophes/);
  assert.match(problem, /guillemets/);
  for (const family of ['powershell', 'cmd', 'posix']) assert.throws(() => sbxSecretCommand(cmd, { family }), /entre apostrophes/);
  assert.equal(sbxSecretProblem("login '{secret:T}'"), null);
  assert.equal(sbxSecretProblem('login "Bearer {secret:T}" \'autre\''), null);
  assert.equal(sbxSecretProblem("echo 'a' {secret:T} 'b'"), null);
  assert.equal(sbxSecretProblem('sbx login'), null);
});

test('validateSbx refuse une étape avec un secret entre apostrophes', () => {
  const { validateSbx } = setup();
  const cfg = (cmd) => ({ cli: { create: 'c', open: 'o', exec: 'x {script}', remove: 'r' }, setup: [{ id: 'gl', label: 'Jeton GitLab', cmd }], installs: [] });
  assert.match(validateSbx(cfg("sbx secret set-custom --value 'Bearer {secret:T}'")), /^Étape « Jeton GitLab » : \{secret:T\} est entre apostrophes/);
  assert.equal(validateSbx(cfg('sbx secret set-custom --value "Bearer {secret:T}"')), null);
  assert.equal(validateSbx(cfg("sbx secret set-custom --value '{secret:T}'")), null);
});

test('sbxHelper relance à neuf un shell qui a reçu des secrets, même sans nouveau secret', () => {
  const { r } = setup();
  const calls = [];
  r.run(`shells = [{ id: 'powershell', family: 'powershell' }];
    state.sessions = [{ id: 'h1', kind: 'shell', helper: 'Préparation du poste (sbx)', shell: 'powershell' }];
    runtime.set('h1', { running: true, withSecrets: true });`, 'etat');
  r.set('activate', (id) => calls.push(`activate ${id}`));
  r.set('startSession', (s) => calls.push(`start ${s.id}`));
  r.set('save', () => {});
  const { sbxHelper, secretEnvs } = r.pick('sbxHelper', 'secretEnvs');
  const h = sbxHelper('Préparation du poste (sbx)', 'C:\\Users\\moi', null, 'sbx version', true, {});
  assert.deepEqual(plain(h.prefill), { text: 'sbx version', enter: true });
  assert.equal(secretEnvs.has('h1'), false);
  assert.deepEqual(calls, ['activate h1', 'start h1']);
});

test('sbxHelper réutilise un shell propre sans le relancer', () => {
  const { r } = setup();
  const calls = [];
  r.run(`shells = [{ id: 'powershell', family: 'powershell' }];
    state.sessions = [{ id: 'h1', kind: 'shell', helper: 'Préparation du poste (sbx)', shell: 'powershell' }];
    runtime.set('h1', { running: true, withSecrets: false });`, 'etat');
  r.set('activate', (id) => calls.push(`activate ${id}`));
  r.set('startSession', (s) => calls.push(`start ${s.id}`));
  r.set('save', () => {});
  const { sbxHelper } = r.pick('sbxHelper');
  // Tapée tout de suite dans le shell qui tourne (api.write), sans relance ni commande en attente.
  const h = sbxHelper('Préparation du poste (sbx)', 'C:\\Users\\moi', null, 'sbx version', true, {});
  assert.equal(h.prefill, undefined);
  assert.deepEqual(calls, ['activate h1']);
});

// runSetupStep avec des faux : ce qui est demandé, tapé, coché et affiché.
function setupStep(helper) {
  const { r } = setup();
  const seen = { asked: 0, done: [], toasts: [] };
  r.set('askSecrets', async () => (seen.asked++, { T: 'jeton' }));
  r.set('sbxHelper', helper);
  r.set('toast', (m) => seen.toasts.push(m));
  const { runSetupStep } = r.pick('runSetupStep');
  return { seen, run: (step) => runSetupStep(step, (id) => seen.done.push(id)) };
}

test('runSetupStep refuse avant de demander le secret, sans cocher l\'étape', async () => {
  const { seen, run } = setupStep(() => assert.fail('sbxHelper ne doit pas être appelé'));
  assert.equal(await run({ id: 'gl', label: 'Jeton', cmd: "echo 'it'\\''s {secret:T}'" }), false);
  assert.equal(seen.asked, 0);
  assert.deepEqual(seen.done, []);
  assert.match(seen.toasts[0], /^Étape « Jeton » : \{secret:T\} est entre apostrophes/);
});

test('runSetupStep : si sbxHelper échoue, un toast le dit et l\'étape n\'est pas cochée', async () => {
  const { seen, run } = setupStep(() => { throw new Error('{secret:T} est entre apostrophes'); });
  assert.equal(await run({ id: 'gl', label: 'Jeton', cmd: 'sbx login --token {secret:T}' }), false);
  assert.equal(seen.asked, 1);
  assert.deepEqual(seen.done, []);
  assert.deepEqual(seen.toasts, ['Étape « Jeton » : {secret:T} est entre apostrophes']);
});

test('runSetupStep coche l\'étape une fois lancée', async () => {
  const calls = [];
  const { seen, run } = setupStep((...args) => calls.push(args));
  assert.equal(await run({ id: 'gl', label: 'Jeton', cmd: 'sbx login --token {secret:T}' }), true);
  assert.deepEqual(seen.done, ['gl']);
  assert.deepEqual(seen.toasts, []);
  assert.equal(calls[0][3], 'sbx login --token {secret:T}');
  assert.deepEqual(plain(calls[0][5]), { T: 'jeton' });
});

test('sbxReady : la fenêtre des commandes sbx seulement pour une sandbox créée et pas supprimée', () => {
  const { r } = setup();
  const { sbxReady } = r.pick('sbxReady');
  assert.equal(sbxReady({ kind: 'sandbox', sbx: { projet: 'demo', created: true } }), true);
  assert.equal(sbxReady({ kind: 'sandbox', sbx: { projet: 'demo', created: false } }), false);
  assert.equal(sbxReady({ kind: 'sandbox', sbx: { projet: 'demo', created: true, removed: true } }), false);
  assert.equal(sbxReady({ kind: 'sandbox', cwd: '/w' }), false);
  assert.equal(sbxReady({ kind: 'shell' }), false);
  assert.equal(sbxReady(undefined), false);
});
