// Rules for the listings workflow. Plain functions: tested in tests/, embedded by build.mjs.

/** 1250.5, "1250.50", "1.250,50 €" and "1.250" all become cents. Anything unclear becomes null. */
function cents(value) {
  if (typeof value === 'number') return value > 0 && Number.isFinite(value) ? Math.round(value * 100) : null;
  if (typeof value !== 'string') return null;
  const s = value.replace(/€|EUR/gi, '').trim();
  let number = null;
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(s) || /^\d+,\d{1,2}$/.test(s)) {
    number = Number(s.replaceAll('.', '').replace(',', '.'));
  } else if (/^\d+(\.\d{1,2})?$/.test(s)) {
    number = Number(s);
  }
  return number > 0 ? Math.round(number * 100) : null;
}

function decimal(value) {
  const c = cents(typeof value === 'string' ? value.replace(/m²|qm/gi, '').trim() : value);
  return c === null ? null : c / 100;
}

/** "Musterstr. 5 A" and "Musterstraße 5a" are the same address. */
function addressKey(street, zip) {
  const s = street
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/str(?:\.|asse)?(?=\s|\d|$)/g, 'str')
    .replace(/[^\p{L}\d]/gu, '');
  return `${zip}|${s}`;
}

// One reader per source: they only translate field names.
const READERS = {
  A: (r) => ({ id: r?.id, street: r?.street, zip: r?.zip, rooms: r?.rooms, size: r?.sqm, rent: r?.cold_rent }),
  B: (r) => ({
    id: r?.objektnr,
    street: r?.strasse,
    zip: r?.plz,
    rooms: r?.zimmer,
    size: r?.wohnflaeche,
    rent: r?.kaltmiete,
  }),
};

function normalize(source, raw) {
  const r = READERS[source](raw);
  const problems = [];
  const street = typeof r.street === 'string' && /\d/.test(r.street) ? r.street.trim() : null;
  const zip = /^\d{5}$/.test(String(r.zip ?? '')) ? String(r.zip) : null;
  const listing = { street, zip, rooms: decimal(r.rooms), size: decimal(r.size), rentCents: cents(r.rent) };
  if (r.id === undefined || r.id === null || r.id === '') problems.push('id');
  for (const [name, value] of Object.entries(listing)) if (value === null) problems.push(name);
  return { listing: { ...listing, sources: { [source]: String(r.id) } }, problems };
}

const sameFlat = (a, b) =>
  addressKey(a.street, a.zip) === addressKey(b.street, b.zip) &&
  a.rooms === b.rooms &&
  Math.abs(a.size - b.size) <= 1;

/** `a` and `b` are arrays, or null if the source could not be read. */
function mergeListings(a, b) {
  const rejected = [];
  const read = (source, rows) =>
    (rows ?? []).flatMap((raw) => {
      const { listing, problems } = normalize(source, raw);
      if (problems.length === 0) return [{ ...listing, check: [] }];
      rejected.push({ source, id: listing.sources[source], problems });
      return [];
    });
  const listA = read('A', a);
  const listB = read('B', b);
  const used = new Set();
  const listings = listA.map((x) => {
    const matches = listB.filter((y) => sameFlat(x, y));
    const rivals = matches.length === 1 ? listA.filter((z) => sameFlat(z, matches[0])).length : 0;
    if (matches.length === 0) return x;
    // Two similar flats in one building: a person has to say which is which.
    if (matches.length > 1 || rivals > 1) return { ...x, check: ['several possible matches'] };
    const [y] = matches;
    used.add(y);
    const merged = { ...x, sources: { ...x.sources, ...y.sources } };
    if (x.rentCents === y.rentCents) return merged;
    // Never pick a price silently.
    return {
      ...merged,
      rentCents: null,
      rentBySource: { A: x.rentCents, B: y.rentCents },
      check: ['rent differs between sources'],
    };
  });
  for (const y of listB) {
    if (used.has(y)) continue;
    const unclear = listA.some((x) => sameFlat(x, y));
    listings.push(unclear ? { ...y, check: ['several possible matches'] } : y);
  }
  const unread = [...(a === null ? ['A'] : []), ...(b === null ? ['B'] : [])];
  return { complete: unread.length === 0, unread, listings, rejected };
}
