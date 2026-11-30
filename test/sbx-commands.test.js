'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { loadMain } = require('./helpers/load');

const plain = (x) => JSON.parse(JSON.stringify(x));
const lib = require(path.join(__dirname, '..', 'renderer', 'sbx-commands.js'));
const { sbxArgs, sbxSecretLine, sbxParsePolicies, sbxParsePorts, sbxCheckPort } = lib;

const args = (req) => {
  const r = sbxArgs({ projet: 'demo', ...req });
  assert.equal(r.error, undefined, r.error);
  return r.args;
};
const refused = (req) => {
  const r = sbxArgs({ projet: 'demo', ...req });
  assert.ok(r.error, `aurait dû être refusé : ${JSON.stringify(req)}`);
  assert.equal(r.args, undefined);
  return r.error;
};

test('sbxArgs : autoriser pour cette sandbox, ou pour toutes', () => {
  assert.deepEqual(args({ action: 'policy-add', decision: 'allow', resources: 'api.example.com, *.example.org' }),
    ['policy', 'allow', 'network', '--sandbox', 'demo', 'api.example.com,*.example.org']);
  assert.deepEqual(args({ action: 'policy-add', decision: 'deny', resources: '**.example.net', global: true }),
    ['policy', 'deny', 'network', '**.example.net']);
  assert.deepEqual(args({ action: 'policy-add', decision: 'allow', resources: '**' }),
    ['policy', 'allow', 'network', '--sandbox', 'demo', '**']);
});

test('sbxArgs : options méthodes, chemin et protocole, seulement si remplies', () => {
  assert.deepEqual(args({ action: 'policy-add', decision: 'allow', resources: 'api.example.com:443', methods: 'get, post', path: '/v1/**', protocols: 'tcp' }),
    ['policy', 'allow', 'network', '--sandbox', 'demo', 'api.example.com:443', '--method', 'GET,POST', '--path', '/v1/**', '--protocol', 'tcp']);
  assert.deepEqual(args({ action: 'policy-add', decision: 'allow', resources: '10.0.0.0/8', methods: '', path: '', protocols: 'tcp udp' }),
    ['policy', 'allow', 'network', '--sandbox', 'demo', '10.0.0.0/8', '--protocol', 'tcp,udp']);
});

test('sbxArgs : retirer une règle par id ou par adresse', () => {
  assert.deepEqual(args({ action: 'policy-rm', id: 'r-12ab' }), ['policy', 'rm', 'network', '--sandbox', 'demo', '--id', 'r-12ab', '-f']);
  assert.deepEqual(args({ action: 'policy-rm', resource: ' api.example.com ' }), ['policy', 'rm', 'network', '--sandbox', 'demo', '--resource', 'api.example.com', '-f']);
  assert.deepEqual(args({ action: 'policy-rm', id: 'r1', global: true }), ['policy', 'rm', 'network', '--id', 'r1', '-f']);
  // Règle ajoutée à la main : par son UUID, avec sa portée (sans --sandbox pour une règle globale).
  const uuid = '3f2a6c1e-8d4b-4c2a-9e1f-0a1b2c3d4e5f';
  assert.deepEqual(args({ action: 'policy-rm', id: uuid }), ['policy', 'rm', 'network', '--sandbox', 'demo', '--id', uuid, '-f']);
  assert.deepEqual(args({ action: 'policy-rm', id: uuid, global: true }), ['policy', 'rm', 'network', '--id', uuid, '-f']);
  // Retrait manuel par adresse : une seule à la fois (--resource avec plusieurs adresses n'est pas documenté).
  assert.deepEqual(args({ action: 'policy-rm', resource: 'ads.example.com', global: true }), ['policy', 'rm', 'network', '--resource', 'ads.example.com', '-f']);
  refused({ action: 'policy-rm', resource: '*.example.org,cdn.example.net' });
});

test('sbxArgs : liste des règles, ports, détails, arrêt', () => {
  assert.deepEqual(args({ action: 'policy-ls' }), ['policy', 'ls', 'demo', '--json']);
  assert.deepEqual(args({ action: 'policy-ls-wide' }), ['policy', 'ls', 'demo', '--wide']);
  assert.deepEqual(args({ action: 'port-ls' }), ['port', 'ls', 'demo', '--json']);
  assert.deepEqual(args({ action: 'port-ls-text' }), ['port', 'ls', 'demo']);
  assert.deepEqual(args({ action: 'port-publish', spec: '8080:3000' }), ['port', 'publish', 'demo', '8080:3000']);
  assert.deepEqual(args({ action: 'port-unpublish', spec: '127.0.0.1:8080:3000/tcp' }), ['port', 'unpublish', 'demo', '127.0.0.1:8080:3000/tcp']);
  assert.deepEqual(args({ action: 'inspect' }), ['inspect', 'demo']);
  assert.deepEqual(args({ action: 'stop' }), ['stop', 'demo']);
});

