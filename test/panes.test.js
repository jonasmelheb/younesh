'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('./helpers/load');

// Les objets créés dans le contexte vm ont d'autres prototypes : on les compare après passage en JSON.
const plain = (x) => JSON.parse(JSON.stringify(x));

const r = loadRenderer();
const { paneAdd, paneReplace, paneRemove, paneRestore, paneBoxes, paneClamp, storedState } = r.pick('paneAdd', 'paneReplace', 'paneRemove', 'paneRestore', 'paneBoxes', 'paneClamp', 'storedState');

test('paneAdd : la discussion active et la nouvelle, puis une de plus jusqu\'à 4', () => {
  let p = paneAdd([], 'a', 'b');
  assert.deepEqual(plain(p), ['a', 'b']);
  p = paneAdd(p, 'b', 'c');
  assert.deepEqual(plain(p), ['a', 'b', 'c']);
  p = paneAdd(p, 'c', 'd');
  assert.deepEqual(plain(p), ['a', 'b', 'c', 'd']);
});

test('paneAdd : à 4, la nouvelle discussion remplace le panneau actif', () => {
  assert.deepEqual(plain(paneAdd(['a', 'b', 'c', 'd'], 'c', 'e')), ['a', 'b', 'e', 'd']);
  // Panneau actif inconnu : le premier.
  assert.deepEqual(plain(paneAdd(['a', 'b', 'c', 'd'], 'z', 'e')), ['e', 'b', 'c', 'd']);
});

test('paneAdd : jamais deux fois la même discussion', () => {
  assert.deepEqual(plain(paneAdd(['a', 'b', 'c'], 'a', 'b')), ['a', 'b', 'c']);
  assert.deepEqual(plain(paneAdd([], 'a', 'a')), []);
  assert.deepEqual(plain(paneAdd([], null, 'a')), []);
});

test('paneReplace : le clic dans la barre de gauche prend la place du panneau actif', () => {
  assert.deepEqual(plain(paneReplace(['a', 'b', 'c'], 'b', 'x')), ['a', 'x', 'c']);
  // Déjà dans un panneau : rien ne bouge (pas de doublon).
  assert.deepEqual(plain(paneReplace(['a', 'b', 'c'], 'b', 'c')), ['a', 'b', 'c']);
  // Une seule discussion visible : pas de panneau.
  assert.deepEqual(plain(paneReplace([], 'a', 'x')), []);
});

test('paneRemove : 4 → 3 → 2 → 1', () => {
  let p = ['a', 'b', 'c', 'd'];
  p = paneRemove(p, 'b');
  assert.deepEqual(plain(p), ['a', 'c', 'd']);
  p = paneRemove(p, 'a');
  assert.deepEqual(plain(p), ['c', 'd']);
  p = paneRemove(p, 'd');
  assert.deepEqual(plain(p), []);
  assert.deepEqual(plain(paneRemove(['a', 'b'], 'z')), ['a', 'b']);
});

test('paneRestore : les discussions qui existent encore, sans doublon, 4 au plus', () => {
  const exists = (id) => id !== 'perdue';
  assert.deepEqual(plain(paneRestore(['a', 'perdue', 'b', 'c'], exists)), ['a', 'b', 'c']);
  assert.deepEqual(plain(paneRestore(['a', 'a', 'b'], exists)), ['a', 'b']);
  assert.deepEqual(plain(paneRestore(['a', 'b', 'c', 'd', 'e'], exists)), ['a', 'b', 'c', 'd']);
  // Une seule qui reste : une seule discussion, comme avant.
  assert.deepEqual(plain(paneRestore(['a', 'perdue'], exists)), []);
  assert.deepEqual(plain(paneRestore(undefined, exists)), []);
  assert.deepEqual(plain(paneRestore('a,b', exists)), []);
  assert.deepEqual(plain(paneRestore([1, null, 'a', 'b'], exists)), ['a', 'b']);
});

test('paneBoxes : 1 plein écran, 2 côte à côte, 3 une à gauche et deux à droite, 4 en grille', () => {
  assert.deepEqual(plain(paneBoxes(0)), [{ left: 0, width: 100, top: 0, height: 100 }]);
  assert.deepEqual(plain(paneBoxes(2, 40)), [
    { left: 0, width: 40, top: 0, height: 100 },
    { left: 40, width: 60, top: 0, height: 100 },
  ]);
  assert.deepEqual(plain(paneBoxes(3, 50, 30)), [
    { left: 0, width: 50, top: 0, height: 100 },
    { left: 50, width: 50, top: 0, height: 30 },
    { left: 50, width: 50, top: 30, height: 70 },
  ]);
  // De 3 à 4, les trois premiers ne changent pas de colonne : le quatrième prend le bas de la colonne de gauche.
  const four = plain(paneBoxes(4, 50, 50));
  assert.deepEqual(four, [
    { left: 0, width: 50, top: 0, height: 50 },
    { left: 50, width: 50, top: 0, height: 50 },
    { left: 50, width: 50, top: 50, height: 50 },
    { left: 0, width: 50, top: 50, height: 50 },
  ]);
});

test('paneClamp garde les séparateurs entre 20 et 80 %, 50 sinon', () => {
  assert.equal(paneClamp(5), 20);
  assert.equal(paneClamp(95), 80);
  assert.equal(paneClamp(33), 33);
  assert.equal(paneClamp(undefined), 50);
  assert.equal(paneClamp('40'), 50);
});

test('storedState enregistre les panneaux et la place des séparateurs', () => {
  r.run("panes = ['a', 'b', 'c']; paneSplit.x = 35; paneSplit.y = 60", 'panes');
  assert.deepEqual(plain(storedState().panes), { ids: ['a', 'b', 'c'], x: 35, y: 60 });
  r.run('panes = []', 'panes');
  assert.deepEqual(plain(storedState().panes), { ids: [], x: 35, y: 60 });
});
