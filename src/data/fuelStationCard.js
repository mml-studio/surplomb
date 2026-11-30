/**
 * A filling station's card in the map key — the half of it that is more than
 * a list of prices: the brand's mark, a price board like the one on the
 * forecourt, and the station's identity (today's hours, card payment at the
 * pump, services), fetched when the card opens.
 *
 * WHY A BOARD. A station already tells its price on a totem by the road: one
 * line per fuel, the pump's own label (B7, E5, E10…) beside it, the price in
 * big digits with its thousandth set small. The card prints the same thing,
 * so a reader recognises it before reading it, and adds what no totem says:
 * the dot beside each price is that fuel's national quintile, the same colour
 * the map paints the station with when that fuel is read.
 *
 * WHY THE LOGOS ARE FILES. Sixteen of the twenty brands the map recognises
 * have a public-domain logo on Wikimedia Commons (`PD-textlogo`, checked
 * 2026-11-30); they ship as-is under `public/brands/fuel/`, 0.8 to 16 KB each,
 * and load only when a card opens. Carrefour, Système U, Match and Vito have
 * none on Commons — their artwork is protected — so they get a letter on
 * their colour, as the shared-mobility operators already do. Together the
 * sixteen cover 76 % of the stations in the reference pack.
 *
 * WHY THE IDENTITY IS FETCHED. Hours and services of ten thousand stations
 * would add a third to the map's payload for a card most visitors open once
 * or twice; `GET /api/fuel-fr/station/<id>` answers one station from the copy
 * of the feed the map was drawn from.
 */
import {
  FUEL_FR_FUELS,
  FUEL_FR_LAYER_ID,
  FUEL_FR_PRICE_BAND_KEYS,
  FUEL_FR_SHORTAGE_BAND,
  fuelInShortage,
  fuelPriceBand,
} from './fuelPricesFeed.js';
import { MAKI_PATHS, MAP_ICON_VIEW_BOX } from './mapIcons.js';
import { formatDateTime, formatNumber } from '../i18n/format.js';
import messages from './fuelStationCard.i18n.js';

/** Where the vendored logos are served from (`public/brands/fuel/`). */
const LOGO_ROOT = '/brands/fuel/';

/**
 * The mark of each brand `fuelReference.js` recognises. `logo` is a file under
 * {@link LOGO_ROOT}, drawn on `plate` (white unless the logo is light); a
 * brand with no free logo has a `letter` on its `color`.
 */
// i18n-ignore-start — brand names, matched against `fuelReference.js`, not copy
export const FUEL_BRAND_MARKS = Object.freeze({
  TotalEnergies: Object.freeze({ logo: 'totalenergies.svg' }),
  Esso: Object.freeze({ logo: 'esso.svg' }),
  BP: Object.freeze({ logo: 'bp.svg' }),
  Shell: Object.freeze({ logo: 'shell.svg' }),
  Eni: Object.freeze({ logo: 'eni.svg' }),
  Avia: Object.freeze({ logo: 'avia.svg' }),
  Dyneff: Object.freeze({ logo: 'dyneff.svg' }),
  Vito: Object.freeze({ letter: 'V', color: '#2f7d4f' }),
  Carrefour: Object.freeze({ letter: 'C', color: '#1d5aa8' }),
  'E.Leclerc': Object.freeze({ logo: 'leclerc.svg' }),
  'Intermarché': Object.freeze({ logo: 'intermarche.svg' }),
  // Yellow lettering: on white it all but disappears.
  Netto: Object.freeze({ logo: 'netto.svg', plate: '#d7141a' }),
  'Système U': Object.freeze({ letter: 'U', color: '#d4261f' }),
  Auchan: Object.freeze({ logo: 'auchan.svg' }),
  Casino: Object.freeze({ logo: 'casino.svg' }),
  Cora: Object.freeze({ logo: 'cora.svg' }),
  'Leader Price': Object.freeze({ logo: 'leader-price.svg' }),
  Match: Object.freeze({ letter: 'M', color: '#c8102e' }),
  Colruyt: Object.freeze({ logo: 'colruyt.svg' }),
  Spar: Object.freeze({ logo: 'spar.svg' }),
});
/** The catch-all of `fuelReference.js`: a network, not a brand. */
const OTHER_NETWORKS = 'Autres réseaux';
// i18n-ignore-end

/** The graphite of a station with no brand, or a brand of « Autres réseaux ». */
const GENERIC_PLATE = '#3a4450';

/**
 * The emblem slot of the card (`legendSelectionOf` in `manager.js`).
 * @param {?string} brand
 * @returns {object}
 */
export function fuelBrandEmblem(brand) {
  const mark = brand ? FUEL_BRAND_MARKS[brand] : null;
  const label = brand && brand !== OTHER_NETWORKS ? brand : messages().emblem.generic;
  if (mark?.logo) return { src: `${LOGO_ROOT}${mark.logo}`, label, plate: mark.plate || '#ffffff' };
  if (mark?.letter) return { text: mark.letter, color: mark.color, label };
  return { path: MAKI_PATHS.fuel, viewBox: MAP_ICON_VIEW_BOX, color: GENERIC_PLATE, label };
}