test('sbxArgs refuse les adresses invalides', () => {
  assert.match(refused({ action: 'policy-add', decision: 'allow', resources: '*' }), /\*\*/);
  refused({ action: 'policy-add', decision: 'allow', resources: '' });
  refused({ action: 'policy-add', decision: 'allow', resources: ' , ' });
  refused({ action: 'policy-add', decision: 'allow', resources: 'api example.com' });
  refused({ action: 'policy-add', decision: 'allow', resources: '"api.example.com"' });
  refused({ action: 'policy-add', decision: 'allow', resources: "api.example.com'" });
  refused({ action: 'policy-add', decision: 'allow', resources: 'api.example.com\u0007' });
  refused({ action: 'policy-add', decision: 'allow', resources: 'a.example.com\tb.example.com' });
  refused({ action: 'policy-add', decision: 'allow', resources: '--sandbox=autre' });
  refused({ action: 'policy-add', decision: 'peut-être', resources: 'a.example.com' });
  refused({ action: 'policy-rm', resource: '*' });
  refused({ action: 'policy-rm', resource: '' });
  refused({ action: 'policy-rm', id: '-f' });
  refused({ action: 'policy-rm', id: 'a b' });
});

test('sbxArgs refuse les méthodes, chemins et protocoles invalides', () => {
  const base = { action: 'policy-add', decision: 'allow', resources: 'a.example.com' };
  assert.match(refused({ ...base, methods: 'GET, FETCH' }), /FETCH/);
  assert.match(refused({ ...base, path: 'v1/**' }), /« \/ »/);
  refused({ ...base, path: '/v1 /x' });
  refused({ ...base, path: '/v1/"x"' });
  refused({ ...base, protocols: 'icmp' });
});

test('sbxArgs refuse les ports invalides', () => {
  for (const spec of ['', 'abc', '0', '70000', '8080:', ':3000', '300.0.0.1:8080:3000', '8080:3000/sctp', '8080 3000', '-1']) {
    refused({ action: 'port-publish', spec });
  }
  for (const spec of ['3000', '8080:3000', '127.0.0.1:8080:3000', '8080:3000/udp', '3000/tcp']) assert.equal(sbxCheckPort(spec), null, spec);
});

test('sbxArgs refuse un nom de sandbox qui ressemblerait à une option, et les actions inconnues', () => {
  assert.ok(sbxArgs({ action: 'stop', projet: '-f' }).error);
  assert.ok(sbxArgs({ action: 'stop', projet: 'a b' }).error);
  assert.ok(sbxArgs({ action: 'stop', projet: '' }).error);
  assert.ok(sbxArgs({ action: 'stop' }).error);
  assert.ok(sbxArgs({ action: 'rm', projet: 'demo' }).error);
  assert.ok(sbxArgs(null).error);
});

test('sbxSecretLine : services connus seulement, la valeur est demandée par sbx', () => {
  assert.deepEqual(plain(sbxSecretLine('github', 'demo')), { line: 'sbx secret set github --sandbox demo' });
  assert.ok(sbxSecretLine('github; rm -rf ~', 'demo').error);
  assert.ok(sbxSecretLine('github', '-x').error);
});

test('sbxParsePolicies lit une liste JSON', () => {
  const rules = sbxParsePolicies(JSON.stringify([
    { rule_id: 'r1', resource: 'api.example.com', decision: 'allow', scope: 'sandbox:demo' },
    { id: 'r2', resources: ['*.example.org', 'cdn.example.net'], decision: 'DENY', scope: 'global' },
  ]));
  assert.deepEqual(plain(rules).map(({ id, resource, resources, decision, global }) => ({ id, resource, resources, decision, global })), [
    { id: 'r1', resource: 'api.example.com', resources: ['api.example.com'], decision: 'allow', global: false },
    { id: 'r2', resource: '*.example.org, cdn.example.net', resources: ['*.example.org', 'cdn.example.net'], decision: 'deny', global: true },
  ]);
});

