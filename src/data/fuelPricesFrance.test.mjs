// src/data/fuelPricesFrance.test.mjs
// The key of the `fuel-prices-fr` layer: the readings it offers (the drop,
// then the price of each fuel), the lines that switch a band off and on, and
// what the label and the card say under each reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fuelShortageMask } from './fuelPricesFeed.js';
import { setFuelStationDetailsForTest } from './fuelStationCard.js';
import fuelPricesFrance, {
  FUEL_FR_BAND_COLORS,
  FUEL_FR_DEFAULT_PARAMS,
  fuelBandLegend,
  fuelCardCopy,
  fuelHiddenBands,
  fuelLabelPriority,
  fuelSelectionPanel,
  fuelViewChips,
  setFuelPriceCutsForTest,
} from './fuelPricesFrance.js';


const CUTS = Object.freeze({ gazole: [2.04, 2.09, 2.15, 2.21], sp95: [1.97, 1.99, 2.01, 2.09], e85: [0.8, 0.85, 0.9, 0.95] });

const station = Object.freeze({
  id: '56580001',
  brand: 'E.Leclerc',
  city: 'Bréhan',
  address: '16 rue chateaubriand',
  gazole: 2.109,
  gazoleAt: Date.UTC(2026, 10, 23, 8, 10, 1),
  gazoleBefore: 2.329,
  e10: null,
  sp95: 1.989,
  sp95At: Date.UTC(2026, 10, 22, 17, 0, 0),
  e85: null,
  shortage: fuelShortageMask('E85'),
  dropCents: 22,
  e10DropCents: null,
  band: 'forte',
  motorway: false,
});

const tally = (entries) => new Map(Object.entries(entries).map(([key, total]) => [key, { total, visible: total }]));

test('the row opens on the diesel price, offers every fuel, and keeps the drop last', () => {
  const chips = fuelViewChips(FUEL_FR_DEFAULT_PARAMS);
  assert.deepEqual(chips.map((chip) => chip.label), ['Gazole', 'SP95', 'SP98', 'E10', 'E85', 'GPL', 'Baisse']);
  assert.deepEqual(chips.map((chip) => chip.params.vue), ['gazole', 'sp95', 'sp98', 'e10', 'e85', 'gplc', 'baisse']);
  assert.equal(chips.find((chip) => chip.active).params.vue, 'gazole');
  assert.equal(fuelViewChips({}).find((chip) => chip.active).params.vue, 'gazole', 'no params is the default too');
  assert.equal(fuelViewChips({ vue: 'sp95' }).find((chip) => chip.active).label, 'SP95');
});

test('every key line is its own switch, and « Tout afficher » appears only once one is off', () => {
  setFuelPriceCutsForTest(CUTS);
  const legend = fuelBandLegend(tally({ p1: 10, p2: 8, p5: 3, rupture: 2, inconnue: 40 }), { vue: 'gazole', masquees: '' });
  assert.equal(legend[0].heading, true);
  assert.equal(legend[0].label, 'Prix du gazole');
  const lines = legend.slice(1);
  assert.deepEqual(lines.map((line) => line.label), [
    'Moins de 2,04 €', '2,04 à 2,09 €', '2,21 € et plus', 'En rupture', 'Pas de prix',
  ]);
  assert.equal(lines[0].color, FUEL_FR_BAND_COLORS.p1);
  // Each line sends the WHOLE set it would leave hidden.
  assert.deepEqual(lines.map((line) => line.toggle), [
    { param: 'masquees', value: 'p1' },
    { param: 'masquees', value: 'p2' },
    { param: 'masquees', value: 'p5' },
    { param: 'masquees', value: 'rupture' },
    { param: 'masquees', value: 'inconnue' },
  ]);
  assert.ok(fuelViewChips({ vue: 'gazole', masquees: '' }).every((chip) => chip.id !== 'fuel-show-all'));

  // With « En rupture » off: its line stays, dimmed and at zero, and pressing
  // it again sends the set without it; another line adds itself to the set.
  const off = fuelBandLegend(tally({ p1: 10, rupture: 2 }), { vue: 'gazole', masquees: 'rupture' }).slice(1);
  const rupture = off.find((line) => line.label === 'En rupture');
  assert.equal(rupture.off, true);
  assert.equal(rupture.count, 0);
  assert.equal(rupture.toggle.value, '');
  assert.equal(off[0].toggle.value, 'p1,rupture');
  const showAll = fuelViewChips({ vue: 'gazole', masquees: 'rupture' }).at(-1);
  assert.equal(showAll.label, 'Tout afficher');
  assert.deepEqual(showAll.params, { masquees: '' });
});

test('the hidden set ignores what is not a band', () => {
  assert.deepEqual([...fuelHiddenBands({ masquees: 'rupture, p1,,bogus' })], ['rupture', 'p1']);
  assert.equal(fuelHiddenBands({}).size, 0);
});

test('the drop reading keeps its five bands and adds the shortage', () => {
  const legend = fuelBandLegend(tally({ forte: 7151, aucune: 147, rupture: 172, inconnue: 671 }), { vue: 'baisse' });
  assert.equal(legend[0].label, 'Baisse du gazole');
  assert.deepEqual(legend.slice(1).map((line) => line.label), ['Baisse ≥ 18 c', 'Pas encore de baisse', 'En rupture', 'Non mesurable']);
});

