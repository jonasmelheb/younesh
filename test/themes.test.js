'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('./helpers/load');

const r = loadRenderer();
const { THEMES, themeOf } = r.pick('THEMES', 'themeOf');

test('themeOf rend le thème demandé', () => {
  assert.equal(themeOf('clair'), THEMES.clair);
  assert.equal(themeOf('minuit').name, 'Minuit');
});

test('themeOf « auto » suit le mode clair ou sombre du système', () => {
  r.dark.matches = true;
  assert.equal(themeOf('auto'), THEMES.sombre);
  r.dark.matches = false;
  assert.equal(themeOf('auto'), THEMES.clair);
  assert.equal(themeOf(undefined), THEMES.clair);
  r.dark.matches = true;
});

test('chaque thème définit les mêmes couleurs d\'interface et de terminal', () => {
  const ui = Object.keys(THEMES.sombre.ui).sort();
  const term = Object.keys(THEMES.sombre.term).sort();
  assert.equal(term.length, 21);
  for (const [id, t] of Object.entries(THEMES)) {
    assert.equal(typeof t.name, 'string', id);
    assert.deepEqual(Object.keys(t.ui).sort(), ui, id);
    assert.deepEqual(Object.keys(t.term).sort(), term, id);
    for (const color of [...Object.values(t.ui), ...Object.values(t.term)]) assert.match(color, /^#[0-9a-f]{6}$/, `${id} : ${color}`);
  }
});