// Forme relevée avec sbx v0.54.1 (domaines remplacés par des domaines d'exemple) : { rules: [...] }, règles globales comprises.
const SBX_054 = JSON.stringify({
  rules: [
    { id: 'default-ai-services', scope: 'global', type: 'network', decision: 'allow', resources: ['api.example.com'], origin: 'local', provenance: { created_via: 'default' }, actions: ['net:connect:tcp'], source: 'sandboxes' },
    { id: 'default-deny-all', scope: 'global', type: 'network', decision: 'deny', resources: ['**'], origin: 'local', provenance: { created_via: 'default' }, source: 'sandboxes' },
    { id: 'kit:demo', scope: 'sandbox:demo', type: 'network', decision: 'allow', resources: ['kit.example.com'], origin: 'scoped', provenance: { created_via: 'provisioned' }, source: 'sandboxes' },
    { id: 'kit:demo-fs', scope: 'sandbox:demo', type: 'filesystem:read', decision: 'allow', resources: ['/workspace'], provenance: { created_via: 'provisioned' } },
    { id: '3f2a6c1e-8d4b-4c2a-9e1f-0a1b2c3d4e5f', scope: 'sandbox:demo', type: 'network', decision: 'allow', resources: ['*.example.org', 'cdn.example.net'], origin: 'scoped', provenance: { created_via: 'added' }, actions: ['net:connect:tcp'], source: 'sandboxes' },
    { id: '9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e', scope: 'global', type: 'network', decision: 'deny', resources: ['ads.example.com'], origin: 'local', provenance: { created_via: 'added' } },
  ],
});

test('sbxParsePolicies lit la réponse de sbx v0.54.1 : portée, type, règles ajoutées à la main', () => {
  const rules = plain(sbxParsePolicies(SBX_054, 'demo'));
  assert.equal(rules.length, 6);
  const network = rules.filter(lib.sbxNetworkRule);
  assert.deepEqual(network.map((r) => r.id), ['default-ai-services', 'default-deny-all', 'kit:demo', '3f2a6c1e-8d4b-4c2a-9e1f-0a1b2c3d4e5f', '9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e']);
  // Cette sandbox / toutes les sandboxes.
  assert.deepEqual(network.filter((r) => !r.global).map((r) => r.id), ['kit:demo', '3f2a6c1e-8d4b-4c2a-9e1f-0a1b2c3d4e5f']);
  // Retirer : seulement les règles ajoutées à la main, jamais default-… ni kit:….
  assert.deepEqual(network.filter((r) => r.removable).map((r) => [r.resource, r.global]), [['*.example.org, cdn.example.net', false], ['ads.example.com', true]]);
  assert.equal(network.find((r) => r.id === 'default-deny-all').decision, 'deny');
  assert.equal(network[0].detail, 'net:connect:tcp');
});

// Règles exactes relevées sur le PC (sbx v0.54.1) : le type est dans « resource_type », pas dans « type ».
test('sbxParsePolicies lit « resource_type » : les règles fichiers ne sont pas des règles réseau', () => {
  const rules = plain(sbxParsePolicies(JSON.stringify({ rules: [
    { id: 'default-fs-read-allow-all', name: 'default-fs-read-allow-all', policy_id: 'local-policy', scope: 'global', applies_to: 'all', resource_type: 'filesystem:read', decision: 'allow', resources: ['**'], origin: 'local', layer: 'local', status: 'active', editable: false, provenance: { created_via: 'default' }, actions: ['fs:mount:read'] },
    { id: 'default-fs-write-allow-all', scope: 'global', applies_to: 'all', resource_type: 'filesystem:write', decision: 'allow', resources: ['**'], provenance: { created_via: 'default' } },
    { id: '3f2a6c1e-8d4b-4c2a-9e1f-0a1b2c3d4e5f', scope: 'sandbox:demo', resource_type: 'network', decision: 'allow', resources: ['api.example.com'], provenance: { created_via: 'added' } },
  ] }), 'demo'));
  assert.deepEqual(rules.map((r) => r.type), ['filesystem:read', 'filesystem:write', 'network']);
  assert.deepEqual(rules.filter(lib.sbxNetworkRule).map((r) => r.id), ['3f2a6c1e-8d4b-4c2a-9e1f-0a1b2c3d4e5f']);
});

