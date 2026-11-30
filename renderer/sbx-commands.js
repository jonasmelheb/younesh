'use strict';

// Commandes sbx d'une sandbox déjà créée : réseau (policy), ports, secret, détails, arrêt.
// Ce fichier est le seul endroit où elles sont écrites. Il sert aux deux côtés :
//  - la fenêtre « Sandbox <projet> » (renderer) vérifie les champs avant l'envoi et lit les réponses de sbx ;
//  - main.js reconstruit les arguments à partir de la même demande, les revérifie, et lance sbx sans shell.
// Elles ne passent pas par la couche « cli » de la configuration : celle-ci contient des lignes de shell avec
// des variables, alors qu'ici chaque commande est un tableau d'arguments, avec des options qui n'existent que
// si le champ est rempli. Si une version de sbx change ces commandes, c'est ce fichier qu'il faut modifier.
// Référence : docs.docker.com/reference/cli/sbx (policy, port, secret, inspect, stop).

const SBX_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'ANY'];
const SBX_PROTOCOLS = ['tcp', 'udp'];
const SBX_SECRET_SERVICES = ['anthropic', 'github', 'openai', 'google', 'mistral', 'groq', 'openrouter', 'xai', 'nebius', 'copilot', 'cursor', 'devin', 'droid'];

// Un mot qui commence par « - » serait lu par sbx comme une option : refusé partout.
const SBX_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SBX_RULE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SBX_BAD_CHARS = /[\s"'`\\\u0000-\u001f\u007f]/;
// Les demandes arrivent aussi de la fenêtre par IPC : un champ qui n'est pas du texte (tableau, objet, nombre…)
// rend une erreur, jamais une exception. optional : vide (undefined, null) accepté.
const sbxIsText = (v, optional) => typeof v === 'string' || (optional && v == null);
const SBX_NOT_TEXT = (what) => `${what} : texte attendu.`;

function sbxCheckName(projet) {
  return typeof projet === 'string' && SBX_NAME.test(projet) ? null : 'Nom de sandbox invalide.';
}

// Une adresse : hôte, domaine (*.exemple.com, **.exemple.com), IP ou CIDR, avec un port facultatif. « ** » = tout.
function sbxCheckResource(r) {
  if (!sbxIsText(r)) return SBX_NOT_TEXT('Adresse');
  if (!r) return 'Adresse vide.';
  if (r === '*') return '« * » seul est refusé par sbx : mets « ** » pour tout autoriser, ou un domaine comme *.exemple.com.';
  if (SBX_BAD_CHARS.test(r)) return `« ${r} » : pas d'espace, de guillemet ni de caractère spécial dans une adresse.`;
  if (r.startsWith('-')) return `« ${r} » ne peut pas commencer par un tiret.`;
  if (r.includes(',')) return `« ${r} » : une adresse à la fois.`;
  return null;
}

// « api.example.com, *.example.org » → ['api.example.com', '*.example.org'].
function sbxCheckResources(text) {
  if (!sbxIsText(text)) return { error: SBX_NOT_TEXT('Adresses') };
  const list = text.split(',').map((x) => x.trim()).filter(Boolean);
  if (!list.length) return { error: 'Indique au moins une adresse, par exemple api.example.com.' };
  for (const r of list) {
    const problem = sbxCheckResource(r);
    if (problem) return { error: problem };
  }
  return { list: [...new Set(list)] };
}

// Méthodes HTTP, séparées par des virgules ou des espaces. Vide : aucune option.
function sbxCheckMethods(text) {
  if (!sbxIsText(text, true)) return { error: SBX_NOT_TEXT('Méthodes') };
  const list = (text || '').split(/[\s,]+/).filter(Boolean).map((m) => m.toUpperCase());
  const bad = list.find((m) => !SBX_METHODS.includes(m));
  if (bad) return { error: `Méthode « ${bad} » inconnue : ${SBX_METHODS.join(', ')}.` };
  return { list: [...new Set(list)] };
}

function sbxCheckProtocols(text) {
  if (!sbxIsText(text, true)) return { error: SBX_NOT_TEXT('Protocole') };
  const list = (text || '').split(/[\s,]+/).filter(Boolean).map((p) => p.toLowerCase());
  const bad = list.find((p) => !SBX_PROTOCOLS.includes(p));
  if (bad) return { error: `Protocole « ${bad} » inconnu : tcp ou udp.` };
  return { list: [...new Set(list)] };
}

// Chemin d'URL pour une règle HTTP : « /v1/** ». Vide : aucune option.
function sbxCheckPath(p) {
  if (!sbxIsText(p, true)) return 'Chemin invalide.';
  if (!p) return null;
  if (!p.startsWith('/')) return 'Le chemin doit commencer par « / », par exemple /v1/**.';
  if (SBX_BAD_CHARS.test(p)) return 'Pas d\'espace, de guillemet ni de caractère spécial dans le chemin.';
  return null;
}

// [[HOST_IP:]HOST_PORT:]SANDBOX_PORT[/PROTOCOL], par exemple 3000, 8080:3000, 127.0.0.1:8080:3000/tcp.
const SBX_PORT_SPEC = /^(?:(?:(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9A-Fa-f:.]+\]):)?(\d{1,5}):)?(\d{1,5})(?:\/(tcp|udp))?$/;