// ── The price board ──────────────────────────────────────────────────────

/** The EU label on the nozzle of each fuel (EN 16942) and its frame. */
const PUMP_LABELS = Object.freeze({
  gazole: Object.freeze({ code: 'B7', shape: 'square' }),
  sp95: Object.freeze({ code: 'E5', shape: 'circle' }),
  sp98: Object.freeze({ code: 'E5', shape: 'circle' }),
  e10: Object.freeze({ code: 'E10', shape: 'circle' }),
  e85: Object.freeze({ code: 'E85', shape: 'circle' }),
  gplc: Object.freeze({ code: 'LPG', shape: 'diamond' }),
});

const PRICE_FORMAT = Object.freeze({ minimumFractionDigits: 3, maximumFractionDigits: 3 });
const DAY_FORMAT = Object.freeze({ day: '2-digit', month: '2-digit', timeZone: 'Europe/Paris' });
const WHEN_FORMAT = Object.freeze({
  day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris',
});
/** A price declared this long before the newest one gets its own date. */
const OLDER_PRICE_MS = 24 * 3_600_000;

/**
 * A price as a totem prints it: « 2,13 » big and its thousandth « 0 » small.
 * @param {number} price
 * @returns {{value: string, tail: string}}
 */
export function boardDigits(price) {
  const text = formatNumber(price, PRICE_FORMAT);
  return { value: text.slice(0, -1), tail: text.slice(-1) };
}

/**
 * The board slot of the card: one line per fuel the station sells or is out
 * of, in pump order, the one the map reads lit.
 * @param {object} props Station props (`fuelStationProps`).
 * @param {{fuel: string, cutsByFuel?: Record<string, number[]>, colors: Record<string, string>,
 *   ranks?: boolean}} context `ranks: false` leaves the price dots out.
 * @returns {object}
 */
export function fuelPriceBoard(props, { fuel, cutsByFuel = {}, colors, ranks = true }) {
  const m = messages().board;
  const stamps = FUEL_FR_FUELS
    .map(({ key }) => (Number.isFinite(props?.[key]) ? props[`${key}At`] : null))
    .filter(Number.isFinite);
  const newest = stamps.length ? Math.max(...stamps) : null;
  const items = [];
  for (const { key } of FUEL_FR_FUELS) {
    const price = props?.[key];
    const out = !Number.isFinite(price) && fuelInShortage(props?.shortage, key);
    if (!Number.isFinite(price) && !out) continue;
    const label = PUMP_LABELS[key];
    const item = {
      code: label.code,
      shape: label.shape,
      name: m.names[key],
      active: key === fuel,
    };
    if (out) {
      Object.assign(item, { value: '—', note: m.shortage, color: colors[FUEL_FR_SHORTAGE_BAND], out: true });
    } else {
      const band = fuelPriceBand(price, cutsByFuel[key] || []);
      const at = props[`${key}At`];
      Object.assign(item, boardDigits(price), {
        color: ranks && FUEL_FR_PRICE_BAND_KEYS.includes(band) ? colors[band] : null,
        rank: ranks ? m.rank[band] || null : null,
        note: Number.isFinite(at) && Number.isFinite(newest) && newest - at > OLDER_PRICE_MS
          ? m.olderPrice(formatDateTime(at, DAY_FORMAT))
          : null,
      });
    }
    items.push(item);
  }
  return {
    caption: m.caption,
    items,
    empty: items.length ? null : m.noPrice,
    footnote: Number.isFinite(newest) ? m.declared(formatDateTime(newest, WHEN_FORMAT)) : null,
  };
}

// ── The identity, fetched when the card opens ────────────────────────────

/** @type {Map<string, {state: 'loading'|'ready'|'error', at: number, data?: object}>} */
const _details = new Map();
/** Cards a session opens: a few dozen. The cap only bounds a runaway. */
const DETAILS_CAP = 300;
/** A failed read is tried again after this long, not on every repaint. */
const RETRY_AFTER_MS = 30_000;

/**
 * What is known of one station's identity.
 * @param {string} id
 * @returns {?{state: string, data?: object}}
 */
export function fuelStationDetailsState(id) {
  return _details.get(String(id ?? '')) || null;
}

/** Ask the shell to repaint the key: the card's identity has arrived. */
function repaintKey() {
  if (typeof window === 'undefined' || typeof CustomEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent('gev:layer-draw-changed', {
    detail: { layerId: FUEL_FR_LAYER_ID, selection: true },
  }));
}

/**
 * Fetch one station's identity once; the key repaints when it lands.
 * @param {string} id
 * @param {{fetchImpl?: typeof fetch, now?: number, onSettled?: () => void}} [options]
 * @returns {?Promise<void>} null when nothing was asked.
 */
