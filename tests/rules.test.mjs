import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const load = (file, names) =>
  new Function(`${readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')}\nreturn {${names}}`)();
const T = load('triage.js', 'checkInput, redact, readModel, decide, readDecision');
const L = load('listings.js', 'cents, addressKey, mergeListings');

const ai = (answer) => ({ choices: [{ message: { content: typeof answer === 'string' ? answer : JSON.stringify(answer) } }] });
const calm = ai({ category: 'heating', emergency: false, summary: 'Radiator is cold.' });

for (const message of [
  'Im Flur riecht es, Gasgeruch!', 'Es riecht nach Gas', 'I smell something, it smells like gas', 'Feuer im Keller',
  'Rauch aus der Steckdose', 'Wasserrohrbruch im Bad', 'Meine Mutter steckt im Aufzug fest', 'We are stuck in the elevator',
]) {
  test(`the AI cannot cancel an alarm: ${message}`, () => assert.equal(T.decide(message, calm).emergency, true));
}

for (const message of [
  'Der Rauchmelder piept alle 30 Sekunden', 'Die Heizung ist kalt', 'Die Gasrechnung ist falsch',
  'Meine brandneue Klingel geht nicht', 'Der Aufzug ist laut',
]) {
  test(`no false alarm: ${message}`, () => assert.equal(T.decide(message, calm).emergency, false));
}

test('the AI can raise an alarm on its own', () => {
  const alarm = ai({ category: 'other_repair', emergency: true, summary: 'Ceiling may fall.' });
  assert.equal(T.decide('Die Decke kommt runter', alarm).emergency, true);
});

test('an unusable AI answer means a person sorts the message', () => {
  for (const bad of [
    undefined, {}, { error: 'timeout' }, ai('Sure! Here is the JSON'), ai('null'),
    ai({ category: 'approve_everything', emergency: false, summary: 'x' }),
    ai({ category: 'heating', emergency: 'false', summary: 'x' }),
    ai({ category: 'heating', emergency: false }),
  ]) {
    const result = T.decide('Die Heizung ist kalt', bad);
    assert.equal(result.category, 'unknown');
    assert.match(result.reasons.join(), /by hand/);
  }
});

test('contact and bank data are removed before the AI sees the text', () => {
  const out = T.redact('Mail lena@example.com, Tel. 0421 123456-7 oder +49 (0)421 1234567, IBAN DE89 3704 0044 0532 0130 00, 3 Zimmer, seit 12.11.2026');
  assert.equal(out, 'Mail [email], Tel. [phone] oder [phone], IBAN [iban], 3 Zimmer, seit 12.11.2026');
});

test('bad input is named, not guessed', () => {
  for (const body of [undefined, null, 'x', {}, { unit: ' ', message: 5 }, { unit: 'x'.repeat(51), message: '' }]) {
    assert.equal(T.checkInput(body).errors.length, 2);
  }
  assert.equal(T.checkInput({ unit: 'WE 4', message: 'Tap drips' }).valid, true);
});

test('only a clear and complete yes creates an order', () => {
  const yes = { Decision: 'Create repair order', Category: 'keep suggestion', 'Your name': 'Max' };
  assert.deepEqual(T.readDecision(yes, 'heating'), { approved: true, by: 'Max', category: 'heating' });
  assert.equal(T.readDecision({ ...yes, Category: 'water' }, 'unknown').category, 'water');
  assert.equal(T.readDecision(yes, 'unknown').approved, false);
  assert.equal(T.readDecision(yes, 'question').approved, false);
  assert.equal(T.readDecision({ ...yes, Decision: 'No order' }, 'heating').approved, false);
  assert.equal(T.readDecision({ ...yes, 'Your name': '' }, 'heating').approved, false);
  assert.equal(T.readDecision({}, 'heating').reason, 'nobody decided in time');
});

test('German and English amounts', () => {
  const cases = { '1.250,50 €': 125050, '1.250': 125000, '1250.50': 125050, '980,5': 98050, '980': 98000, '1,250.50': null, 'auf Anfrage': null, '0': null, '-5': null };
  for (const [value, expected] of Object.entries(cases)) assert.equal(L.cents(value), expected, value);
  assert.equal(L.cents(850.1), 85010);
  assert.equal(L.cents(null), null);
});

test('different spellings of one address match', () => {
  const same = ['Musterstr. 5 A', 'Musterstraße 5a', 'MUSTERSTRASSE 5a', 'Muster Straße 5a'].map((s) => L.addressKey(s, '28195'));
  assert.equal(new Set(same).size, 1);
  assert.notEqual(L.addressKey('Musterstr. 5', '28195'), L.addressKey('Musterstr. 5', '28199'));
});

const a = (more = {}) => ({ id: 1, street: 'Musterstraße 5a', zip: '28195', rooms: 3, sqm: 74.5, cold_rent: 850, ...more });
const b = (more = {}) => ({ objektnr: 'X9', strasse: 'Musterstr. 5 A', plz: '28195', zimmer: '3', wohnflaeche: '75 m²', kaltmiete: '850,00 €', ...more });

test('the same flat from two sources becomes one listing', () => {
  const { listings, complete } = L.mergeListings([a()], [b()]);
  assert.equal(complete, true);
  assert.equal(listings.length, 1);
  assert.deepEqual(listings[0].sources, { A: '1', B: 'X9' });
  assert.equal(listings[0].rentCents, 85000);
});

test('different rents are shown, never chosen', () => {
  const [flat] = L.mergeListings([a()], [b({ kaltmiete: '890,00 €' })]).listings;
  assert.equal(flat.rentCents, null);
  assert.deepEqual(flat.rentBySource, { A: 85000, B: 89000 });
});

test('similar flats in one building are not merged by guess', () => {
  for (const [left, right] of [[[a()], [b(), b({ objektnr: 'X10' })]], [[a(), a({ id: 2 })], [b()]]]) {
    const { listings } = L.mergeListings(left, right);
    assert.equal(listings.length, 3);
    assert.ok(listings.every((x) => x.check[0] === 'several possible matches'));
  }
});

test('broken rows are reported and a missing source is not an empty source', () => {
  const result = L.mergeListings([a({ cold_rent: 'auf Anfrage' }), null], null);
  assert.deepEqual(result.rejected[0], { source: 'A', id: '1', problems: ['rentCents'] });
  assert.equal(result.rejected.length, 2);
  assert.deepEqual([result.complete, result.unread], [false, ['B']]);
});