function sbxCheckPort(spec) {
  const help = 'Port attendu : 3000, 8080:3000 ou 127.0.0.1:8080:3000/tcp (port de ta machine, puis celui de la sandbox).';
  if (!sbxIsText(spec)) return help;
  const m = SBX_PORT_SPEC.exec(spec.trim());
  if (!m) return help;
  if (m[1] && !m[1].startsWith('[') && m[1].split('.').some((n) => Number(n) > 255)) return `Adresse IP « ${m[1]} » invalide.`;
  for (const port of [m[2], m[3]]) if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return `Port « ${port} » invalide : entre 1 et 65535.`;
  return null;
}

// Demande → arguments de sbx, ou { error } en français. Rien ne vient d'ailleurs que de la demande vérifiée.
// req.action : policy-ls, policy-ls-wide, policy-add, policy-rm, port-ls, port-ls-text, port-publish,
// port-unpublish, inspect, stop. req.projet : le nom de la sandbox (s.sbx.projet).
function sbxArgs(req) {
  if (!req || typeof req !== 'object') return { error: 'Demande invalide.' };
  const { action, projet } = req;
  const nameProblem = sbxCheckName(projet);
  if (nameProblem) return { error: nameProblem };
  const scope = (global) => (global ? [] : ['--sandbox', projet]);
  switch (action) {
    case 'policy-ls':
      return { args: ['policy', 'ls', projet, '--json'] };
    case 'policy-ls-wide':
      return { args: ['policy', 'ls', projet, '--wide'] };
    case 'policy-add': {
      if (req.decision !== 'allow' && req.decision !== 'deny') return { error: 'Choisis Autoriser ou Bloquer.' };
      const res = sbxCheckResources(req.resources);
      if (res.error) return res;
      const methods = sbxCheckMethods(req.methods);
      if (methods.error) return methods;
      const pathProblem = sbxCheckPath(req.path);
      if (pathProblem) return { error: pathProblem };
      const protocols = sbxCheckProtocols(req.protocols);
      if (protocols.error) return protocols;
      return {
        args: [
          'policy', req.decision, 'network', ...scope(!!req.global), res.list.join(','),
          ...(methods.list.length ? ['--method', methods.list.join(',')] : []),
          ...(req.path ? ['--path', req.path] : []),
          ...(protocols.list.length ? ['--protocol', protocols.list.join(',')] : []),
        ],
      };
    }
    case 'policy-rm': {
      // Une règle de la liste se retire par son id (celui de « policy ls --json », un UUID pour une règle ajoutée
      // à la main) : par adresse, avec -f, sbx pourrait emporter une autre règle sur la même adresse.
      // --resource ne sert qu'au retrait manuel, quand la liste de sbx n'a pas pu être lue.
      // Portée : --sandbox <projet>, ou rien pour une règle globale.
      if (req.id) {
        if (typeof req.id !== 'string' || !SBX_RULE_ID.test(req.id)) return { error: 'Identifiant de règle invalide.' };
        return { args: ['policy', 'rm', 'network', ...scope(!!req.global), '--id', req.id, '-f'] };
      }
      // Une seule adresse : --resource avec plusieurs adresses n'est pas documenté.
      const problem = sbxCheckResource(sbxIsText(req.resource) ? req.resource.trim() : req.resource);
      if (problem) return { error: problem };
      return { args: ['policy', 'rm', 'network', ...scope(!!req.global), '--resource', req.resource.trim(), '-f'] };
    }
    case 'port-ls':
      return { args: ['port', 'ls', projet, '--json'] };
    case 'port-ls-text':
      return { args: ['port', 'ls', projet] };
    case 'port-publish':
    case 'port-unpublish': {
      const problem = sbxCheckPort(req.spec);
      if (problem) return { error: problem };
      return { args: ['port', action === 'port-publish' ? 'publish' : 'unpublish', projet, req.spec.trim()] };
    }
    case 'inspect':
      return { args: ['inspect', projet] };
    case 'stop':
      return { args: ['stop', projet] };
    default:
      return { error: 'Commande sbx inconnue.' };
  }
}