// Règle HTTP exacte relevée sur le PC (sbx 0.54.1), avec un id ajouté : bloquer example.org, GET, /v1/**.
test('une règle « http » (méthode, chemin) est une règle réseau, retirable, avec son chemin en détail', () => {
  const [r] = plain(sbxParsePolicies(JSON.stringify({ rules: [
    { id: '7c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f', scope: 'sandbox:demo', resource_type: 'http', decision: 'deny', resources: ['example.org'], methods: ['GET'], http_targets: [{ host: 'example.org', path: '/v1/**' }], provenance: { created_via: 'added' } },
  ] }), 'demo'));
  assert.equal(lib.sbxNetworkRule(r), true);
  assert.equal(r.removable, true);
  assert.equal(r.decision, 'deny');
  assert.equal(r.detail, 'GET · /v1/**');
});

test('une règle default-… ou kit:… ne se retire jamais, même marquée « added »', () => {
  const rules = plain(sbxParsePolicies(JSON.stringify({ rules: [
    { id: 'default-x', scope: 'global', type: 'network', decision: 'allow', resources: ['a.example.com'], provenance: { created_via: 'added' } },
    { id: 'kit:demo', scope: 'sandbox:demo', type: 'network', decision: 'allow', resources: ['b.example.com'], provenance: { created_via: 'added' } },
    { id: 'u1', scope: 'sandbox:demo', type: 'network', decision: 'allow', resources: ['c.example.com'] },
  ] }), 'demo'));
  assert.deepEqual(rules.map((r) => r.removable), [false, false, false]);
  // Ajoutée à la main mais sans id utilisable : pas de « Retirer » (le retrait se fait par id).
  const noId = plain(sbxParsePolicies(JSON.stringify({ rules: [
    { scope: 'sandbox:demo', type: 'network', decision: 'allow', resources: ['d.example.com'], provenance: { created_via: 'added' } },
    { id: '-x', scope: 'sandbox:demo', type: 'network', decision: 'allow', resources: ['e.example.com'], provenance: { created_via: 'added' } },
  ] }), 'demo'));
  assert.deepEqual(noId.map((r) => r.removable), [false, false]);
});

test('une règle d\'une autre sandbox n\'est jamais retirable ; sans portée, c\'est celle de la sandbox demandée', () => {
  const added = { type: 'network', decision: 'allow', provenance: { created_via: 'added' } };
  const rules = plain(sbxParsePolicies(JSON.stringify({ rules: [
    { ...added, id: '11111111-1111-4111-8111-111111111111', scope: 'sandbox:autre', resources: ['a.example.com'] },
    { ...added, id: '22222222-2222-4222-8222-222222222222', resources: ['b.example.com'] },
    { ...added, id: '33333333-3333-4333-8333-333333333333', scope: 'sandbox:Demo', resources: ['c.example.com'] },
    { ...added, id: '44444444-4444-4444-8444-444444444444', scope: 'global', resources: ['d.example.com'] },
  ] }), 'demo'));
  assert.deepEqual(rules.map((r) => [r.resource, r.global, r.other, r.removable]), [
    ['a.example.com', false, true, false],
    ['b.example.com', false, false, true],
    ['c.example.com', false, false, true],
    ['d.example.com', true, false, true],
  ]);
  // Sans sandbox demandée, seule une règle globale ou sans portée peut être retirée.
  const unknown = plain(sbxParsePolicies(JSON.stringify({ rules: [{ ...added, id: 'u-1', scope: 'sandbox:demo', resources: ['e.example.com'] }] })));
  assert.deepEqual(unknown.map((r) => [r.other, r.removable]), [[true, false]]);
});

test('sbxParsePolicies lit une liste emballée dans un objet', () => {
  assert.deepEqual(plain(sbxParsePolicies(JSON.stringify({ rules: [{ id: 'a', pattern: 'x.example.com', decision: 'allow' }] }))).map((r) => r.id), ['a']);
  assert.deepEqual(plain(sbxParsePolicies(JSON.stringify({ policies: { network: [{ ruleId: 'b', host: 'y.example.com' }] } }))).map((r) => r.resource), ['y.example.com']);
  assert.deepEqual(plain(sbxParsePolicies(JSON.stringify({ count: 0, items: [] }))), []);
  assert.deepEqual(plain(sbxParsePolicies(JSON.stringify(['a.example.com']))).map((r) => r.resource), ['a.example.com']);
});