export function requestFuelStationDetails(id, {
  fetchImpl = globalThis.fetch,
  now = Date.now(),
  onSettled = repaintKey,
} = {}) {
  const key = String(id ?? '').trim();
  if (!/^\d{4,10}$/.test(key) || typeof fetchImpl !== 'function') return null;
  const known = _details.get(key);
  if (known && (known.state !== 'error' || now - known.at < RETRY_AFTER_MS)) return null;
  if (_details.size >= DETAILS_CAP) _details.delete(_details.keys().next().value);
  _details.set(key, { state: 'loading', at: now });
  return Promise.resolve()
    .then(() => fetchImpl(`/api/fuel-fr/station/${key}`))
    .then((response) => {
      if (!response?.ok) throw new Error(`HTTP ${response?.status}`);
      return response.json();
    })
    .then((data) => { _details.set(key, { state: 'ready', at: now, data }); })
    .catch(() => { _details.set(key, { state: 'error', at: now }); })
    .finally(() => onSettled?.());
}

/** Seed or clear the identity cache — the tests' way in. */
export function setFuelStationDetailsForTest(id, data) {
  if (id == null) { _details.clear(); return; }
  _details.set(String(id), { state: 'ready', at: 0, data });
}

const PARIS_CLOCK = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Paris', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const WEEKDAYS = Object.freeze(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);

/**
 * The day (Monday 0) and minute of the day at `now`, in Paris.
 * @param {number} now
 * @returns {{day: number, minute: number}}
 */
export function parisDayMinute(now) {
  const parts = Object.fromEntries(PARIS_CLOCK.formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  return { day: WEEKDAYS.indexOf(parts.weekday), minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

function clock(minutes) {
  const h = Math.floor(minutes / 60) % 24;
  const mm = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * Today's hours, and whether the shop is open now.
 * @param {?Array<?Array<[number, number]>>} hours From `parseFuelHours`.
 * @param {number} now
 * @returns {?string} null when the station declares no hours for today.
 */
export function fuelOpeningToday(hours, now) {
  const m = messages().rows;
  if (!Array.isArray(hours)) return null;
  const { day, minute } = parisDayMinute(now);
  const slots = hours[day];
  if (!Array.isArray(slots)) return null;
  if (slots.length === 0) return m.closedToday;
  if (slots.length === 1 && slots[0][0] === 0 && slots[0][1] >= 24 * 60) return m.allDay;
  const text = slots.map(([open, close]) => `${clock(open)}–${clock(close)}`).join(m.slotJoin);
  const current = slots.find(([open, close]) => minute >= open && minute < close);
  if (current) return m.openUntil(text, clock(current[1]));
  const next = slots.find(([open]) => open > minute);
  return next ? m.opensAt(text, clock(next[0])) : m.closedNow(text);
}

/**
 * The identity table of the card: today's hours, card payment, services.
 * @param {?{state: string, data?: object}} state From {@link fuelStationDetailsState}.
 * @param {number} now
 * @returns {?{items: Array<{label: string, value: string}>}}
 */
export function fuelIdentityRows(state, now) {
  const m = messages();
  if (!state || state.state === 'error') return null;
  if (state.state === 'loading') return { items: [{ label: m.rows.loading, value: '' }] };
  const data = state.data || {};
  const items = [];
  const today = fuelOpeningToday(data.hours, now);
  if (today) items.push({ label: m.rows.today, value: today });
  if (data.cardPump24h === true) items.push({ label: m.rows.payment, value: m.rows.cardPump });
  else if (data.cardPump24h === false && today) items.push({ label: m.rows.payment, value: m.rows.noCardPump });
  const services = (Array.isArray(data.services) ? data.services : [])
    // Said once, by the payment line.
    .filter((key) => key !== 'cardPump' && m.services[key])
    .map((key) => m.services[key]);
  if (services.length) items.push({ label: m.rows.services, value: services.join(' · ') });
  return items.length ? { items } : null;
}

/**
 * The lines under the brand: what kind of station, and where.
 * @param {object} props
 * @param {?object} data The fetched identity, if it has arrived.
 * @returns {string[]}
 */
export function fuelIdentityMeta(props, data) {
  const m = messages().identity;
  const place = data?.postcode && props?.city ? m.place(data.postcode, props.city) : props?.city || '';
  return [
    props?.address || '',
    place,
    props?.motorway ? m.motorway : '',
  ].filter(Boolean);
}

/**
 * The card's title: the brand, with TotalEnergies' discount network named.
 * @param {object} props
 * @param {string} fallback
 * @returns {string}
 */
export function fuelStationName(props, fallback) {
  if (props?.access && props.brand === 'TotalEnergies') return messages().identity.access;
  if (props?.brand === OTHER_NETWORKS) return messages().identity.otherNetwork;
  return props?.brand || fallback;
}