// Le secret se tape dans sbx lui-même : cette ligne est tapée dans un terminal de Younesh, qui ne voit jamais la valeur.
// Les deux mots variables sont vérifiés (liste connue, nom de sandbox) : aucun guillemet n'est nécessaire, quel que soit le shell.
function sbxSecretLine(service, projet) {
  if (!SBX_SECRET_SERVICES.includes(service)) return { error: typeof service === 'string' ? `Service « ${service} » inconnu.` : 'Service inconnu.' };
  const problem = sbxCheckName(projet);
  if (problem) return { error: problem };
  return { line: `sbx secret set ${service} --sandbox ${projet}` };
}

// ---------- Lecture des réponses de sbx ----------
// Le format exact de « sbx policy ls --json » et de « sbx port ls --json » n'est pas documenté : on lit défensivement.
// Une réponse incomprise rend null, et la fenêtre affiche la sortie texte telle quelle.

const sbxText = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : Array.isArray(v) ? v.map(sbxText).filter(Boolean).join(', ') : '');
const sbxPick = (o, keys) => {
  for (const k of keys) {
    const v = sbxText(o[k]);
    if (v) return v;
  }
  return '';
};

// La liste dans la réponse : la réponse elle-même, ou la première liste d'un objet qui l'emballe ({ rules: […] }…),
// en descendant d'un niveau au plus ({ network: { rules: […] } }).
function sbxList(data, keys) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return null;
  for (const k of keys) if (Array.isArray(data[k])) return data[k];
  for (const v of Object.values(data)) if (Array.isArray(v)) return v;
  for (const v of Object.values(data)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const inner = sbxList(v, keys);
      if (inner) return inner;
    }
  }
  return null;
}

// Ce que rend sbx v0.54.1 (relevé sur un PC Windows) : { "rules": [ … ] }, et pour « policy ls <sandbox> » aussi les
// règles globales. Chaque règle : un id (UUID pour une règle ajoutée à la main, sinon « default-… » ou « kit:<sandbox> »),
// une portée (« global » ou « sandbox:<nom> »), un type (network, filesystem:read…), une décision, des ressources,
// provenance.created_via (« added » à la main, « provisioned » pour un kit), actions, origin, source.
// Les noms exacts de certaines clés ne sont pas confirmés : plusieurs noms possibles sont lus.
const SBX_GLOBAL_SCOPE = /^(global|all|\*)$/i;
const sbxWords = (v) => (Array.isArray(v) ? v.map(sbxText).filter(Boolean) : sbxText(v).split(/\s*,\s*/).filter(Boolean));

// projet : la sandbox dont on a demandé les règles. Une règle d'une autre sandbox (portée sandbox:<autre>) n'est
// jamais retirable d'ici : elle partirait avec --sandbox <projet>, la mauvaise portée.
function sbxRule(x, projet) {
  if (typeof x === 'string') return x.trim() ? sbxRule({ resources: [x.trim()] }, projet) : null;
  if (!x || typeof x !== 'object') return null;
  const key = ['resources', 'resource', 'patterns', 'pattern', 'hosts', 'host', 'domains', 'domain', 'targets', 'target', 'match'].find((k) => sbxText(x[k]));
  const resources = key ? sbxWords(x[key]) : [];
  const id = sbxPick(x, ['id', 'ID', 'rule_id', 'ruleId', 'RULE_ID', 'name']);
  if (!resources.length && !id) return null;
  const decision = sbxPick(x, ['decision', 'effect', 'verdict', 'action', 'access']).toLowerCase();
  const scope = sbxPick(x, ['scope', 'sandbox', 'level']);
  // sbx 0.54 écrit « resource_type » (network, filesystem:read, filesystem:write).
  const type = sbxPick(x, ['resource_type', 'resourceType', 'type', 'kind', 'rule_type', 'ruleType']).toLowerCase();
  const provenance = x.provenance && typeof x.provenance === 'object' ? x.provenance : {};
  const createdVia = (sbxPick(provenance, ['created_via', 'createdVia']) || sbxPick(x, ['created_via', 'createdVia'])).toLowerCase();
  // Règle HTTP de sbx 0.54 : le chemin est dans http_targets [{ host, path }].
  const httpPaths = Array.isArray(x.http_targets) ? x.http_targets.map((t) => (t && typeof t === 'object' ? sbxText(t.path) : '')).filter(Boolean).join(', ') : '';
  const detail = [sbxPick(x, ['actions', 'methods', 'method']), sbxPick(x, ['path', 'paths']) || httpPaths, sbxPick(x, ['protocol', 'protocols'])].filter(Boolean).join(' · ');
  const global = SBX_GLOBAL_SCOPE.test(scope);
  // Sans portée, sbx ne l'a pas dit : c'est la sandbox demandée.
  const name = typeof projet === 'string' ? projet.toLowerCase() : null;
  const mine = !scope || (!!name && [`sandbox:${name}`, name].includes(scope.toLowerCase()));
  return {
    id,
    resource: resources.join(', '),
    resources,
    decision,
    scope,
    type,
    createdVia,
    detail,
    global,
    // Portée d'une autre sandbox : affichée sous l'adresse.
    other: !global && !mine,
    // Seules les règles ajoutées à la main se retirent, par leur id et dans une portée connue (globale ou cette
    // sandbox) : jamais celles de sbx (default-…) ni d'un kit (kit:…, provisioned), ni une règle sans id utilisable,
    // ni celle d'une autre sandbox.
    removable: createdVia === 'added' && SBX_RULE_ID.test(id) && !/^(default-|kit:)/i.test(id) && (global || mine),
  };
}