test('the label leads with what the colour answers', () => {
  assert.match(fuelCardCopy(station, { params: { vue: 'baisse' } }).title, /^\D22 c · E\.Leclerc$/, 'the change, signed');
  assert.equal(fuelCardCopy(station).title, '2,109 €/L · E.Leclerc', 'by default, the diesel price');
  assert.equal(fuelCardCopy(station, { params: { vue: 'sp95' } }).title, '1,989 €/L · E.Leclerc');
  assert.equal(fuelCardCopy(station, { params: { vue: 'e85' } }).title, 'E.Leclerc', 'no price, no number');
});

test('under a price reading the cheapest station wins its cell; under the drop nothing moves', () => {
  const cheap = fuelLabelPriority({ sp95: 1.899 }, { vue: 'sp95' });
  const dear = fuelLabelPriority({ sp95: 2.199 }, { vue: 'sp95' });
  assert.ok(cheap > dear);
  assert.equal(fuelLabelPriority({ sp95: null }, { vue: 'sp95' }), 0);
  assert.equal(fuelLabelPriority({ gazole: 1.9 }, { vue: 'baisse' }), 0);
  assert.ok(fuelLabelPriority({ gazole: 1.9 }, {}) > 0, 'the default reading is a price reading');
});

test('the card is the brand, a price board in pump order with the read fuel lit, and the shortage', () => {
  setFuelPriceCutsForTest(CUTS);
  setFuelStationDetailsForTest(null);
  const panel = fuelSelectionPanel(station, { id: '56580001', params: { vue: 'sp95' } });
  assert.equal(panel.title, 'E.Leclerc');
  assert.deepEqual(panel.emblem, { src: '/brands/fuel/leclerc.svg', label: 'E.Leclerc', plate: '#ffffff' });
  assert.deepEqual(panel.meta, ['16 rue chateaubriand', 'Bréhan']);
  assert.equal(panel.metric, undefined, 'the board is the figure: no second one');
  const lines = panel.board.items.map((item) => [item.code, item.name, item.value, item.tail, item.active]);
  assert.deepEqual(lines, [
    ['B7', 'Gazole', '2,10', '9', false],
    ['E5', 'SP95', '1,98', '9', true],
    ['E85', 'E85', '—', undefined, false],
  ]);
  assert.equal(panel.board.items[1].color, FUEL_FR_BAND_COLORS.p2, '1,989 sits between the 1,97 and 1,99 cuts');
  assert.equal(panel.board.items[2].out, true);
  assert.equal(panel.board.items[2].note, 'En rupture');
  assert.equal(panel.board.items[0].note, null, 'declared the day before the newest: no date of its own');
  assert.match(panel.board.footnote, /^Déclarés le 23\/11/);
  assert.equal(panel.rows, null, 'no identity yet, and none asked for under node');

  const drop = fuelSelectionPanel(station, { id: '56580001', params: { vue: 'baisse' } });
  assert.match(drop.headline, /^\D22 c$/);
  assert.equal(drop.badge.color, FUEL_FR_BAND_COLORS.forte);
  assert.equal(drop.board.items.find((item) => item.active).code, 'B7', 'the drop is a diesel drop');
  assert.ok(drop.board.items.every((item) => item.color === null || item.out), 'no price dot the drop key does not explain');
  assert.equal(fuelSelectionPanel(station, { id: '56580001' }).board.items[0].active, true, 'diesel by default');
});

test('the identity arrives with the postcode, today\'s hours, card payment and services', () => {
  setFuelStationDetailsForTest('56580001', {
    postcode: '56580',
    cardPump24h: true,
    hours: [[[390, 1290]], [[390, 1290]], [[390, 1290]], [[390, 1290]], [[390, 1290]], [[390, 1290]], []],
    services: ['cardPump', 'carWash', 'tyreAir'],
  });
  // Monday 30 November 2026, 09:00 in Paris.
  const monday = Date.UTC(2026, 10, 30, 8, 0);
  const panel = fuelSelectionPanel(station, { id: '56580001', now: monday });
  assert.deepEqual(panel.meta, ['16 rue chateaubriand', '56580 Bréhan']);
  assert.deepEqual(panel.rows.items, [
    { label: 'Aujourd’hui', value: '06:30–21:30 · ouvert jusqu’à 21:30' },
    { label: 'Paiement', value: 'Carte bancaire 24 h/24 à la pompe' },
    { label: 'Services', value: 'Lavage automatique · Gonflage' },
  ]);
  const sunday = Date.UTC(2026, 10, 29, 8, 0);
  assert.equal(fuelSelectionPanel(station, { id: '56580001', now: sunday }).rows.items[0].value, 'Fermé aujourd’hui');
  setFuelStationDetailsForTest(null);
});

test('a brand with no free logo gets its letter; no brand gets the pump', () => {
  assert.deepEqual(fuelSelectionPanel({ ...station, brand: 'Carrefour' }, { id: '1' }).emblem,
    { text: 'C', color: '#1d5aa8', label: 'Carrefour' });
  const plain = fuelSelectionPanel({ ...station, brand: null }, { id: '1' });
  assert.equal(plain.emblem.label, 'Station-service');
  assert.ok(plain.emblem.path.length > 20);
  assert.ok(plain.meta.includes('Indépendant ou non renseigné'));
  assert.equal(fuelSelectionPanel({ ...station, brand: 'Autres réseaux' }, { id: '1' }).title, 'Autre réseau');
  assert.equal(fuelSelectionPanel({ ...station, brand: 'TotalEnergies', access: true }, { id: '1' }).title,
    'TotalEnergies Access');
});

test('the layer re-classifies on the reading and filters on the key lines', () => {
  assert.equal(typeof fuelPricesFrance.setParams, 'function');
  assert.deepEqual(fuelPricesFrance.getParams(), { vue: 'gazole', masquees: '' });
});