test('sbxParsePolicies lit le tableau texte de --wide', () => {
  const text = [
    'POLICY      POLICY_ID   RULE        RULE_ID   DECISION   RESOURCES          STATUS',
    'default     p-1         network     r-1       allow      api.example.com    active',
    'added       p-2         network     r-2       deny       **.example.net      active',
  ].join('\n');
  const rules = plain(sbxParsePolicies(text));
  assert.deepEqual(rules.map((r) => [r.id, r.resource, r.decision]), [['r-1', 'api.example.com', 'allow'], ['r-2', '**.example.net', 'deny']]);
});

test('sbxParsePolicies rend null quand la réponse n\'est pas comprise', () => {
  assert.equal(sbxParsePolicies(''), null);
  assert.equal(sbxParsePolicies('Aucune idée de ce format'), null);
  assert.equal(sbxParsePolicies(JSON.stringify({ ok: true })), null);
  assert.equal(sbxParsePolicies(JSON.stringify([{ foo: 1 }])), null);
  assert.equal(sbxParsePolicies('null'), null);
  // Une cellule vide décale les colonnes : sortie brute plutôt qu'une règle mal lue.
  assert.equal(sbxParsePolicies('RULE_ID   DECISION   RESOURCES\nr-1       allow\n'), null);
});

test('sbxParsePorts lit le JSON et le tableau texte, null sinon', () => {
  assert.deepEqual(plain(sbxParsePorts(JSON.stringify([{ host_ip: '127.0.0.1', host_port: 8080, sandbox_port: 3000, protocol: 'tcp' }]))),
    [{ spec: '127.0.0.1:8080:3000/tcp', label: '127.0.0.1:8080 → 3000/tcp' }]);
  assert.deepEqual(plain(sbxParsePorts(JSON.stringify({ ports: [{ hostPort: '5173', sandboxPort: '5173' }] }))).map((p) => p.spec), ['5173:5173']);
  assert.deepEqual(plain(sbxParsePorts('HOST IP     HOST PORT   SANDBOX PORT   PROTOCOL\n127.0.0.1   8080        3000           tcp\n')).map((p) => p.spec), ['127.0.0.1:8080:3000/tcp']);
  assert.deepEqual(plain(sbxParsePorts('[]')), []);
  assert.deepEqual(plain(sbxParsePorts('No published ports\n')), []);
  assert.equal(sbxParsePorts('8080 -> 3000'), null);
  assert.equal(sbxParsePorts(JSON.stringify([{ name: 'x' }])), null);
});

test('sbxRun (main.js) lance sbx sans shell avec les arguments reconstruits', async () => {
  const { sbxRun, SBX_MISSING } = loadMain().pick('sbxRun', 'SBX_MISSING');
  const calls = [];
  const env = Promise.resolve({ PATH: '/bin' });
  const ok = (file, argv, opts, cb) => (calls.push({ file, argv, opts }), cb(null, 'sortie', ''));
  const res = await sbxRun({ action: 'policy-add', projet: 'demo', decision: 'allow', resources: 'a.example.com' }, ok, env);
  assert.deepEqual(plain(res), { ok: true, stdout: 'sortie', stderr: '' });
  assert.equal(calls[0].file, 'sbx');
  assert.deepEqual(plain(calls[0].argv), ['policy', 'allow', 'network', '--sandbox', 'demo', 'a.example.com']);
  assert.equal(calls[0].opts.shell, undefined);
  assert.equal(calls[0].opts.timeout, 30000);

  // Demande refusée : sbx n'est pas lancé.
  const refusedRes = await sbxRun({ action: 'policy-add', projet: 'demo', decision: 'allow', resources: '*' }, ok, env);
  assert.equal(refusedRes.ok, false);
  assert.equal(calls.length, 1);

  const missing = await sbxRun({ action: 'stop', projet: 'demo' }, (_f, _a, _o, cb) => cb(Object.assign(new Error('spawn sbx ENOENT'), { code: 'ENOENT' }), '', ''), env);
  assert.equal(missing.error, SBX_MISSING);
  const failed = await sbxRun({ action: 'stop', projet: 'demo' }, (_f, _a, _o, cb) => cb(Object.assign(new Error('exit 1'), { code: 1 }), '', 'sandbox "demo" not found\n'), env);
  assert.deepEqual(plain(failed), { ok: false, stdout: '', stderr: 'sandbox "demo" not found\n', error: 'sandbox "demo" not found' });
  const slow = await sbxRun({ action: 'inspect', projet: 'demo' }, (_f, _a, _o, cb) => cb(Object.assign(new Error('killed'), { killed: true }), '', ''), env);
  assert.match(slow.error, /30 s/);
});