// Règles réseau seulement (pas filesystem:…). Une règle sans type est gardée. sbx 0.54 donne le type « http » à une
// règle réseau qui a une méthode ou un chemin (--method, --path).
const sbxNetworkRule = (r) => !r.type || r.type.startsWith('network') || r.type === 'http';

// Tableau texte (« --wide ») : une ligne d'en-tête en majuscules, des colonnes séparées par deux espaces ou plus.
// key : un mot que l'en-tête doit contenir.
function sbxTable(text, key) {
  const lines = String(text ?? '').split(/\r?\n/).filter((l) => l.trim());
  const head = lines.findIndex((l) => /^[A-Z_ ]+$/.test(l.trim()) && key.test(l));
  if (head < 0) return null;
  const cols = lines[head].trim().split(/\s{2,}/).map((c) => c.toLowerCase());
  const rows = lines.slice(head + 1).map((l) => l.trim().split(/\s{2,}/));
  // Une cellule vide décale les colonnes : mieux vaut la sortie brute qu'une règle mal lue ou oubliée.
  if (rows.some((cells) => cells.length !== cols.length)) return null;
  return rows.map((cells) => Object.fromEntries(cols.map((c, i) => [c, cells[i] === '-' ? '' : cells[i]])));
}

// Règles réseau de la sandbox projet (« policy ls <projet> »), ou null si la réponse n'est pas comprise.
function sbxParsePolicies(stdout, projet) {
  let list;
  try {
    list = sbxList(JSON.parse(stdout), ['rules', 'policies', 'network', 'items', 'data']);
  } catch {
    list = sbxTable(stdout, /\b(RULE_ID|ID|RESOURCES?|RULE)\b/);
  }
  if (!list) return null;
  const rules = list.map((x) => sbxRule(x, projet));
  return rules.some((r) => !r) ? null : rules;
}

function sbxPort(x) {
  if (typeof x === 'string') return SBX_PORT_SPEC.test(x.trim()) ? { spec: x.trim(), label: x.trim() } : null;
  if (!x || typeof x !== 'object') return null;
  const spec = sbxPick(x, ['spec', 'SPEC']);
  if (spec && SBX_PORT_SPEC.test(spec)) return { spec, label: spec };
  const hostIp = sbxPick(x, ['host_ip', 'hostIp', 'hostIP', 'HostIP', 'host ip', 'ip']);
  const hostPort = sbxPick(x, ['host_port', 'hostPort', 'HostPort', 'host port', 'published', 'public_port', 'publicPort']);
  const sandboxPort = sbxPick(x, ['sandbox_port', 'sandboxPort', 'SandboxPort', 'sandbox port', 'container_port', 'containerPort', 'target', 'private_port', 'privatePort', 'port']);
  const protocol = sbxPick(x, ['protocol', 'proto', 'Protocol']).toLowerCase();
  if (!sandboxPort) return null;
  const built = [hostIp && hostPort && hostIp, hostPort, sandboxPort].filter(Boolean).join(':') + (SBX_PROTOCOLS.includes(protocol) ? '/' + protocol : '');
  if (!SBX_PORT_SPEC.test(built)) return null;
  return { spec: built, label: `${hostIp ? hostIp + ':' : ''}${hostPort || '?'} → ${sandboxPort}${protocol ? '/' + protocol : ''}` };
}

// Ports publiés d'une sandbox, ou null si la réponse n'est pas comprise.
function sbxParsePorts(stdout) {
  let list;
  try {
    list = sbxList(JSON.parse(stdout), ['ports', 'published', 'items', 'data']);
  } catch {
    list = sbxTable(stdout, /\bPORT\b/);
  }
  if (!list && /^\s*no published ports\.?\s*$/i.test(stdout)) return [];
  if (!list) return null;
  const ports = list.map(sbxPort);
  return ports.some((p) => !p) ? null : ports;
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    SBX_METHODS, SBX_PROTOCOLS, SBX_SECRET_SERVICES, sbxArgs, sbxSecretLine, sbxCheckResources, sbxCheckPort,
    sbxCheckMethods, sbxCheckPath, sbxCheckProtocols, sbxParsePolicies, sbxParsePorts, sbxNetworkRule,
  };
}