// Les demandes arrivent par IPC : un champ qui n'est pas du texte doit donner { error }, jamais une exception.
const NOT_TEXT = [['un tableau', ['a.example.com']], ['un objet', { a: 1 }], ['un nombre', 443], ['un booléen', true]];

const refusedSafely = (req) => {
  let r;
  assert.doesNotThrow(() => (r = sbxArgs(req)), JSON.stringify(req));
  assert.ok(r.error, `aurait dû être refusé : ${JSON.stringify(req)}`);
  assert.equal(typeof r.error, 'string');
  assert.equal(r.args, undefined);
};

test('sbxArgs : chemin qui n\'est pas du texte → erreur, pas d\'exception', () => {
  assert.equal(lib.sbxCheckPath(['/v1']), 'Chemin invalide.');
  for (const [, v] of NOT_TEXT) refusedSafely({ projet: 'demo', action: 'policy-add', decision: 'allow', resources: 'a.example.com', path: v });
  // Vide : aucune option, comme avant.
  assert.deepEqual(args({ action: 'policy-add', decision: 'allow', resources: 'a.example.com', path: null }), ['policy', 'allow', 'network', '--sandbox', 'demo', 'a.example.com']);
});

test('sbxArgs : adresses qui ne sont pas du texte → erreur, pas d\'exception', () => {
  for (const [, v] of NOT_TEXT) {
    refusedSafely({ projet: 'demo', action: 'policy-add', decision: 'allow', resources: v });
    refusedSafely({ projet: 'demo', action: 'policy-rm', resource: v });
  }
  refusedSafely({ projet: 'demo', action: 'policy-add', decision: 'allow' });
});

test('sbxArgs : port qui n\'est pas du texte → erreur, pas d\'exception', () => {
  for (const [, v] of [...NOT_TEXT, ['rien', undefined]]) {
    refusedSafely({ projet: 'demo', action: 'port-publish', spec: v });
    refusedSafely({ projet: 'demo', action: 'port-unpublish', spec: v });
  }
});

test('sbxArgs : méthodes qui ne sont pas du texte → erreur, pas d\'exception', () => {
  for (const [, v] of NOT_TEXT) refusedSafely({ projet: 'demo', action: 'policy-add', decision: 'allow', resources: 'a.example.com', methods: v });
});

test('sbxArgs : protocole qui n\'est pas du texte → erreur, pas d\'exception', () => {
  for (const [, v] of NOT_TEXT) refusedSafely({ projet: 'demo', action: 'policy-add', decision: 'allow', resources: 'a.example.com', protocols: v });
});

test('sbxArgs : id de règle qui n\'est pas du texte → erreur, pas d\'exception', () => {
  for (const [, v] of NOT_TEXT) refusedSafely({ projet: 'demo', action: 'policy-rm', id: v });
});

test('sbxArgs : nom de sandbox, décision, action ou service qui ne sont pas du texte → erreur, pas d\'exception', () => {
  for (const [, v] of NOT_TEXT) {
    refusedSafely({ projet: v, action: 'stop' });
    refusedSafely({ projet: 'demo', action: 'policy-add', decision: v, resources: 'a.example.com' });
    refusedSafely({ projet: 'demo', action: v });
    assert.ok(sbxSecretLine(v, 'demo').error);
    assert.ok(sbxSecretLine('github', v).error);
  }
  assert.ok(sbxSecretLine(Object.create(null), 'demo').error);
  refusedSafely([]);
  refusedSafely('stop');
});

test('sbxRun (main.js) rend { error } pour une demande mal formée, sans lancer sbx', async () => {
  const { sbxRun } = loadMain().pick('sbxRun');
  let launched = false;
  const exec = (_f, _a, _o, cb) => ((launched = true), cb(null, '', ''));
  const res = await sbxRun({ action: 'policy-add', projet: 'demo', decision: 'allow', resources: 'a.example.com', path: ['/v1'] }, exec, Promise.resolve({}));
  assert.deepEqual(plain(res), { ok: false, error: 'Chemin invalide.' });
  assert.equal(launched, false);
});
