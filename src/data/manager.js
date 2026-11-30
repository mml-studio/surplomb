import { governorRequestRender } from '../renderGovernor.js';
import { markDetectionSourcesChanged } from './detection.js';
import { SURFACE_FILL_DRAPE_NOTE, surfaceFillDrapesBuildings } from './surfaceFillNotice.js';
import {
  fusedIntoFor, fusionIsExclusive, fusionMemberChipFor, fusionPrimaryChipFor, fusionRowTileOf, fusionRowTilesFor,
  fusionTilesFor,
  tilePartDefaults, tilePartIsOff,
} from './layerFusions.js';
import { exclusiveSurfaceActive } from '../firstRunExperience.js';
import { getSelectedEntityContext } from './contextStore.js';
import { renderZoomPrompt, zoomPromptModel, zoomPromptVisible } from '../zoomPrompt.js';
import {
  coverageNoticeFor,
  coverageSignature,
  layerCoverageFor,
  layerCoverageState,
  layerDarkAreaAt,
} from './layerCoverage.js';
import { formatAge, formatNumber } from '../i18n/format.js';
import { getLocale } from '../i18n/locale.js';
import { writeAttribute, writeProperty, writeText } from './domWrite.js';
import messages from './manager.i18n.js';

function cloneLayerParams(value) {
  if (Array.isArray(value)) return value.map(cloneLayerParams);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, cloneLayerParams(nested)]),
    );
  }
  return value;
}

/**
 * The feed states a row can be in, in the order they are documented.
 *
 * The WORDS are in `manager.i18n.js` and read when the button is painted; this
 * list is the vocabulary itself, which has no language — it is what
 * `_syncToggleButton` writes to `data-feed-state` and what every harness reads
 * instead of the word.
 */
const FEED_STATES = Object.freeze(['nominal', 'loading', 'degraded', 'stale', 'fallback', 'unavailable']);

/** The word a feed state prints, in the page's language. */
function feedStateLabel(state) {
  return messages().feedState[state] ?? state;
}

const SUPERSEDED_VISIBILITY_INTENT = Symbol('superseded-visibility-intent');
const VALID_LAYER_SERIALIZATION_DISPOSITIONS = new Set([
  'enabled-only',
  'enabled+options',
  'enabled+mirrored-options',
]);

function isAbortError(error) {
  return error?.name === 'AbortError';
}

function lifecycleRejectedError(layerId, phase) {
  const error = new Error(`[Data] ${layerId} ${phase} rejected the lifecycle transition`);
  error.name = 'LifecycleRejectedError';
  return error;
}

function paramsRejectedError(layerId) {
  const error = new Error(`[Data] ${layerId} rejected layer parameters`);
  error.name = 'LayerParamsRejectedError';
  return error;
}

function isExplicitLayerIntentOrigin(origin) {
  return origin === 'user' || origin === 'voice' || origin === 'tool';
}

function cancelPendingLayerRestore(entry, origin, reason) {
  if (!isExplicitLayerIntentOrigin(origin)) return;
  try {
    (entry.module?.cancelPendingRestore || entry.module?.cancelPendingTrackingRestore)?.({ origin, reason });
  } catch (error) {
    console.warn(`[Data] ${entry.module?.id || 'layer'} pending restore cancellation error:`, error);
  }
}

function refreshFailureFromStats(stats, label) {
  const specific = stats?.error || stats?.lastError;
  if (specific) return specific instanceof Error ? specific : new Error(String(specific));
  if (stats?.unavailable === true || stats?.available === false) {
    return new Error(`${label} refresh unavailable`);
  }
  return null;
}

/**
 * Statuses that ask the VISITOR to act rather than report a fault.
 *
 * "Zoom in below 0.8°", "nothing mapped in this view", "idle" — a layer in one
 * of these is working exactly as designed. Two different readers of `getStats()`
 * have to agree on that or the row contradicts itself: `layerFeedState()` below
 * decides the chip, `_buildMetaText()` decides the line under it, and until this
 * set was shared the second one had no carve-out at all. A layer that put its
 * zoom prompt in `stats.error` therefore rendered a green ON chip over a line
 * that read like a failure — which is precisely how "Sites militaires" and
 * "Réseau électrique" came to look broken while behaving correctly.
 *
 * `out-of-gate` is the power grid's: the camera has climbed off the box that
 * was loaded, the geometry under it is still real and still drawn, and the only
 * thing that expired is the layer's licence to ask for more. A layer showing
 * what it loaded is not a layer in trouble.
 *
 * `off-coverage` is deliberately absent: "this layer has no data for this part
 * of the world" is not something the visitor can act on by moving the camera
 * closer, and the layers that use it already word it for themselves.
 */
const GUIDANCE_STATUSES = Object.freeze(new Set(['zoom-in', 'empty', 'idle', 'out-of-gate']));

/** Steps a selection row's meter can draw — the bars `style.css` gives it. */
const METER_STEPS = 3;

/**
 * How long a new selection card is kept in view while the rail settles. The
 * rail's layout pass runs on a frame and on the 500 ms stats cadence; the key
 * was measured taking its final height within 2.5 s of a click.
 */
export const LEGEND_SELECTION_REVEAL_MS = 3000;

/**
 * The focus key of the control focused inside `list`, if any.
 * @param {HTMLElement} list `#map-legend-items`.
 * @returns {?string}
 */
function legendFocusKeyIn(list) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const key = active?.dataset?.focusKey;
  if (!key) return null;
  return typeof list.contains === 'function' && list.contains(active) ? key : null;
}

/**
 * Everything the on-map key is drawn from, as one string: two passes with the
 * same signature draw the same key, node for node.
 *
 * The rows are the model `_refreshMapLegend` renders, whole — entries,
 * segments, tiles, scope, selection — with one substitution: a member's
 * `layer` is the `getAll()` projection, whose `stats` move on every tick
 * (`lastUpdate`, a loading flag) without the key printing any of it, so it
 * enters as the two things the key does print, its id and its name. The
 * locale is in because `legendScopeLabel` and the card's close button read
 * the catalog at paint time, not from the rows.
 *
 * What is deliberately NOT in: the open state of a card's list, which the
 * reader changes on the live `<details>` and the manager only mirrors
 * (`_legendSelectionListOpen`) — putting it in would rebuild the key under
 * the reader's hand for a change the DOM already shows.
 *
 * @param {Array<object>} rows From `_legendRows`.
 * @param {{locale: string, drapeNote: boolean, displayName: function(object): string}} context
 * @returns {?string} Null when the rows cannot be serialised (a layer handed
 *   over a cyclic object): the key is then rebuilt, as it always was.
 */
/**
 * Make `parent`'s children exactly `nodes`, in that order — and touch the DOM
 * only when they are not already. A move blurs a focused control, and the
 * strip is repainted on every stats tick of a lit row.
 * @param {HTMLElement} parent
 * @param {HTMLElement[]} nodes
 */
function reorderChildren(parent, nodes) {
  const current = [...(parent.children || [])];
  if (current.length === nodes.length && current.every((node, index) => node === nodes[index])) return;
  parent.replaceChildren(...nodes);
}

/**
 * The first direct child of `parent` carrying `className`, or null. A walk of
 * `children` rather than a selector, so it reads the same in a browser and in
 * the panel tests' element doubles.
 * @param {?HTMLElement} parent
 * @param {string} className
 * @returns {?HTMLElement}
 */
function childByClass(parent, className) {
  return [...(parent?.children || [])]
    .find((node) => String(node?.className || '').split(/\s+/).includes(className)) || null;
}

/**
 * A member's `picker`, checked and normalised, or null.
 *
 * The picker is the menu a lit tile puts at the head of its row — the
 * airport whose noise plan « Bruit & urbanisme » shows. It is not a `select`:
 * a select sets a layer param the share link carries, while a pick is an
 * ACTION the layer performs (it flies the camera), so the choice is handed to
 * the layer's `pickRowOption(id, value)` and the menu then shows whatever the
 * layer reports as `value`. An option may carry a short `code` (« CDG »),
 * printed beside the name. `value` is '' while nothing is picked, and the
 * `placeholder` shows instead.
 * @param {*} picker
 * @returns {?{id: string, label: string, title: string, icon: ?string,
 *   placeholder: string, value: string,
 *   options: Array<{value: string, label: string, code: ?string}>}}
 */
export function rowPickerOf(picker) {
  const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : '');
  const id = text(picker?.id);
  if (!id || !Array.isArray(picker.options)) return null;
  const options = picker.options
    .map((option) => ({
      value: text(option?.value),
      label: text(option?.label),
      code: text(option?.code) || null,
    }))
    .filter((option) => option.value && option.label);
  if (!options.length) return null;
  const value = text(picker.value);
  return {
    id,
    label: text(picker.label),
    title: text(picker.title),
    icon: text(picker.icon) || null,
    placeholder: text(picker.placeholder),
    value: options.some((option) => option.value === value) ? value : '',
    options,
  };
}

/** The kinds of section a row's form can hold — see {@link rowSectionsOf}. */
const ROW_SECTION_KINDS = new Set(['place', 'choices', 'details', 'select']);

/**
 * A layer's `rowSections`, checked and normalised: the FORM a lit row draws
 * under itself, in order. Empty when there is none.
 *
 * Written for the approved mock of « Zone de chalandise » (2026-09-24), whose
 * row is not a strip of chips but a short form: where the measure starts,
 * how one travels, how long, how it was computed, how it is drawn. Four
 * kinds, each keyed so a repaint rewrites it in place:
 *
 * - `place` — a caption, one or two `lines` naming a point, and a button.
 *   The button's `action` is either `params` (sent to the layer like a chip)
 *   or a bare `id`, handed to the layer's `rowAction(id)`: an action is
 *   something the layer DOES (listen for the next click on the map), which a
 *   share link must not replay. An optional quiet `secondary` button, and a
 *   `hint` shown while the action is armed.
 * - `choices` — a caption over a segmented row of buttons, each sending its
 *   `params` to the layer, one `active`. With an `icon` on every option they
 *   are tiles, glyph over name.
 * - `details` — a disclosure, closed until the reader opens it: a caption and
 *   `lines` of prose. Its open state lives on the node and survives repaints.
 * - `select` — a caption and a menu setting one `param`, drawn as one line.
 *
 * `ruled` draws a hairline above the section, as the mock separates its
 * groups. Anything malformed is dropped rather than drawn half-way.
 * @param {*} sections
 * @returns {Array<object>}
 */
export function rowSectionsOf(sections) {
  const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : '');
  const params = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : null);
  const action = (value) => {
    const id = text(value?.id);
    const label = text(value?.label);
    if (!id || !label) return null;
    return {
      id, label, title: text(value.title), pressed: value.pressed === true, params: params(value.params),
    };
  };
  const out = [];
  const seen = new Set();
  for (const section of Array.isArray(sections) ? sections : []) {
    const key = text(section?.key);
    const kind = text(section?.kind);
    if (!key || seen.has(key) || !ROW_SECTION_KINDS.has(kind)) continue;
    const base = { key, kind, caption: text(section.caption), ruled: section.ruled === true };
    if (kind === 'place') {
      const main = action(section.action);
      if (!main) continue;
      const lines = (Array.isArray(section.lines) ? section.lines : []).map(text).filter(Boolean).slice(0, 2);
      out.push({
        ...base, lines, action: main, secondary: action(section.secondary), hint: text(section.hint),
      });
    } else if (kind === 'choices') {
      const options = (Array.isArray(section.options) ? section.options : [])
        .map((option) => ({
          id: text(option?.id),
          label: text(option?.label),
          title: text(option?.title),
          icon: text(option?.icon) || null,
          active: option?.active === true,
          params: params(option?.params),
        }))
        .filter((option) => option.id && option.label && option.params);
      if (!options.length) continue;
      out.push({ ...base, options, tiles: options.every((option) => option.icon) });
    } else if (kind === 'details') {
      const lines = (Array.isArray(section.lines) ? section.lines : []).map(text).filter(Boolean);
      if (!base.caption || !lines.length) continue;
      out.push({ ...base, lines });
    } else {
      const param = text(section.param);
      const options = (Array.isArray(section.options) ? section.options : [])
        .map((option) => ({ value: text(String(option?.value ?? '')), label: text(option?.label) }))
        .filter((option) => option.value && option.label);
      if (!param || !options.length) continue;
      const value = text(String(section.value ?? ''));
      out.push({
        ...base,
        param,
        title: text(section.title),
        value: options.some((option) => option.value === value) ? value : options[0].value,
        options,
      });
    }
    seen.add(key);
  }
  return out;
}

/**
 * The head of a block drawn as a card (`legendHead`): kicker, title, subtitle.
 * @param {{kicker: ?string, title: string, subtitle: ?string}} head
 * @param {?string} extent The block's scope clause, when it has one.
 * @returns {HTMLElement}
 */
function legendHeadNode(head, extent) {
  const node = document.createElement('div');
  node.className = 'map-legend-head';
  const line = (className, text) => {
    const child = document.createElement('div');
    child.className = className;
    child.textContent = text;
    node.appendChild(child);
    return child;
  };
  if (head.kicker) line('map-legend-head-kicker', head.kicker);
  const title = line('map-legend-head-title', head.title);
  if (extent) {
    const span = document.createElement('span');
    span.className = 'map-legend-scope';
    span.textContent = extent;
    title.appendChild(span);
  }
  if (head.subtitle) line('map-legend-head-subtitle', head.subtitle);
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * A card's emblem: the logo on its plate, the letters or the glyph on their
 * colour. The logo is decorative to a screen reader — the plate carries the
 * name — and loads lazily: it is a file of the app, fetched when a card opens.
 * @param {object} emblem From {@link legendEmblemOf}.
 * @returns {HTMLElement}
 */
function legendSelectionEmblem(emblem) {
  const plate = document.createElement('span');
  plate.setAttribute('role', 'img');
  plate.setAttribute('aria-label', emblem.label);
  plate.title = emblem.label;
  if (emblem.src) {
    plate.className = 'map-legend-selection-emblem is-logo';
    if (emblem.plate) setCssVar(plate, '--emblem-plate', emblem.plate);
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.loading = 'lazy';
    img.src = emblem.src;
    plate.appendChild(img);
    return plate;
  }
  plate.className = 'map-legend-selection-emblem is-mark';
  if (emblem.color) setCssVar(plate, '--emblem-plate', emblem.color);
  if (emblem.text) {
    plate.textContent = emblem.text;
    return plate;
  }
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', emblem.viewBox);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', emblem.path);
  svg.appendChild(path);
  plate.appendChild(svg);
  return plate;
}

/**
 * A card's price board, drawn as the totem by the road draws it: the pump's
 * label in its frame, the product's name, the price in lit digits with its
 * last digit set small, and a dot in the colour the map uses for that price.
 * A real table, so a screen reader reads each line as one.
 * @param {{caption: ?string, items: Array<object>, empty: ?string, footnote: ?string}} board
 * @returns {HTMLElement}
 */
function legendSelectionBoard(board) {
  const block = document.createElement('div');
  block.className = 'map-legend-selection-board';
  if (board.caption) {
    const caption = document.createElement('div');
    caption.className = 'map-legend-selection-board-caption';
    caption.textContent = board.caption;
    block.appendChild(caption);
  }
  if (board.empty) {
    const empty = document.createElement('div');
    empty.className = 'map-legend-selection-board-empty';
    empty.textContent = board.empty;
    block.appendChild(empty);
  }
  if (board.items.length) {
    const table = document.createElement('table');
    const body = document.createElement('tbody');
    for (const item of board.items) {
      const row = document.createElement('tr');
      row.className = [item.active ? 'is-active' : '', item.out ? 'is-out' : ''].filter(Boolean).join(' ');
      const head = document.createElement('th');
      head.scope = 'row';
      if (item.code) {
        const code = document.createElement('span');
        code.className = `map-legend-selection-pump is-${item.shape}`;
        code.setAttribute('aria-hidden', 'true');
        const inner = document.createElement('span');
        inner.textContent = item.code;
        code.appendChild(inner);
        head.appendChild(code);
      }
      const name = document.createElement('span');
      name.className = 'map-legend-selection-board-name';
      name.textContent = item.name;
      if (item.note) {
        const note = document.createElement('small');
        note.textContent = item.note;
        name.appendChild(note);
      }
      head.appendChild(name);
      const price = document.createElement('td');
      price.className = 'map-legend-selection-board-price';
      price.textContent = item.value;
      if (item.tail) {
        const tail = document.createElement('sup');
        tail.textContent = item.tail;
        price.appendChild(tail);
      }
      const rank = document.createElement('td');
      rank.className = 'map-legend-selection-board-rank';
      if (item.color) {
        const dot = document.createElement('span');
        dot.className = 'map-legend-selection-swatch';
        dot.style.background = item.color;
        if (item.rank) {
          dot.title = item.rank;
          dot.setAttribute('role', 'img');
          dot.setAttribute('aria-label', item.rank);
        }
        rank.appendChild(dot);
      }
      row.append(head, price, rank);
      body.appendChild(row);
    }
    table.appendChild(body);
    block.appendChild(table);
  }
  if (board.footnote) {
    const foot = document.createElement('div');
    foot.className = 'map-legend-selection-board-foot';
    foot.textContent = board.footnote;
    block.appendChild(foot);
  }
  return block;
}

/**
 * A card's timeline: one line per moment, a dot filled in the class colour
 * when the moment is reached, hollow when the register has not received it.
 * A list, so a screen reader counts the steps.
 * @param {{items: Array<{label: string, value: ?string, done: boolean, color: ?string}>}} steps
 * @returns {HTMLElement}
 */
function legendSelectionSteps(steps) {
  const list = document.createElement('ol');
  list.className = 'map-legend-selection-steps';
  for (const item of steps.items) {
    const row = document.createElement('li');
    row.className = item.done ? 'is-done' : 'is-pending';
    if (item.color) setCssVar(row, '--step-ink', item.color);
    const label = document.createElement('span');
    label.className = 'map-legend-selection-step-label';
    label.textContent = item.label;
    const value = document.createElement('span');
    value.className = 'map-legend-selection-step-value';
    value.textContent = item.value || '';
    row.append(label, value);
    list.appendChild(row);
  }
  return list;
}

/**
 * Fold the key blocks of members that share a row tile into the first of them.
 *
 * Classes are deduplicated by colour and name — the members share a palette,
 * so the same class printed twice is the same class — and put back in the
 * order their `rank` gives when every one carries one. Each member's card is
 * kept, with the layer it belongs to, so its close button still reaches that
 * layer.
 * @param {Array<object>} members Members of one key row.
 * @param {(member: object) => ?string} tileOf
 * @returns {Array<object>}
 */
function mergeTileMembers(members, tileOf) {
  const out = [];
  const byTile = new Map();
  for (const member of members) {
    const key = tileOf(member);
    const card = member.selection ? { layerId: member.layer?.id ?? null, selection: member.selection } : null;
    const host = key ? byTile.get(key) : null;
    if (!host) {
      const copy = { ...member, cards: card ? [card] : [] };
      if (key) byTile.set(key, copy);
      out.push(copy);
      continue;
    }
    const seen = new Set(host.entries.map((entry) => `${entry.color}|${entry.label}`));
    const entries = [...host.entries];
    for (const entry of member.entries) {
      const id = `${entry.color}|${entry.label}`;
      if (seen.has(id)) continue;
      seen.add(id);
      entries.push(entry);
    }
    host.entries = entries.every((entry) => Number.isFinite(entry.rank))
      ? [...entries].sort((a, b) => a.rank - b.rank)
      : entries;
    if (member.note && member.note !== host.note) host.note = [host.note, member.note].filter(Boolean).join(' · ');
    host.source = host.source || member.source;
    host.fold = host.fold || member.fold;
    host.scope = host.scope || member.scope;
    if (!host.segments.length && member.segments.length) {
      host.segments = member.segments;
      host.subSegments = member.subSegments;
      host.segmentsLabel = member.segmentsLabel;
    }
    if (card) host.cards.push(card);
  }
  // A merged block keeps no single `selection`: its cards are the list.
  for (const member of out) if (member.cards) member.selection = null;
  return out;
}

function legendSignature(rows, { locale, drapeNote, displayName }) {
  try {
    return JSON.stringify({
      locale,
      drapeNote: Boolean(drapeNote),
      rows: rows.map((row) => ({
        ...row,
        members: row.members.map((member) => ({
          ...member,
          layer: member.layer ? { id: member.layer.id, name: displayName(member.layer) } : null,
        })),
      })),
    });
  } catch {
    return null;
  }
}

/**
 * The node under `root` carrying `focusKey`, by a walk rather than a selector:
 * the key is built from layer ids and labels, and quoting it into an attribute
 * selector is a second escaping problem for no gain.
 * @param {HTMLElement} root
 * @param {string} focusKey
 * @returns {?HTMLElement}
 */
function findByFocusKey(root, focusKey) {
  for (const child of root?.children || []) {
    if (child.dataset?.focusKey === focusKey) return child;
    const found = findByFocusKey(child, focusKey);
    if (found) return found;
  }
  return null;
}

/**
 * Set a CSS custom property on a node. `style.setProperty` is the only way a
 * browser accepts one; the panel tests' element doubles have a plain `style`
 * object, where the property is simply stored under its name.
 * @param {HTMLElement} node
 * @param {string} name `--…`
 * @param {string} value
 */
function setCssVar(node, name, value) {
  if (typeof node?.style?.setProperty === 'function') node.style.setProperty(name, value);
  else if (node?.style) node.style[name] = value;
}

/**
 * A block's own head (`legendHead`), checked and normalised, or null.
 *
 * The key names a block by its member's chip or tile, in the rail's small
 * capitals. A block that is a CARD — the approved mock of « Aéroports »
 * (2026-09-24) prints the noise plan as one — says instead what it is about
 * (`kicker`, the airport), what it is (`title`) and the document it draws
 * (`subtitle`). A head with no `title` takes the block's own name — the tile
 * the reader pressed, « Bruit & urbanisme » — so a layer does not restate a
 * word the row already owns. A head with none of the three is no head.
 * @param {*} head
 * @returns {?{kicker: ?string, title: ?string, subtitle: ?string}}
 */
export function legendHeadOf(head) {
  const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const kicker = text(head?.kicker);
  const title = text(head?.title);
  const subtitle = text(head?.subtitle);
  return kicker || title || subtitle ? { kicker, title, subtitle } : null;
}

/**
 * A block's own link (`legendLink`), or null: the button under a block that
 * opens the document it is drawn from (« Consulter le plan officiel »).
 * `https:` only, like a selection's link — the URL may come from a register.
 * @param {*} link
 * @returns {?{href: string, label: string}}
 */
export function legendLinkOf(link) {
  const href = typeof link?.href === 'string' ? link.href.trim() : '';
  const label = typeof link?.label === 'string' ? link.label.trim() : '';
  return /^https:\/\//.test(href) && label ? { href, label } : null;
}

/** The frames a board line's code may sit in — the EU pump labels' three. */
const BOARD_SHAPES = new Set(['circle', 'square', 'diamond']);

/**
 * A card's emblem — the brand's mark beside its title — checked, or null.
 *
 * Three forms: `src`, a logo the app SERVES (a same-origin path, never a URL:
 * the card must not make the reader's browser call a third party); `text`, up
 * to three letters on `color`; or `path`, one SVG path on `color`. `label`
 * names it for a screen reader.
 * @param {*} emblem
 * @returns {?{label: string, src: ?string, plate: ?string, text: ?string,
 *   path: ?string, viewBox: ?string, color: ?string}}
 */
export function legendEmblemOf(emblem) {
  const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const label = text(emblem?.label);
  if (!label) return null;
  const color = text(emblem.color);
  const src = text(emblem.src);
  if (src && /^\/(?!\/)[\w./-]+\.(svg|png|webp)$/i.test(src) && !src.includes('..')) {
    return { label, src, plate: text(emblem.plate), text: null, path: null, viewBox: null, color: null };
  }
  const letters = text(emblem.text);
  if (letters && letters.length <= 3) {
    return { label, src: null, plate: null, text: letters, path: null, viewBox: null, color };
  }
  const path = text(emblem.path);
  const viewBox = text(emblem.viewBox);
  if (path && /^[\d\s.,eE+MmLlHhVvCcSsQqTtAaZz-]+$/.test(path) && viewBox && /^[-\d.\s]+$/.test(viewBox)) {
    return { label, src: null, plate: null, text: null, path, viewBox, color };
  }
  return null;
}

/**
 * A layer's `legendSelection`, checked and normalised, or null.
 *
 * The slot is the card of the object the reader selected, printed in the key
 * block. Only `title` is required; everything else is dropped when it is not
 * the shape the key knows how to print, and a link that is not `https:` is
 * dropped whole — its URL may come from a register.
 * `meta` takes one line or several: an antenna says what it stands on and whose
 * it is before its networks, and both are the small print under the name.
 * `chips.outline` rings each chip in its colour instead of filling it — for a
 * colour too dark to carry black text (the 2G slate). `rows` is a table of
 * named values, each with an optional `meter` of `max` steps (three at most,
 * {@link METER_STEPS}): the level of every operator at a clicked point.
 * @param {*} selection
 * `emblem` is the brand's mark beside the title ({@link legendEmblemOf});
 * `board` a price board, one line per product, in the order given.
 * @returns {?{key: string, title: string, meta: string[], headline: ?string,
 *   emblem: ?object,
 *   board: ?{caption: ?string, items: Array<{code: ?string, shape: string, name: string,
 *     value: string, tail: ?string, color: ?string, rank: ?string, note: ?string,
 *     active: boolean, out: boolean}>, empty: ?string, footnote: ?string},
 *   lines: string[],
 *   metric: ?{heading: ?string, color: ?string, value: string, caption: string[]},
 *   chips: ?{caption: ?string, items: Array<{label: string, color: ?string}>, text: ?string,
 *     outline: boolean},
 *   rows: ?{caption: ?string, items: Array<{label: string, value: ?string,
 *     meter: ?{value: number, max: number}}>},
 *   footnote: ?string,
 *   list: ?{caption: ?string, summary: string, items: Array<{label: ?string,
 *     color: ?string, text: ?string, href: ?string, title: ?string}>},
 *   link: ?{href: string, label: string}}}
 */
export function legendSelectionOf(selection) {
  const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const https = (value) => {
    const href = text(value);
    return href && /^https:\/\//.test(href) ? href : null;
  };
  const title = text(selection?.title);
  if (!title) return null;
  const metricValue = text(selection.metric?.value);
  const captions = Array.isArray(selection.metric?.caption)
    ? selection.metric.caption
    : [selection.metric?.caption];
  const href = text(selection.link?.href);
  const linkLabel = text(selection.link?.label);
  // A row of labelled swatches — the classes a selected object holds.
  const chipItems = (Array.isArray(selection.chips?.items) ? selection.chips.items : [])
    .map((item) => ({ label: text(item?.label), color: text(item?.color) }))
    .filter((item) => item.label);
  // A table of named values. A meter is kept only when it is a whole number
  // of steps out of a small positive maximum — anything else is not a meter.
  const rowItems = (Array.isArray(selection.rows?.items) ? selection.rows.items : [])
    .map((item) => {
      // Three steps at most: that is how many bars the key draws, and a
      // fourth would be an `<i>` with no height — invisible, and silent.
      const max = Number(item?.meter?.max);
      const value = Number(item?.meter?.value);
      const meter = Number.isInteger(max) && max > 0 && max <= METER_STEPS && Number.isInteger(value)
        ? { value: Math.min(Math.max(value, 0), max), max }
        : null;
      return { label: text(item?.label), value: text(item?.value), meter };
    })
    .filter((item) => item.label);
  // A folded list — the records behind the object, one line each.
  const listItems = (Array.isArray(selection.list?.items) ? selection.list.items : [])
    .map((item) => ({
      label: text(item?.label),
      color: text(item?.color),
      text: text(item?.text),
      href: https(item?.href),
      title: text(item?.title),
    }))
    .filter((item) => item.text || item.label);
  const listSummary = text(selection.list?.summary);
  // A timeline: the moments of the object's life, reached or not.
  const stepItems = (Array.isArray(selection.steps?.items) ? selection.steps.items : [])
    .map((item) => ({
      label: text(item?.label),
      value: text(item?.value),
      done: item?.done === true,
      color: text(item?.color),
    }))
    .filter((item) => item.label);
  const noticeTitle = text(selection.notice?.title);
  // A price board: one line per product, its digits split as a totem prints
  // them (« 2,13 » and a small « 0 »).
  const boardItems = (Array.isArray(selection.board?.items) ? selection.board.items : [])
    .map((item) => ({
      code: text(item?.code),
      shape: BOARD_SHAPES.has(item?.shape) ? item.shape : 'circle',
      name: text(item?.name),
      value: text(item?.value),
      tail: text(item?.tail),
      color: text(item?.color),
      rank: text(item?.rank),
      note: text(item?.note),
      active: item?.active === true,
      out: item?.out === true,
    }))
    .filter((item) => item.name && item.value);
  const boardEmpty = text(selection.board?.empty);
  return {
    key: text(selection.key) || title,
    kicker: text(selection.kicker),
    badge: text(selection.badge?.label)
      ? { label: text(selection.badge.label), color: text(selection.badge.color) }
      : null,
    steps: stepItems.length ? { items: stepItems } : null,
    notice: noticeTitle ? { title: noticeTitle, text: text(selection.notice.text) } : null,
    source: text(selection.source),
    title,
    emblem: legendEmblemOf(selection.emblem),
    board: boardItems.length || boardEmpty
      ? {
        caption: text(selection.board.caption),
        items: boardItems,
        empty: boardItems.length ? null : boardEmpty,
        footnote: text(selection.board.footnote),
      }
      : null,
    meta: (Array.isArray(selection.meta) ? selection.meta : [selection.meta]).map(text).filter(Boolean),
    headline: text(selection.headline),
    lines: (Array.isArray(selection.lines) ? selection.lines : []).map(text).filter(Boolean),
    metric: metricValue
      ? {
        heading: text(selection.metric.heading),
        color: text(selection.metric.color),
        value: metricValue,
        caption: captions.map(text).filter(Boolean),
      }
      : null,
    chips: chipItems.length
      ? {
        caption: text(selection.chips.caption),
        items: chipItems,
        text: text(selection.chips.text),
        outline: selection.chips.outline === true,
      }
      : null,
    rows: rowItems.length ? { caption: text(selection.rows.caption), items: rowItems } : null,
    footnote: text(selection.footnote),
    list: listItems.length && listSummary
      ? { caption: text(selection.list.caption), summary: listSummary, items: listItems }
      : null,
    link: href && linkLabel && /^https:\/\//.test(href) ? { href, label: linkLabel } : null,
  };
}

/**
 * Normalize a layer's declared legend SCOPE — where its classes are, and how
 * many of them are on screen right now.
 *
 * A key that says nothing about its own extent invites the reader to assume it
 * describes the view. Measured over Biarritz on 2026-09-10: the `velo-pulse-fr`
 * block printed six classes over 561 sites, every one of them in Paris or Lyon,
 * and pushed the 84 objects actually on screen out of the panel entirely.
 *
 * `inView` is the layer's own count and is trusted as published: only the layer
 * knows what it drew. Absent, the block claims nothing and is ordered as if it
 * were on screen — silence must not demote a layer that simply never measured.
 *
 * @param {*} scope Raw `legendScope` from `getRowControls()`.
 * @returns {?{inView: ?number, where: ?string}}
 */
export function legendScopeOf(scope) {
  if (!scope || typeof scope !== 'object') return null;
  const inView = Number.isFinite(scope.inView) ? Math.max(0, Math.floor(scope.inView)) : null;
  const where = typeof scope.where === 'string' && scope.where.trim() ? scope.where.trim() : null;
  return (inView === null && !where) ? null : { inView, where };
}

/**
 * The suffix a legend sub-title wears to state its own extent.
 *
 * Three readings, and the wording separates them because they are different
 * facts: some of it is here, none of it is here, or the layer did not say.
 *
 * @param {?{inView: ?number, where: ?string}} scope
 * @returns {string} Suffix including its separator, or '' when there is nothing to add.
 */
export function legendScopeLabel(scope) {
  if (!scope) return '';
  const m = messages();
  const { inView, where } = scope;
  // A territory alone is a proper noun the layer published: it is printed, not
  // translated, and needs no sentence around it.
  if (inView === null) return where ? ` · ${where}` : '';
  if (inView > 0) return m.legendScope.here(formatNumber(inView));
  return where ? m.legendScope.elsewhereNamed(where) : m.legendScope.elsewhere;
}

/**
 * Smallest share of the bar a non-empty class may occupy, in percent.
 * At the 300px the right rail gives, this is ~10px — the skill floor for a
 * mark that has to be seen, and the width at which the darkest ramp step still
 * reads against the glass.
 */
const LEGEND_BAR_MIN_PCT = 3.5;

/**
 * 1 when a legend member has declared that NOTHING of it is on screen, 0
 * otherwise. Silence is 0: a layer that never measured its own extent is not
 * demoted for it.
 * @param {{scope: ?{inView: ?number}}} member
 * @returns {number}
 */
function offScreenRank(member) {
  return member?.scope?.inView === 0 ? 1 : 0;
}

/**
 * Segment widths for a legend distribution bar, in percent.
 *
 * Strictly proportional, with ONE correction the palette forced: the two
 * darkest steps of the pulse ramp measure 1.83:1 and 2.55:1 against the cockpit
 * surface, so a hairline segment of either is invisible rather than small. A
 * non-empty class is therefore never thinner than {@link LEGEND_BAR_MIN_PCT},
 * and the exact counts stay printed beside their swatches below the bar — the
 * bar carries the SHAPE of the distribution, the numbers carry its values.
 *
 * @param {Array<{count: ?number}>} entries Ordered classes.
 * @returns {Array<number>} One width per entry, summing to 100. Empty when nothing is counted.
 */
export function legendBarWidths(entries) {
  const counts = (entries || []).map((entry) => (Number.isFinite(entry?.count) ? Math.max(0, entry.count) : 0));
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total <= 0) return [];
  const widths = counts.map((count) => (count > 0 ? Math.max(LEGEND_BAR_MIN_PCT, (count / total) * 100) : 0));
  // The floor above adds width that has to come from somewhere; take it back
  // from the classes that are over the floor, in proportion, so the bar still
  // fills its track exactly once.
  const excess = widths.reduce((sum, width) => sum + width, 0) - 100;
  if (excess > 0) {
    const shrinkable = widths.reduce((sum, width) => sum + Math.max(0, width - LEGEND_BAR_MIN_PCT), 0);
    if (shrinkable > 0) {
      for (let i = 0; i < widths.length; i++) {
        const room = Math.max(0, widths[i] - LEGEND_BAR_MIN_PCT);
        widths[i] -= excess * (room / shrinkable);
      }
    }
  }
  return widths;
}

/**
 * Normalize heterogeneous layer stats into one honest control-chip state.
 * @param {object|null} stats Layer getStats() result.
 * @returns {'nominal'|'loading'|'degraded'|'stale'|'fallback'|'unavailable'} Feed state.
 */
export function layerFeedState(stats = {}) {
  const state = stats || {};
  const status = typeof state.status === 'string' ? state.status.toLowerCase() : '';
  const source = `${state.source || ''} ${state.coverage || ''}`;
  const hasPriorData = Number(state.count) > 0 || Boolean(state.lastUpdate);
  const presentedError = state.error || state.lastError || state.managerRefreshError;
  if (['unavailable', 'offline', 'down', 'error'].includes(status)) return 'unavailable';
  if (
    (presentedError || state.unavailable === true || state.available === false)
    && !hasPriorData
    && !GUIDANCE_STATUSES.has(status)
  ) {
    return 'unavailable';
  }
  if (state.loading) return 'loading';
  // Guidance states ask the user to act (zoom in, run a search) — normal
  // operation, not feed faults. One honesty carve-out: layers keep their
  // rendered records through the guidance state, so a genuinely stale cache
  // still reads STALE; a guidance prompt alone never reads DEGRADED.
  if (GUIDANCE_STATUSES.has(status)) {
    return state.stale ? 'stale' : 'nominal';
  }
  // A source NAME is not a feed VERDICT. This used to also sniff `adsb.lol`
  // out of the source string, which pinned the civil flights layer to an
  // orange FALLBACK chip for as long as the proxy was serving the regional
  // circle — and told the military layer, whose PRIMARY source adsb.lol is,
  // the same thing until it started publishing `fallback: false` to say
  // otherwise. Both layers now publish the boolean; the guess is gone.
  if (
    state.fallback === true
    || status === 'fallback'
    || state.mode === 'sim'
    || /\bfallback\b/i.test(source)
  ) {
    return 'fallback';
  }
  if (state.stale || status === 'stale') return 'stale';
  if (
    state.degraded
    || presentedError
    || state.unavailable === true
    || state.available === false
  ) return 'degraded';
  return 'nominal';
}

/**
 * DataLayerManager — Manages registration, toggling, and update loops
 * for real-time data overlays on the CesiumJS globe.
 */
export class DataLayerManager {
  constructor(viewer, { allowQaRegistration = false } = {}) {
    this.viewer = viewer;
    this.layers = new Map(); // id → { module, enabled, initialized, intervalId, lifecycleState, lifecycleUncertain }
    this._listeners = new Set();
    this._visibilityRequestListeners = new Set();
    this._beforeDestroyListeners = new Set();
    this._visibilityGuards = new Set();
    this._registrationsFinalized = false;
    this._registrationDispositions = null;
    // Category + facet table, supplied at seal time. Null until then, and null
    // for any manager sealed without one — getAll() reports that as absent
    // taxonomy rather than inventing a default group.
    this._registrationTaxonomy = null;
    // The ordered category list behind the grouped panel, supplied alongside the
    // taxonomy. Null keeps _renderToggles() on the flat list it has always
    // drawn — which is what a bare manager in a unit test gets.
    this._registrationCategories = null;
    // « À LA UNE » — a synthetic FIRST group, set by the phone shell and by
    // nothing else. Null on every desktop session, and the grouping below is
    // byte-identical to what it has always been while it is.
    this._featuredPanelLayerIds = null;
    this._collapsedCategories = new Set();
    // How the groups are drawn. `accordion` — one collapsible header per group,
    // every row in one scrolling column — is what the phone sheet and every
    // unit-test manager get. `rail` is the desktop's: the groups become a
    // column of buttons beside the list (`layerPanelRail.js`), so the headers
    // stop being buttons and no group is ever collapsed. See `setPanelLayout`.
    this._panelLayout = 'accordion';
    // Told after every paint of the panel, so the rail can re-apply which
    // group is showing after a rebuild and re-count its badges after a refresh.
    this._panelPaintListeners = new Set();
    // Set by the rail: how to bring one row into view (`revealPanelRow`).
    this._panelRevealHandler = null;
    this._allowQaRegistration = allowQaRegistration === true;
    this._qaLayerIds = new Set();
    // Plugged datasets: registered AFTER the seal, by the dataset box, and
    // tracked apart so they can be unplugged without touching the sealed set.
    this._datasetLayerIds = new Set();
    // Layers this deployment may not show (`withholdLayers`): registered like
    // every other, so share tokens and the taxonomy still resolve, but with no
    // row or chip, and refused if anything asks to switch them on.
    this._withheldLayerIds = new Set();
    // Why each one is withheld: a licence, or the app setting it aside.
    this._withheldReasons = new Map();
    // WHERE THE CAMERA IS, for the controls that have a territory.
    //
    // Pushed in by the shell (`setCoverageView`) rather than read off a viewer
    // here: resolving a camera rectangle means `viewGate.js`, which means
    // Cesium, and this module has no Cesium import and is unit-tested without
    // one. The shell already holds the viewer and already knows when the camera
    // has settled, so it is the right side of the seam to compute this on.
    this._coverageView = null;
    this._coverageSignature = null;
    // Set by the shell when it has a surface that can brief a reader before a
    // territorial layer is switched on. Absent — every unit test, every headless
    // harness — the chip simply toggles, which is what it did before.
    this._coverageBriefingHandler = null;
    // The SITUATION the reader closed the zoom card on — the set of layers that
    // were waiting, not a boolean. Closing it while the grid waits keeps it
    // closed for that; a different set waiting later is different news.
    // See `src/zoomPrompt.js`.
    this._zoomPromptDismissedSignature = '';
    // Finished flights. Only used to re-key the card so a FAILED one releases
    // its own button — a flight that changed nothing else would otherwise leave
    // a disabled button on screen. See `zoomPromptModel`.
    this._zoomPromptFlightEpoch = 0;
    // The situation a flight is under way FOR. The card leaves on the press
    // rather than on the layer's next verdict — the press IS the answer to its
    // question — and this is what keeps the scheduled re-reads from bringing it
    // back mid-flight. Released when the flight settles, so a flight that did
    // not reach the gate brings the card straight back.
    this._zoomPromptFlyingSignature = '';
  }

  /**
   * Repaint the panel rows and the on-map key, now.
   *
   * The public door onto `_refreshTogglePanel`, for the one caller that is
   * neither a toggle nor a tick: a layer whose DRAW changed without its data
   * changing. An address layer crossing its altitude ceiling empties the scene
   * in a frame, and its next scheduled repaint is its update interval away —
   * five minutes for Géorisques. Until this existed the key went on describing
   * a scene with nothing in it for all five.
   *
   * Kept as a method rather than exposing the private one so the shell has a
   * name to call that says what it wants (a repaint) instead of naming the
   * panel it happens to live in.
   *
   * @returns {boolean} Whether the panel actually painted — false while the
   *   document is hidden, which defers to the visibilitychange pass.
   */
  refreshControls() {
    return this._refreshTogglePanel();
  }

  /**
   * Choose how the panel draws its groups: `accordion` or `rail`.
   *
   * THE RAIL DRAWS EVERY GROUP, AND SHOWS ONE. The rows are built exactly as
   * the accordion builds them — every lookup by `[data-layer-id]` (the voice
   * surface, the phone badges, the refresh pass) keeps finding them — and the
   * rail decides with a class which group the list shows. What changes here is
   * the header: a heading, not a button, and never collapsed. A group the
   * visitor once closed on the accordion would otherwise open on the rail as
   * an empty list, with nothing left on screen to reopen it.
   *
   * @param {'accordion'|'rail'} layout
   * @returns {void}
   */
  setPanelLayout(layout) {
    const next = layout === 'rail' ? 'rail' : 'accordion';
    if (next === this._panelLayout) return;
    this._panelLayout = next;
    this._renderToggles();
  }

  /**
   * Be told after each paint of the panel.
   *
   * `rebuilt: true` when `_renderToggles` threw the rows away and drew new ones
   * (registration, seal, a dataset plugged, a layout change); `false` after the
   * ordinary refresh pass, which only rewrites rows in place.
   *
   * @param {function({rebuilt: boolean}): void} callback
   * @returns {function(): void} Unsubscribe.
   */
  subscribePanelPaint(callback) {
    if (typeof callback !== 'function') return () => {};
    this._panelPaintListeners.add(callback);
    return () => this._panelPaintListeners.delete(callback);
  }

  /** @param {boolean} rebuilt @returns {void} */
  _notifyPanelPaint(rebuilt) {
    for (const callback of this._panelPaintListeners) {
      try {
        callback({ rebuilt });
      } catch (error) {
        console.warn('[Data] panel paint listener error:', error);
      }
    }
  }

  /**
   * The panel's groups as the rail reads them: one entry per group that has a
   * row, in panel order, with how many of its rows are lit.
   *
   * Lit is `_rowEnabled` — the definition the active strip uses — so a badge
   * on the rail and the strip above the list can never disagree.
   *
   * @returns {Array<{id: string, label: string, shortLabel: string, icon: string,
   *   glyph: ?string, total: number, active: number, layerIds: string[]}>}
   */
  getPanelGroups() {
    if (!this._registrationCategories) return [];
    return this._groupedPanelLayers()
      .filter((group) => group.layers.length > 0)
      .map((group) => ({
        id: group.id,
        label: group.label,
        shortLabel: group.shortLabel || group.label,
        icon: group.icon,
        glyph: group.glyph || null,
        total: group.layers.length,
        active: group.layers.filter((layer) => this._rowEnabled(layer.id)).length,
        layerIds: group.layers.map((layer) => layer.id),
      }));
  }

  /**
   * Install how one row is brought into view. The rail sets it: a row can sit
   * in a group the list is not showing.
   * @param {?function(string): boolean} handler Receives the ROW's layer id.
   * @returns {void}
   */
  setPanelRevealHandler(handler) {
    this._panelRevealHandler = typeof handler === 'function' ? handler : null;
  }

  /**
   * Make a layer's row visible in the panel, for a caller about to scroll to
   * it (the voice surface). A fused layer resolves to the row it lives on.
   *
   * @param {string} layerId Registered layer id.
   * @returns {?string} The row's layer id, or null when the layer has none.
   */
  revealPanelRow(layerId) {
    if (!this.layers.has(layerId)) return null;
    const rowId = this._registrationTaxonomy?.get(layerId)?.fusedInto || layerId;
    try {
      this._panelRevealHandler?.(rowId);
    } catch (error) {
      console.warn('[Data] panel reveal error:', error);
    }
    return rowId;
  }

  register(layerModule) {
    if (this._registrationsFinalized) {
      throw new Error('Data-layer registrations are finalized');
    }
    this._registerLayer(layerModule);
  }

  /** Register a synthetic layer after sealing in an explicitly dev-enabled manager. */
  registerForQa(layerModule) {
    if (!this._allowQaRegistration || !this._registrationsFinalized) {
      throw new Error('QA layer registration is not authorized');
    }
    this._registerLayer(layerModule);
    this._qaLayerIds.add(layerModule.id);
    return layerModule.id;
  }

  /** Destroy a layer previously registered through the dev QA seam. */
  async unregisterForQa(layerId) {
    if (!this._allowQaRegistration || !this._qaLayerIds.has(layerId)) return false;
    const destroyed = await this.destroyLayer(layerId);
    if (destroyed) this._qaLayerIds.delete(layerId);
    return destroyed;
  }

  /**
   * Register a plugged dataset once the production registry is sealed.
   *
   * The seal exists so a CORE layer cannot reach the panel without a share
   * token and a taxonomy row — both boot-validated tables. A plugged dataset
   * is the other case by design: it comes from a manifest, not from code, it
   * carries no share token (see `datasetStore.js` for why), and its taxonomy
   * row is derived from the manifest. So it lands after the seal, through
   * this door and no other, and the panel groups it under the category the
   * manifest names — which must be one the manager was sealed with, because
   * a row in a group that does not exist is a row nobody sees.
   *
   * A dataset MAY also arrive as a chip on an existing row rather than as a row
   * of its own — `taxonomyEntry.fusedInto` names the host and `.companion`
   * carries the chip. That half cannot live in `layerFusions.js`: that table is
   * validated at import against the sealed core layer set, and a plugged
   * dataset is not in it and never will be. So the splice happens here, at the
   * one moment both sides are known, and it is REVERSIBLE — `unregisterDataset`
   * takes the chip back off the host row.
   *
   * @param {object} layerModule The layer, same contract as `register()`.
   * @param {object} taxonomyEntry `{id, category, label, kind, coverage, auth, cadence, scopeChip}`.
   * @returns {string} The registered layer id.
   */
  registerDataset(layerModule, taxonomyEntry) {
    if (!this._registrationsFinalized) {
      throw new Error('Dataset layers register after the production registry is sealed');
    }
    if (!taxonomyEntry || taxonomyEntry.id !== layerModule?.id || !taxonomyEntry.category) {
      throw new Error('Dataset taxonomy entry is incomplete');
    }
    if (this._registrationCategories
      && !this._registrationCategories.some((category) => category.id === taxonomyEntry.category)) {
      throw new Error(`Unknown dataset category: ${taxonomyEntry.category}`);
    }
    // Checked BEFORE the layer is registered, so a manifest naming a host that
    // does not exist fails loudly instead of landing as an invisible layer:
    // `fusedInto` keeps it off the panel, and with no host row to carry its
    // chip there would be no control for it anywhere.
    if (taxonomyEntry.fusedInto) this._assertFusionHost(taxonomyEntry);
    this._registerLayer(layerModule);
    this._datasetLayerIds.add(layerModule.id);
    if (this._registrationTaxonomy) {
      this._registrationTaxonomy.set(layerModule.id, Object.freeze({ ...taxonomyEntry }));
      if (taxonomyEntry.fusedInto && taxonomyEntry.companion) {
        this._spliceCompanion(taxonomyEntry.fusedInto, taxonomyEntry.companion);
      }
    }
    this._renderToggles();
    return layerModule.id;
  }

  /** Destroy and forget a plugged dataset. False when the id is not one, or teardown was refused. */
  async unregisterDataset(layerId) {
    if (!this._datasetLayerIds.has(layerId)) return false;
    const entry = this._registrationTaxonomy?.get(layerId);
    const destroyed = await this.destroyLayer(layerId);
    if (destroyed) {
      this._registrationTaxonomy?.delete(layerId);
      if (entry?.fusedInto) this._unspliceCompanion(entry.fusedInto, layerId);
      this._renderToggles();
    }
    return destroyed;
  }

  /**
   * Refuse a fused dataset whose host cannot carry it.
   *
   * Two ways that happens, and they fail for the same reason: the chip would
   * have nowhere to be drawn. An unknown host has no row at all, and a host
   * that is ITSELF a companion is a chip on somebody else's row — nesting a
   * strip inside a strip is not a thing the panel can draw, and silently
   * promoting the dataset to the grandparent row would file it under a subject
   * the manifest never named.
   */
  _assertFusionHost(taxonomyEntry) {
    const host = this._registrationTaxonomy?.get(taxonomyEntry.fusedInto);
    if (!host) {
      throw new Error(`Unknown fusion host for dataset ${taxonomyEntry.id}: ${taxonomyEntry.fusedInto}`);
    }
    if (host.fusedInto) {
      throw new Error(`Fusion host ${taxonomyEntry.fusedInto} is itself a companion`);
    }
    if (!taxonomyEntry.companion?.chip) {
      throw new Error(`Fused dataset ${taxonomyEntry.id} carries no chip label`);
    }
  }

  /** Add one companion to a host row's strip, keeping the order it arrived in. */
  _spliceCompanion(hostId, companion) {
    const host = this._registrationTaxonomy?.get(hostId);
    if (!host) return;
    const companions = Array.isArray(host.companions) ? host.companions : [];
    if (companions.some((entry) => entry?.id === companion.id)) return;
    this._registrationTaxonomy.set(hostId, Object.freeze({
      ...host,
      companions: Object.freeze([...companions, Object.freeze({ ...companion })]),
    }));
  }

  /** Take one companion back off a host row's strip. */
  _unspliceCompanion(hostId, companionId) {
    const host = this._registrationTaxonomy?.get(hostId);
    if (!Array.isArray(host?.companions)) return;
    const companions = host.companions.filter((entry) => entry?.id !== companionId);
    if (companions.length === host.companions.length) return;
    this._registrationTaxonomy.set(hostId, Object.freeze({
      ...host,
      // Back to null rather than to an empty array, so a host that never had a
      // strip is indistinguishable from one whose only chip has left — which is
      // what every reader of this field already assumes.
      companions: companions.length ? Object.freeze(companions) : null,
    }));
  }

  /** Whether a layer id was registered through `registerDataset()`. */
  isDatasetLayer(layerId) {
    return this._datasetLayerIds.has(layerId);
  }

  /**
   * Take layers this deployment may not show off the panel, for the session.
   *
   * THE CASE. A commercial host (GEV_NONCOMMERCIAL_SOURCES=off —
   * src/nonCommercialSources.js) does not serve the TeleGeography cable map,
   * which is licensed for non-commercial use only; its server refuses the
   * files. A row or chip for it would be a control that can only fail, so the
   * layer is treated the way the panel already treats a key-gated layer that
   * never registered: not offered. The chip leaves its fused row, a
   * standalone row would leave its group, and `getAll()` reports it with
   * `showInTogglePanel: false`, which is also what the voice layer list reads.
   *
   * It stays REGISTERED, so a share link that names it still parses and the
   * taxonomy still validates; any request to switch it on — a share link,
   * a scene, the voice agent, a fused row's followers — is refused by
   * `_visibilityBlockReason` with `withheldLayerReason`. One already on (a
   * share link restored before the deployment said anything) is switched off.
   *
   * THE SECOND CASE: a layer the app itself has set aside (`reason:
   * 'paused'`), its code kept — « Fiche implantation » since 2026-09-24. Same
   * treatment, and a refusal that says so instead of blaming a licence.
   *
   * @param {Iterable<string>} layerIds
   * @param {{reason?: 'licence'|'paused'}} [options]
   * @returns {string[]} The ids newly withheld.
   */
  withholdLayers(layerIds, { reason = 'licence' } = {}) {
    const added = [];
    for (const id of layerIds || []) {
      if (typeof id !== 'string' || !this.layers.has(id) || this._withheldLayerIds.has(id)) continue;
      this._withheldLayerIds.add(id);
      this._withheldReasons.set(id, reason === 'paused' ? 'paused' : 'licence');
      added.push(id);
    }
    if (!added.length) return added;
    for (const id of added) {
      if (this.isEffectivelyEnabled(id)) {
        this.setEnabled(id, false, { origin: 'programmatic' }).catch((error) => {
          console.warn(`[Data] ${id} could not be switched off when withheld:`, error);
        });
      }
    }
    this._renderToggles();
    return added;
  }

  /** Whether `withholdLayers` took this layer off the panel. */
  isLayerWithheld(layerId) {
    return this._withheldLayerIds.has(layerId);
  }

  /**
   * The one line a reader sees when something asks for a withheld layer, in
   * the page's language; null for a layer that is not withheld.
   * @param {string} layerId
   * @returns {?string}
   */
  withheldLayerReason(layerId) {
    if (!this._withheldLayerIds.has(layerId)) return null;
    const entry = this.layers.get(layerId);
    const name = this._registrationTaxonomy?.get(layerId)?.label || entry?.module?.name || layerId;
    return this._withheldReasons.get(layerId) === 'paused' ? messages().paused(name) : messages().withheld(name);
  }

  _registerLayer(layerModule) {
    if (!layerModule || typeof layerModule.id !== 'string' || !layerModule.id) {
      throw new Error('Data layer must provide a stable id');
    }
    if (this.layers.has(layerModule.id)) {
      throw new Error(`Duplicate data-layer id: ${layerModule.id}`);
    }
    this.layers.set(layerModule.id, {
      module: layerModule,
      enabled: false,
      initialized: false,
      intervalId: null,
      // Periodic data refreshes are manager-owned work, independent from the
      // authoritative enable/disable lifecycle above. Every registered layer
      // receives the same normalized presentation contract even when its own
      // getStats() omits loading fields.
      refreshing: false,
      refreshEpoch: 0,
      managerRefreshError: null,
      // `enabled` is authoritative settled visibility. Awaited lifecycle work
      // is reported separately so callers never mistake activation for ON or
      // teardown for OFF before the transaction settles.
      lifecycleState: 'disabled',
      // A lifecycle rejection can leave the module's real state unknowable.
      // Keep the conservative public state, but do not let setEnabled() treat
      // that state as settled until the requested lifecycle is reconciled.
      lifecycleUncertain: false,
      // Absolute setEnabled() calls own a monotonic intent lane separate from
      // relative toggle() calls. A newer request can abort lifecycle work that
      // is already inside this entry's serialized queue, while the epoch keeps
      // older queued requests from starting after they have been superseded.
      visibilityIntentEpoch: 0,
      visibilityIntentEnabled: false,
      visibilityIntentOrigin: 'programmatic',
      activeVisibilityIntent: null,
      latestQueuedAbsoluteIntent: null,
      pendingVisibilityAdoptionEpoch: 0,
      // Exact absolute-intent completions are retained in a small bounded map.
      // Context transactions use these records to adopt a named successor
      // without guessing from mutable lifecycle state during listener re-entry.
      visibilityIntentRecords: new Map(),
      visibilityIntentFailures: new Map(),
      paramsIntentEpoch: 0,
      paramsIntentOrigin: 'programmatic',
      // Teardown owns the layer from its synchronous entry boundary. New
      // visibility work is refused while destroy drains and cleans up earlier
      // intents, so no request can publish settled state into a dying entry.
      destroying: false,
      // Clear All reserves its complete target set synchronously before any
      // per-layer teardown begins. A later absolute request supersedes this
      // reservation by advancing visibilityIntentEpoch.
      clearVisibilityReservation: null,
      // Promise chain that serializes toggle() calls for THIS entry. Without it
      // a second toggle during the awaited init()/first-update() of the first
      // interleaves: the disable branch runs while enable is mid-flight, the
      // interval is armed after the user already turned the layer off, and a
      // subsequent enable arms a SECOND interval → 2× poll → OpenSky 429 (M1).
      toggleChain: Promise.resolve(),
    });
  }

  /**
   * Seal registration and prove each production layer has one share disposition.
   *
   * The optional taxonomy is validated by the SAME rule as the dispositions
   * above — exact coverage, both directions — so a layer that reaches this
   * method without a category fails the boot rather than rendering ungrouped.
   * It stays OPTIONAL because the manager is deliberately given its registries
   * rather than importing them, and the QA/unit managers seal partial sets that
   * have no taxonomy of their own.
   *
   * `categories` is the ordered group list the panel draws. It is separate from
   * the taxonomy because it answers a different question — the taxonomy says
   * which group a layer belongs to, this says which groups exist and in what
   * order — and because supplying it is what switches the panel from the flat
   * list to the grouped one. Passing it without a taxonomy is a programming
   * error: there would be nothing to put in the groups.
   * @param {ReadonlyArray<object>} serializationRegistry Share dispositions.
   * @param {ReadonlyArray<object>|null} [taxonomy] Category + facet table.
   * @param {ReadonlyArray<object>|null} [categories] Ordered group list.
   * @returns {true} When sealed.
   */
  finalizeRegistrations(serializationRegistry, taxonomy = null, categories = null) {
    if (this._registrationsFinalized) throw new Error('Data-layer registrations are already finalized');
    if (!Array.isArray(serializationRegistry)) throw new Error('Layer serialization registry must be an array');
    const dispositions = new Map();
    for (const entry of serializationRegistry) {
      if (!entry?.id || !entry?.disposition) throw new Error('Layer serialization disposition is incomplete');
      if (dispositions.has(entry.id)) throw new Error(`Duplicate layer serialization disposition: ${entry.id}`);
      if (!VALID_LAYER_SERIALIZATION_DISPOSITIONS.has(entry.disposition)) {
        throw new Error(`Invalid layer serialization disposition: ${entry.id}`);
      }
      dispositions.set(entry.id, entry.disposition);
    }
    const registeredIds = [...this.layers.keys()];
    const missing = registeredIds.filter((id) => !dispositions.has(id));
    const extra = [...dispositions.keys()].filter((id) => !this.layers.has(id));
    if (missing.length || extra.length) {
      throw new Error(`Layer serialization registry mismatch (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'})`);
    }
    if (taxonomy !== null) {
      if (!Array.isArray(taxonomy)) throw new Error('Layer taxonomy must be an array');
      const entries = new Map();
      for (const entry of taxonomy) {
        if (!entry?.id || !entry?.category) throw new Error('Layer taxonomy entry is incomplete');
        if (entries.has(entry.id)) throw new Error(`Duplicate layer taxonomy id: ${entry.id}`);
        entries.set(entry.id, entry);
      }
      const uncategorized = registeredIds.filter((id) => !entries.has(id));
      const unknown = [...entries.keys()].filter((id) => !this.layers.has(id));
      if (uncategorized.length || unknown.length) {
        throw new Error(`Layer taxonomy mismatch (uncategorized: ${uncategorized.join(', ') || 'none'}; unknown: ${unknown.join(', ') || 'none'})`);
      }
      this._registrationTaxonomy = entries;
    }
    if (categories !== null) {
      if (!Array.isArray(categories) || categories.length === 0) {
        throw new Error('Layer categories must be a non-empty array');
      }
      if (this._registrationTaxonomy === null) {
        throw new Error('Layer categories require a taxonomy');
      }
      const categoryIds = new Set();
      for (const category of categories) {
        if (!category?.id || !category?.label) throw new Error('Layer category is incomplete');
        if (categoryIds.has(category.id)) throw new Error(`Duplicate layer category: ${category.id}`);
        categoryIds.add(category.id);
      }
      // Every categorized layer must land in a group that exists, or the panel
      // would silently drop its row — the one failure mode a grouped renderer
      // has that a flat list does not.
      const orphaned = [...this._registrationTaxonomy.values()]
        .filter((entry) => !categoryIds.has(entry.category))
        .map((entry) => entry.id);
      if (orphaned.length) {
        throw new Error(`Layer categories missing groups for: ${orphaned.join(', ')}`);
      }
      this._registrationCategories = categories;
    }
    this._registrationDispositions = dispositions;
    this._registrationsFinalized = true;
    return true;
  }

  get registrationsFinalized() {
    return this._registrationsFinalized;
  }

  _moduleStats(entry) {
    if (!entry?.initialized || typeof entry.module?.getStats !== 'function') {
      return { count: 0, lastUpdate: null };
    }
    try {
      const stats = entry.module.getStats();
      return stats && typeof stats === 'object' ? stats : { count: 0, lastUpdate: null };
    } catch (error) {
      console.warn(`[Data] ${entry.module.id} getStats error:`, error);
      return { count: 0, lastUpdate: null, error };
    }
  }

  _normalizedStats(entry) {
    const moduleStats = this._moduleStats(entry);
    const lifecycleLoading = entry.lifecycleState === 'enabling' || entry.lifecycleState === 'disabling';
    return {
      count: 0,
      lastUpdate: null,
      ...moduleStats,
      loading: lifecycleLoading || moduleStats.loading === true,
      refreshing: entry.refreshing || moduleStats.refreshing === true,
      managerRefreshError: entry.managerRefreshError,
    };
  }

  _invalidateRefresh(layerId, entry, reason = 'invalidated') {
    const wasRefreshing = entry.refreshing;
    const refreshEpoch = entry.refreshEpoch;
    entry.refreshEpoch += 1;
    entry.refreshing = false;
    if (wasRefreshing) {
      this._refreshTogglePanel();
      this._notifyListeners({
        type: 'refresh-cancelled',
        layerId,
        enabled: entry.enabled,
        refreshEpoch,
        reason,
      });
    }
  }

  async _runPeriodicUpdate(layerId, entry, { signal = null } = {}) {
    if (
      !entry.enabled
      || entry.lifecycleState !== 'enabled'
      || entry.destroying
      || entry.refreshing
      || signal?.aborted
    ) return false;
    const refreshEpoch = ++entry.refreshEpoch;
    entry.refreshing = true;
    this._refreshTogglePanel();
    this._notifyListeners({
      type: 'refresh-transition',
      layerId,
      enabled: true,
      refreshEpoch,
    });

    let result;
    let failure = null;
    try {
      result = await entry.module.update(this.viewer, { signal });
      // Poll-tick entity refreshes don't auto-render in idle mode. Fires on
      // any non-throwing update — a rejected/partial refresh may still have
      // mutated scene state. (perf wave 2; moved into _runPeriodicUpdate
      // when main normalized the update loop behind _armUpdateLoop)
      governorRequestRender(`layer-tick:${layerId}`);
      // A poll tick can REPLACE what a layer exposes as detectable. Detection
      // pulls that set per paint but re-solves on a private throttle, so the one
      // frame requested above could be spent on a paint that declines to
      // re-solve — leaving the previous contact labelled and the new one not,
      // with nothing left to ask for another frame. (perf wave 2 follow-up)
      markDetectionSourcesChanged(`layer-tick:${layerId}`);
      if (result === false) failure = lifecycleRejectedError(layerId, 'refresh');
      if (!failure) failure = refreshFailureFromStats(this._moduleStats(entry), entry.module.name || layerId);
    } catch (error) {
      failure = error;
    }

    if (signal?.aborted) {
      if (
        this.layers.get(layerId) === entry
        && !entry.destroying
        && entry.enabled
        && entry.refreshEpoch === refreshEpoch
      ) {
        entry.refreshing = false;
        entry.managerRefreshError = null;
        this._refreshTogglePanel();
        this._notifyListeners({
          type: 'refresh-cancelled',
          layerId,
          enabled: true,
          refreshEpoch,
        });
      }
      return false;
    }

    if (
      this.layers.get(layerId) !== entry
      || entry.destroying
      || !entry.enabled
      || entry.refreshEpoch !== refreshEpoch
    ) {
      return false;
    }

    entry.refreshing = false;
    entry.managerRefreshError = failure ? String(failure.message || failure) : null;
    this._refreshTogglePanel();
    if (failure) {
      console.warn(`[Data] ${layerId} refresh error:`, failure);
      this._notifyListeners({
        type: 'refresh-failed',
        layerId,
        enabled: true,
        refreshEpoch,
        phase: 'refresh',
        error: failure,
      });
      return false;
    }
    this._notifyListeners({
      type: 'refresh',
      layerId,
      enabled: true,
      refreshEpoch,
    });
    return result !== false;
  }

  /**
   * Request one fresh update for an already-enabled layer. If the periodic
   * loop currently owns a refresh, wait for it to settle and then run a new
   * update so viewport-dependent callers do not reuse work started for the
   * prior camera location.
   * @param {string} layerId Registered layer id.
   * @param {object} [options] Refresh authority.
   * @param {AbortSignal|null} [options.signal] Caller cancellation authority.
   * @returns {Promise<boolean>} True only when the requested fresh update settles successfully.
   */
  async refreshLayer(layerId, { signal = null } = {}) {
    const entry = this.layers.get(layerId);
    if (
      !entry
      || !entry.enabled
      || entry.lifecycleState !== 'enabled'
      || entry.destroying
      || signal?.aborted
    ) return false;

    if (entry.refreshing) {
      const settled = await new Promise((resolve) => {
        let done = false;
        const finish = (value) => {
          if (done) return;
          done = true;
          unsubscribe();
          signal?.removeEventListener?.('abort', onAbort);
          resolve(value);
        };
        const onAbort = () => finish(false);
        const unsubscribe = this.subscribe((change) => {
          if (
            change?.layerId === layerId
            && ['refresh', 'refresh-failed', 'refresh-cancelled'].includes(change.type)
          ) {
            finish(true);
          }
        });
        signal?.addEventListener?.('abort', onAbort, { once: true });
        queueMicrotask(() => {
          if (!entry.refreshing) finish(true);
        });
      });
      if (
        !settled
        || signal?.aborted
        || this.layers.get(layerId) !== entry
        || !entry.enabled
        || entry.lifecycleState !== 'enabled'
        || entry.destroying
      ) return false;
    }

    return this._runPeriodicUpdate(layerId, entry, { signal });
  }

  /**
   * Refresh one enabled tracked layer at the destination, then let that layer
   * decide whether the requested ID was present in an authoritative snapshot.
   * Lifecycle success alone is deliberately insufficient for this decision.
   */
  async resolveLayerTrackingTarget(layerId, targetId, {
    signal = null,
    origin = 'share-restore',
  } = {}) {
    const entry = this.layers.get(layerId);
    const base = {
      layerId,
      targetId,
      origin,
      refreshSucceeded: false,
    };
    if (!entry || !entry.enabled || entry.destroying) {
      return { ...base, status: 'unavailable', reason: 'layer-unavailable' };
    }
    if (typeof entry.module?.resolveTrackingRestoreTarget !== 'function') {
      return { ...base, status: 'unsupported', reason: 'tracking-restore-unsupported' };
    }
    if (signal?.aborted) {
      return { ...base, status: 'cancelled', reason: String(signal.reason || 'aborted') };
    }

    const refreshSucceeded = await this.refreshLayer(layerId, { signal });
    if (signal?.aborted) {
      return {
        ...base,
        refreshSucceeded,
        status: 'cancelled',
        reason: String(signal.reason || 'aborted'),
      };
    }
    if (this.layers.get(layerId) !== entry || entry.destroying || !entry.enabled) {
      return {
        ...base,
        refreshSucceeded,
        status: 'destroyed',
        reason: 'layer-destroyed',
      };
    }

    try {
      const resolution = await entry.module.resolveTrackingRestoreTarget(targetId, {
        signal,
        origin,
        refreshSucceeded,
      });
      if (signal?.aborted) {
        return {
          ...base,
          refreshSucceeded,
          status: 'cancelled',
          reason: String(signal.reason || 'aborted'),
        };
      }
      const status = [
        'found', 'missing', 'source-unavailable', 'cancelled', 'superseded', 'destroyed',
      ].includes(resolution?.status)
        ? resolution.status
        : 'source-unavailable';
      return { ...base, refreshSucceeded, ...resolution, status };
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        return {
          ...base,
          refreshSucceeded,
          status: 'cancelled',
          reason: String(signal?.reason || error?.message || 'aborted'),
          errorClass: 'AbortError',
        };
      }
      return {
        ...base,
        refreshSucceeded,
        status: 'source-unavailable',
        reason: String(error?.message || error),
        errorClass: error?.name || 'Error',
      };
    }
  }

  _armUpdateLoop(layerId, entry) {
    const configuredRefreshInterval = Number(entry.module.refreshInterval);
    const updateInterval = Number(entry.module.updateInterval);
    const refreshInterval = configuredRefreshInterval > 0
      ? configuredRefreshInterval
      : (updateInterval > 0 ? updateInterval : 0);
    if (refreshInterval > 0) {
      entry.intervalId = setInterval(() => {
        void this._runPeriodicUpdate(layerId, entry);
      }, refreshInterval);
    } else if (updateInterval === 0) {
      entry.intervalId = setInterval(() => {
        if (!entry.enabled) return;
        this._refreshTogglePanel();
      }, entry.module.statsRefreshInterval || 1000);
    }
  }

  toggle(layerId, { origin = 'programmatic', notificationToken = null } = {}) {
    const entry = this.layers.get(layerId);
    if (!entry || entry.destroying) return Promise.resolve(false);
    // A relative user action still needs the same revocable authority as an
    // absolute request. Invert the effective (latest-intent) state now, then
    // let the absolute-intent lane serialize and cancel obsolete lifecycle
    // work. This also makes two rapid toggles deterministically mean ON, OFF.
    return this._setEnabledWithIntent(layerId, !this.isEffectivelyEnabled(layerId), {
      origin,
      notificationToken,
      notifyWillChangeBeforeEffective: true,
    }).promise;
  }

  _enqueueToggle(entry, operation) {
    const next = entry.toggleChain
      .catch(() => {})
      .then(operation);
    entry.toggleChain = next;
    return next;
  }

  _setLifecycleTransition(entry, requestedChange, lifecycleState) {
    entry.lifecycleState = lifecycleState;
    this._syncModuleLifecyclePresentation(entry);
    this._refreshTogglePanel();
    this._notifyListeners({
      ...requestedChange,
      type: 'visibility-transition',
      lifecycleState,
      settledEnabled: entry.enabled,
    });
  }

  _settleLifecycle(entry) {
    entry.lifecycleState = entry.enabled ? 'enabled' : 'disabled';
    this._syncModuleLifecyclePresentation(entry);
  }

  _syncModuleLifecyclePresentation(entry) {
    if (typeof entry.module.setLifecyclePresentation !== 'function') return;
    try {
      entry.module.setLifecyclePresentation({
        lifecycleState: entry.lifecycleState,
        enabled: entry.enabled,
        uncertain: entry.lifecycleUncertain,
      });
    } catch (error) {
      console.warn(`[Data] ${entry.module.id} lifecycle presentation error:`, error);
    }
  }

  _visibilityCancellationMetadata(entry, intentEpoch, signal, phase, resourceAbort = false) {
    const hasSuccessor = Number.isInteger(intentEpoch) && entry.visibilityIntentEpoch > intentEpoch;
    const metadata = {
      ...(Number.isInteger(intentEpoch) ? { intentEpoch } : {}),
      phase,
      cancellationReason: resourceAbort
        ? 'resource-abort'
        : (hasSuccessor || signal?.reason === SUPERSEDED_VISIBILITY_INTENT
          ? 'superseded'
          : 'caller-abort'),
      ...(hasSuccessor ? {
        successorIntentEpoch: entry.visibilityIntentEpoch,
        successorEnabled: entry.visibilityIntentEnabled,
        successorOrigin: entry.visibilityIntentOrigin,
      } : {}),
    };
    const record = entry.visibilityIntentRecords.get(intentEpoch);
    if (record) Object.assign(record, metadata);
    return metadata;
  }

  _setVisibilityIntentPhase(entry, intentEpoch, phase) {
    if (!Number.isInteger(intentEpoch)) return;
    const record = entry.visibilityIntentRecords.get(intentEpoch);
    if (record) record.phase = phase;
  }

  async _doToggle(entry, layerId, origin, {
    signal = null,
    targetEnabled = !entry.enabled,
    notificationToken = null,
    intentEpoch = null,
    suppressWillChangeNotification = false,
    beforeEnableParams = null,
  } = {}) {
    const desiredState = Boolean(targetEnabled);
    const recordVisibilityFailure = (phase, error) => {
      if (!Number.isInteger(intentEpoch)) return;
      entry.visibilityIntentFailures.set(intentEpoch, {
        phase,
        error: error || lifecycleRejectedError(layerId, phase),
      });
    };
    const isSuperseded = () => (
      intentEpoch !== null && intentEpoch !== entry.visibilityIntentEpoch
    );
    const settleLifecycle = () => {
      if (!isSuperseded()) {
        entry.pendingVisibilityAdoptionEpoch = 0;
        this._settleLifecycle(entry);
        // setLifecyclePresentation() is synchronous and may notify a
        // subscriber that immediately issues a newer absolute request. Re-read
        // the epoch after that callback boundary before treating settlement as
        // owned by this transaction.
        if (!isSuperseded()) return true;
      }
      // Cleanup belongs to the obsolete transaction, so retain the actual
      // conservative state but keep presentation transitional/hidden. The
      // latest queued absolute request will reconcile or adopt it and alone
      // publish settled visibility under its own origin.
      entry.lifecycleState = entry.visibilityIntentEnabled ? 'enabling' : 'disabling';
      entry.pendingVisibilityAdoptionEpoch = entry.visibilityIntentEpoch;
      this._syncModuleLifecyclePresentation(entry);
      return false;
    };
    const requestedChange = {
      type: 'visibility-will-change',
      layerId,
      enabled: desiredState,
      origin,
      ...(Number.isInteger(intentEpoch) ? { intentEpoch } : {}),
      ...(notificationToken ? { notificationToken } : {}),
    };
    if (signal?.aborted) return false;
    if (!suppressWillChangeNotification) this._notifyListeners(requestedChange);
    const blockReason = await this._visibilityBlockReason(requestedChange);
    if (signal?.aborted) {
      this._notifyListeners({
        ...requestedChange,
        type: 'visibility-cancelled',
        ...this._visibilityCancellationMetadata(entry, intentEpoch, signal, 'guard'),
      });
      return false;
    }
    if (blockReason) {
      this._refreshTogglePanel();
      this._notifyListeners({
        ...requestedChange,
        type: 'visibility-blocked',
        reason: blockReason,
      });
      return false;
    }
    this._setLifecycleTransition(
      entry,
      requestedChange,
      desiredState ? 'enabling' : 'disabling',
    );
    if (!desiredState) {
      // Disable
      this._invalidateRefresh(layerId, entry, 'layer-disabled');
      const finishCancelledDisable = async (phase = 'disable', resourceAbort = false) => {
        // The module may already have completed its disable work, so compensate
        // inside this serialized manager transaction. Restore ON only after a
        // successful enable; otherwise remain truthfully OFF and let the next
        // setEnabled(true) perform real lifecycle work.
        let compensated = false;
        let compensationError = null;
        try {
          compensated = await entry.module.enable(this.viewer) !== false;
          if (!compensated) {
            compensationError = lifecycleRejectedError(layerId, 'cancel-disable-compensation');
          }
        } catch (error) {
          compensationError = error;
          console.warn(`[Data] ${layerId} cancelled-disable cleanup error:`, error);
        }
        let cleanupConfirmed = false;
        if (!compensated) {
          try {
            cleanupConfirmed = await entry.module.disable(this.viewer) !== false;
          } catch (error) {
            console.warn(`[Data] ${layerId} cancelled-disable final cleanup error:`, error);
          }
        }
        // A failed enable may have partially activated the module. Only record
        // OFF when a subsequent disable positively confirms cleanup; otherwise
        // retain ON as the conservative authoritative state.
        entry.enabled = compensated || !cleanupConfirmed;
        entry.lifecycleUncertain = !compensated && !cleanupConfirmed;
        settleLifecycle();
        if (!entry.enabled && entry.intervalId) {
          clearInterval(entry.intervalId);
          entry.intervalId = null;
        }
        this._refreshTogglePanel();
        if (!compensated) {
          recordVisibilityFailure(
            'cancel-disable-compensation',
            compensationError || lifecycleRejectedError(layerId, 'cancel-disable-compensation'),
          );
        }
        this._notifyListeners({
          ...requestedChange,
          type: compensated ? 'visibility-cancelled' : 'visibility-failed',
          ...(compensated
            ? this._visibilityCancellationMetadata(entry, intentEpoch, signal, phase, resourceAbort)
            : {}),
          ...(compensated ? {} : {
            phase: 'cancel-disable-compensation',
            error: compensationError,
          }),
        });
        return false;
      };
      try {
        const disabled = await entry.module.disable(this.viewer, { signal });
        if (disabled === false) throw lifecycleRejectedError(layerId, 'disable');
      } catch (e) {
        if (signal?.aborted || isAbortError(e)) {
          return finishCancelledDisable('disable', isAbortError(e) && !signal?.aborted);
        }
        // Fail closed: the module may still be polling or rendering, so keep
        // the manager's authoritative state enabled and preserve its interval.
        entry.enabled = true;
        entry.lifecycleUncertain = true;
        settleLifecycle();
        console.warn(`[Data] ${layerId} disable error:`, e);
        recordVisibilityFailure('disable', e);
        this._refreshTogglePanel();
        this._notifyListeners({
          ...requestedChange,
          type: 'visibility-failed',
          phase: 'disable',
          error: e,
        });
        return false;
      }
      if (signal?.aborted) return finishCancelledDisable('disable');
      if (entry.intervalId) {
        clearInterval(entry.intervalId);
        entry.intervalId = null;
      }
      entry.enabled = false;
      entry.lifecycleUncertain = false;
      if (!settleLifecycle() || signal?.aborted) return finishCancelledDisable('settle');
    } else {
      // Enable
      let abortCleanup = null;
      const cancelEnable = () => {
        if (entry.intervalId) {
          clearInterval(entry.intervalId);
          entry.intervalId = null;
        }
        // Disable immediately so modules with their own AbortController (Radio)
        // cancel pending update work at the same turn boundary. A second
        // disable after the current lifecycle await settles closes the race
        // where an asynchronous enable finishes after this callback.
        try {
          abortCleanup = Promise.resolve(entry.module.disable(this.viewer)).catch((error) => {
            console.warn(`[Data] ${layerId} cancelled-enable cleanup error:`, error);
            return false;
          });
        } catch (error) {
          console.warn(`[Data] ${layerId} cancelled-enable cleanup error:`, error);
          abortCleanup = Promise.resolve(false);
        }
      };
      const finishCancelledEnable = async (phase, resourceAbort = false) => {
        // A resource-local AbortError settles this transaction without
        // aborting the caller's signal. Release that signal's listener now so
        // a later abort cannot revoke a successful retry.
        signal?.removeEventListener('abort', cancelEnable);
        if (entry.intervalId) {
          clearInterval(entry.intervalId);
          entry.intervalId = null;
        }
        await abortCleanup;
        let cleanupConfirmed = false;
        try { cleanupConfirmed = await entry.module.disable(this.viewer) !== false; } catch (error) {
          console.warn(`[Data] ${layerId} cancelled-enable final cleanup error:`, error);
        }
        entry.enabled = !cleanupConfirmed;
        entry.lifecycleUncertain = !cleanupConfirmed;
        settleLifecycle();
        this._refreshTogglePanel();
        if (!cleanupConfirmed) {
          recordVisibilityFailure(
            'cancel-enable-cleanup',
            lifecycleRejectedError(layerId, 'cancel-enable-cleanup'),
          );
        }
        this._notifyListeners({
          ...requestedChange,
          type: cleanupConfirmed ? 'visibility-cancelled' : 'visibility-failed',
          ...(cleanupConfirmed
            ? this._visibilityCancellationMetadata(entry, intentEpoch, signal, phase, resourceAbort)
            : {}),
          ...(cleanupConfirmed ? {} : { phase: 'cancel-enable-cleanup' }),
        });
        return false;
      };
      const finishFailedEnable = async (phase, error) => {
        if (entry.intervalId) {
          clearInterval(entry.intervalId);
          entry.intervalId = null;
        }
        let cleanupConfirmed = false;
        try { cleanupConfirmed = await entry.module.disable(this.viewer) !== false; } catch (cleanupError) {
          console.warn(`[Data] ${layerId} failed-enable cleanup error:`, cleanupError);
        }
        entry.enabled = !cleanupConfirmed;
        entry.lifecycleUncertain = !cleanupConfirmed;
        settleLifecycle();
        console.warn(`[Data] ${layerId} ${phase} error:`, error);
        recordVisibilityFailure(phase, error);
        this._refreshTogglePanel();
        this._notifyListeners({
          ...requestedChange,
          type: 'visibility-failed',
          phase,
          error,
        });
        signal?.removeEventListener('abort', cancelEnable);
        return false;
      };
      signal?.addEventListener('abort', cancelEnable, { once: true });
      if (!entry.initialized) {
        this._setVisibilityIntentPhase(entry, intentEpoch, 'init');
        try {
          const initialized = await entry.module.init(this.viewer, { signal });
          if (initialized === false) throw lifecycleRejectedError(layerId, 'init');
          entry.initialized = true;
          // The module exists NOW. Its row was built against a lazy stub that
          // had no `setRowControlsListener`, so this is the first moment the
          // callback can actually be delivered — see the method's own note.
          this._installRowControlsListener(layerId);
        } catch (e) {
          if (signal?.aborted || isAbortError(e)) {
            return finishCancelledEnable('init', isAbortError(e) && !signal?.aborted);
          }
          return finishFailedEnable('init', e);
        }
      }
      if (signal?.aborted) return finishCancelledEnable('init');
      if (beforeEnableParams) {
        this._setVisibilityIntentPhase(entry, intentEpoch, 'params');
        const paramsResult = this._applyLayerParamsIntent(
          layerId,
          beforeEnableParams.params,
          {
            origin: beforeEnableParams.origin,
            paramsIntentEpoch: beforeEnableParams.paramsIntentEpoch,
          },
        );
        beforeEnableParams.result = paramsResult;
        if (!paramsResult.succeeded) {
          if (signal?.aborted || paramsResult.cancellationReason) {
            return finishCancelledEnable('params');
          }
          return finishFailedEnable('params', paramsResult.error || paramsRejectedError(layerId));
        }
      }
      if (signal?.aborted) return finishCancelledEnable('params');
      entry.lifecycleUncertain = false;
      this._setVisibilityIntentPhase(entry, intentEpoch, 'enable');
      try {
        const enabled = await entry.module.enable(this.viewer, { signal });
        if (enabled === false) throw lifecycleRejectedError(layerId, 'enable');
      } catch (e) {
        if (signal?.aborted || isAbortError(e)) {
          return finishCancelledEnable('enable', isAbortError(e) && !signal?.aborted);
        }
        return finishFailedEnable('enable', e);
      }
      if (signal?.aborted) return finishCancelledEnable('enable');

      // First update immediately
      this._setVisibilityIntentPhase(entry, intentEpoch, 'update');
      try {
        const updated = await entry.module.update(this.viewer, { signal });
        if (updated === false) throw lifecycleRejectedError(layerId, 'update');
      } catch (e) {
        if (signal?.aborted || isAbortError(e)) {
          return finishCancelledEnable('update', isAbortError(e) && !signal?.aborted);
        }
        return finishFailedEnable('update', e);
      }
      if (signal?.aborted) return finishCancelledEnable('update');
      entry.managerRefreshError = null;

      entry.enabled = true;
      entry.lifecycleUncertain = false;
      this._setVisibilityIntentPhase(entry, intentEpoch, 'settle');
      if (!settleLifecycle() || signal?.aborted) return finishCancelledEnable('settle');

      // Always clear any stale interval before assigning a new one, so we never
      // orphan a running timer and end up double-polling.
      if (entry.intervalId) {
        clearInterval(entry.intervalId);
        entry.intervalId = null;
      }

      // Manager-owned periodic refresh work has one normalized loading/error
      // contract. Camera-driven layers may keep updateInterval=0 and opt into
      // a slower data fetch with refreshInterval.
      this._armUpdateLoop(layerId, entry);
      signal?.removeEventListener('abort', cancelEnable);
    }

    this._refreshTogglePanel();
    governorRequestRender('layer-visibility');
    // Same reason as the poll tick: a layer appearing or disappearing changes
    // the detectable set wholesale, and the solve behind it has to be re-run.
    markDetectionSourcesChanged('layer-visibility');
    this._notifyListeners({
      type: 'visibility',
      layerId,
      enabled: entry.enabled,
      origin,
      ...(Number.isInteger(intentEpoch) ? { intentEpoch } : {}),
      ...(notificationToken ? { notificationToken } : {}),
    });
    return true;
  }

  /**
   * Ensure a layer is in the requested enabled/disabled state.
   * Deterministic helper for scripted scene playback.
   */
  setEnabled(layerId, shouldEnable, {
    origin = 'programmatic',
    signal = null,
    notificationToken = null,
  } = {}) {
    return this._setEnabledWithIntent(layerId, shouldEnable, {
      origin,
      signal,
      notificationToken,
    }).promise;
  }

  /**
   * Internal absolute-visibility request with an exact intent handle.
   * The ordinary setEnabled() promise remains the public control contract.
   */
  _setEnabledWithIntent(layerId, shouldEnable, {
    origin = 'programmatic',
    signal = null,
    notificationToken = null,
    notifyWillChangeBeforeEffective = false,
    beforeEnableParams = null,
  } = {}) {
    const entry = this.layers.get(layerId);
    if (!entry) return { intentEpoch: null, promise: Promise.resolve() };
    const desiredState = Boolean(shouldEnable);
    if (entry.destroying) {
      return { intentEpoch: null, promise: Promise.resolve(desiredState === false) };
    }
    cancelPendingLayerRestore(entry, origin, 'explicit-visibility');
    const intentEpoch = ++entry.visibilityIntentEpoch;
    entry.visibilityIntentEnabled = desiredState;
    entry.visibilityIntentOrigin = origin;
    let resolveIntentRecord;
    const settled = new Promise((resolve) => { resolveIntentRecord = resolve; });
    const intentRecord = {
      intentEpoch,
      enabled: desiredState,
      origin,
      phase: 'queued',
      settled,
      resolve: resolveIntentRecord,
    };
    entry.visibilityIntentRecords.set(intentEpoch, intentRecord);
    for (const [recordEpoch, record] of entry.visibilityIntentRecords) {
      if (entry.visibilityIntentRecords.size <= 16) break;
      if (recordEpoch !== intentEpoch && record.completed) entry.visibilityIntentRecords.delete(recordEpoch);
    }
    // Relative toggle historically exposes its will-change edge while the
    // settled/effective snapshot is still the pre-click state. Preserve that
    // Context capture boundary, but reserve the epoch first so a re-entrant
    // listener can still supersede this request authoritatively.
    if (notifyWillChangeBeforeEffective) {
      this._notifyListeners({
        type: 'visibility-will-change',
        layerId,
        enabled: desiredState,
        origin,
        intentEpoch,
        ...(notificationToken ? { notificationToken } : {}),
      });
    }
    // Effective visibility must follow the NEWEST absolute intent from the
    // synchronous moment it is requested — the superseded transaction's
    // cleanup updates lifecycleState later, and Context capture can run in
    // between. Cleared by this request's own queue turn when it finishes.
    if (entry.visibilityIntentEpoch === intentEpoch) {
      entry.latestQueuedAbsoluteIntent = { intentEpoch, enabled: desiredState };
    }
    this._notifyVisibilityRequest({
      type: 'visibility-requested',
      layerId,
      enabled: desiredState,
      origin,
      intentEpoch,
      ...(notificationToken ? { notificationToken } : {}),
    });
    // Advance absolute intent before aborting so the obsolete transaction's
    // cleanup can defer settlement to this exact latest epoch. Supersede even
    // a same-target request: its newer origin may carry explicit user intent
    // that must own the eventual persistence-bearing visibility event.
    entry.activeVisibilityIntent?.controller.abort(SUPERSEDED_VISIBILITY_INTENT);
    // The idempotency check belongs inside the same per-layer queue as toggle.
    // Checking before enqueueing lets two simultaneous setEnabled(true) calls
    // both observe OFF and accidentally perform enable-then-disable (M6).
    const releaseQueuedIntent = () => {
      if (entry.latestQueuedAbsoluteIntent?.intentEpoch === intentEpoch) {
        entry.latestQueuedAbsoluteIntent = null;
      }
    };
    const runIntentTurn = async () => {
      const requestedChange = {
        type: 'visibility-will-change',
        layerId,
        enabled: desiredState,
        origin,
        intentEpoch,
        ...(notificationToken ? { notificationToken } : {}),
      };
      if (intentEpoch !== entry.visibilityIntentEpoch) {
        this._notifyListeners({
          ...requestedChange,
          type: 'visibility-cancelled',
          ...this._visibilityCancellationMetadata(entry, intentEpoch, null, 'queued'),
        });
        return false;
      }
      if (signal?.aborted) {
        if (entry.pendingVisibilityAdoptionEpoch === intentEpoch) {
          entry.pendingVisibilityAdoptionEpoch = 0;
          this._settleLifecycle(entry);
          this._refreshTogglePanel();
        }
        // Every accepted absolute request has one authoritative terminal
        // outcome. Even when it is aborted before its queue turn and no
        // adoption is pending, publish cancellation and populate the exact
        // intent record used by waiters.
        this._notifyListeners({
          ...requestedChange,
          type: 'visibility-cancelled',
          ...this._visibilityCancellationMetadata(entry, intentEpoch, signal, 'queued'),
        });
        return false;
      }
      if (
        entry.pendingVisibilityAdoptionEpoch === intentEpoch
        && entry.enabled === desiredState
        && !entry.lifecycleUncertain
      ) {
        // Adoption publishes a successful settled visibility, so it must pass
        // the same guards a fresh transition would — a guard installed after
        // the superseded transaction started (e.g. an exclusive Context mode)
        // must be able to veto the adopted state, not just future requests.
        const adoptionBlockReason = await this._visibilityBlockReason(requestedChange);
        if (intentEpoch !== entry.visibilityIntentEpoch) {
          // The guard is an async boundary. A newer intent can arrive while it
          // is pending, so this adoption needs the same exact terminal envelope
          // as every other superseded phase. Context follows these successor
          // fields instead of guessing from mutable manager state.
          if (entry.pendingVisibilityAdoptionEpoch === intentEpoch) {
            entry.pendingVisibilityAdoptionEpoch = entry.visibilityIntentEpoch;
          }
          entry.lifecycleState = entry.visibilityIntentEnabled ? 'enabling' : 'disabling';
          this._syncModuleLifecyclePresentation(entry);
          this._refreshTogglePanel();
          this._notifyListeners({
            ...requestedChange,
            type: 'visibility-cancelled',
            ...this._visibilityCancellationMetadata(entry, intentEpoch, null, 'adoption'),
          });
          return false;
        }
        if (signal?.aborted) {
          if (entry.pendingVisibilityAdoptionEpoch === intentEpoch) {
            entry.pendingVisibilityAdoptionEpoch = 0;
            this._settleLifecycle(entry);
            this._refreshTogglePanel();
            this._notifyListeners({
              ...requestedChange,
              type: 'visibility-cancelled',
              ...this._visibilityCancellationMetadata(entry, intentEpoch, signal, 'adoption'),
            });
          }
          return false;
        }
        if (adoptionBlockReason) {
          entry.pendingVisibilityAdoptionEpoch = 0;
          this._refreshTogglePanel();
          if (entry.enabled === desiredState) {
            // The guard forbids the very state the superseded transaction's
            // cleanup left behind. Reconcile through the ordinary lifecycle to
            // the guard-respecting opposite — but the CALLER's request stays
            // unfulfilled either way. Ordering matters: the compensation
            // registers as the active intent AND takes over the queued-intent
            // record BEFORE the blocked event is announced, so a listener that
            // re-enters setEnabled() during the callback has a live intent to
            // abort and observes the reconciliation target as effective
            // visibility, not the refused request.
            const compensationController = new AbortController();
            const compensationIntent = {
              intentEpoch,
              enabled: !desiredState,
              controller: compensationController,
            };
            entry.activeVisibilityIntent = compensationIntent;
            entry.latestQueuedAbsoluteIntent = { intentEpoch, enabled: !desiredState };
            this._notifyListeners({
              ...requestedChange,
              type: 'visibility-blocked',
              reason: adoptionBlockReason,
            });
            // The callback may have superseded this turn. The newest intent
            // owns reconciliation now — defer exactly like an obsolete
            // transaction instead of installing an already-doomed compensation.
            if (
              intentEpoch !== entry.visibilityIntentEpoch
              || compensationController.signal.aborted
            ) {
              if (entry.activeVisibilityIntent === compensationIntent) {
                entry.activeVisibilityIntent = null;
              }
              entry.lifecycleState = entry.visibilityIntentEnabled ? 'enabling' : 'disabling';
              entry.pendingVisibilityAdoptionEpoch = entry.visibilityIntentEpoch;
              this._syncModuleLifecyclePresentation(entry);
              return false;
            }
            try {
              await this._doToggle(entry, layerId, origin, {
                signal: compensationController.signal,
                targetEnabled: !desiredState,
                notificationToken,
                intentEpoch,
              });
            } finally {
              if (entry.activeVisibilityIntent === compensationIntent) {
                entry.activeVisibilityIntent = null;
              }
            }
            return false;
          }
          this._notifyListeners({
            ...requestedChange,
            type: 'visibility-blocked',
            reason: adoptionBlockReason,
          });
          this._settleLifecycle(entry);
          return false;
        }
        entry.pendingVisibilityAdoptionEpoch = 0;
        this._settleLifecycle(entry);
        if (intentEpoch !== entry.visibilityIntentEpoch) {
          entry.lifecycleState = entry.visibilityIntentEnabled ? 'enabling' : 'disabling';
          entry.pendingVisibilityAdoptionEpoch = entry.visibilityIntentEpoch;
          this._syncModuleLifecyclePresentation(entry);
          return false;
        }
        this._refreshTogglePanel();
        this._notifyListeners({
          type: 'visibility',
          layerId,
          enabled: desiredState,
          origin,
          intentEpoch,
          ...(notificationToken ? { notificationToken } : {}),
        });
        return true;
      }
      if (entry.enabled === desiredState && !entry.lifecycleUncertain) {
        // Idempotent exit — but an aborted predecessor (e.g. a compensation
        // cancelled before its first transition) may have left a stale
        // transitional presentation. State and intent agree here, so settle
        // the presentation rather than orphaning ENABLING/DISABLING forever.
        // Publish the accepted absolute intent even when lifecycle work is a
        // no-op: a newer explicit origin can own Context/persistence behavior
        // without redundantly re-enabling the module.
        if (entry.lifecycleState === 'enabling' || entry.lifecycleState === 'disabling') {
          this._settleLifecycle(entry);
        }
        this._refreshTogglePanel();
        this._notifyListeners({
          type: 'visibility',
          layerId,
          enabled: desiredState,
          origin,
          intentEpoch,
          ...(notificationToken ? { notificationToken } : {}),
        });
        return true;
      }

      entry.pendingVisibilityAdoptionEpoch = 0;
      const controller = new AbortController();
      const forwardCallerAbort = () => controller.abort(signal?.reason);
      signal?.addEventListener('abort', forwardCallerAbort, { once: true });
      const activeIntent = { intentEpoch, enabled: desiredState, controller };
      entry.activeVisibilityIntent = activeIntent;
      try {
        return await this._doToggle(entry, layerId, origin, {
          signal: controller.signal,
          targetEnabled: desiredState,
          notificationToken,
          intentEpoch,
          suppressWillChangeNotification: notifyWillChangeBeforeEffective,
          beforeEnableParams,
        });
      } finally {
        signal?.removeEventListener('abort', forwardCallerAbort);
        if (entry.activeVisibilityIntent === activeIntent) {
          entry.activeVisibilityIntent = null;
        }
      }
    };
    const promise = this._enqueueToggle(entry, async () => {
      try {
        return await runIntentTurn();
      } finally {
        // This turn no longer owns queued-intent effective visibility —
        // either it settled, or a newer epoch superseded it (that epoch's
        // own record already replaced this one).
        releaseQueuedIntent();
      }
    });
    promise.then((result) => {
      const failure = entry.visibilityIntentFailures.get(intentEpoch) || null;
      entry.visibilityIntentFailures.delete(intentEpoch);
      intentRecord.completed = true;
      intentRecord.result = result;
      intentRecord.error = failure?.error || null;
      intentRecord.settledEnabled = entry.enabled;
      intentRecord.uncertain = entry.lifecycleUncertain;
      intentRecord.resolve({
        intentEpoch,
        enabled: desiredState,
        origin,
        phase: failure?.phase || intentRecord.phase,
        result,
        ...(failure?.error ? { error: failure.error } : {}),
        settledEnabled: entry.enabled,
        uncertain: entry.lifecycleUncertain,
        succeeded: result !== false && entry.enabled === desiredState && !entry.lifecycleUncertain,
        cancellationReason: intentRecord.cancellationReason || null,
        successorIntentEpoch: intentRecord.successorIntentEpoch ?? null,
        successorEnabled: intentRecord.successorEnabled ?? null,
        successorOrigin: intentRecord.successorOrigin ?? null,
      });
    }, (error) => {
      entry.visibilityIntentFailures.delete(intentEpoch);
      intentRecord.completed = true;
      intentRecord.error = error;
      intentRecord.resolve({
        intentEpoch,
        enabled: desiredState,
        origin,
        phase: intentRecord.phase,
        result: false,
        error,
        settledEnabled: entry.enabled,
        uncertain: entry.lifecycleUncertain,
        succeeded: false,
        cancellationReason: intentRecord.cancellationReason || null,
        successorIntentEpoch: intentRecord.successorIntentEpoch ?? null,
        successorEnabled: intentRecord.successorEnabled ?? null,
        successorOrigin: intentRecord.successorOrigin ?? null,
      });
    });
    return { intentEpoch, promise };
  }

  /** Wait for one exact absolute visibility intent to complete. */
  async _waitForVisibilityIntent(layerId, intentEpoch) {
    const record = this.layers.get(layerId)?.visibilityIntentRecords?.get(intentEpoch);
    return record ? record.settled : null;
  }

  /**
   * Follow one restore request through any explicit superseding intent chain.
   * The newest named successor must reach a terminal state before restore can
   * judge the layer; an obsolete caller boolean is never sufficient.
   */
  async _waitForAuthoritativeVisibilityIntent(layerId, intentEpoch) {
    const entry = this.layers.get(layerId);
    if (!entry || !Number.isInteger(intentEpoch)) return null;
    let epoch = intentEpoch;
    let outcome = null;
    while (Number.isInteger(epoch)) {
      outcome = await this._waitForVisibilityIntent(layerId, epoch);
      if (!outcome) return null;
      const newerEpoch = entry.visibilityIntentEpoch > epoch
        ? entry.visibilityIntentEpoch
        : outcome.successorIntentEpoch;
      if (!Number.isInteger(newerEpoch) || newerEpoch <= epoch) break;
      if (outcome.cancellationReason !== 'superseded') return null;
      epoch = newerEpoch;
    }
    return outcome;
  }

  /**
   * The layer's effective visibility target: settled state, unless awaited
   * lifecycle work (or a superseded transaction awaiting adoption) is moving
   * it — an ENABLING layer is effectively ON and a DISABLING layer is
   * effectively OFF, regardless of which side has settled.
   */
  _effectiveEnabled(entry) {
    // Newest-intent-wins: an absolute request owns effective visibility from
    // the synchronous moment it is made, even while a superseded transaction
    // has not yet updated lifecycleState.
    if (
      entry.clearVisibilityReservation
      && entry.visibilityIntentEpoch === entry.clearVisibilityReservation.intentEpoch
    ) return false;
    if (entry.latestQueuedAbsoluteIntent) return entry.latestQueuedAbsoluteIntent.enabled;
    if (entry.lifecycleState === 'enabling') return true;
    if (entry.lifecycleState === 'disabling') return false;
    return entry.enabled;
  }

  /**
   * Whether a layer is effectively enabled, counting in-flight transitions as
   * their target state. Context capture/isolation must use THIS (not the
   * settled `isEnabled()`) so a layer mid-activation is isolated and
   * snapshotted as ON, and a layer honoring a user's in-flight OFF is not
   * snapshotted (and later restored) as ON.
   * @param {string} layerId Registered layer identifier.
   * @returns {boolean}
   */
  isEffectivelyEnabled(layerId) {
    const entry = this.layers.get(layerId);
    return entry ? this._effectiveEnabled(entry) : false;
  }

  /**
   * Snapshot the exact set of registered layers the user currently intends
   * enabled, counting in-flight transitions as their target state.
   * @returns {Set<string>} A detached set safe for later restoration.
   */
  getEnabledLayerIds() {
    return new Set(
      [...this.layers]
        .filter(([, entry]) => this._effectiveEnabled(entry))
        .map(([layerId]) => layerId),
    );
  }

  /**
   * Turn off every layer whose latest authoritative intent is currently ON.
   * Reverse registration order lets dependents settle their teardown before
   * an earlier-registered dependency receives its final OFF intent. Each layer
   * keeps its normal latest-intent manager authority, so a newer direct request
   * can supersede this batch without being overwritten by a retry loop.
   *
   * @param {object} [options] Clear transition options.
   * @param {string} [options.origin='user'] Visibility-event origin.
   * @param {symbol|null} [options.notificationToken] Shared notification owner.
   * @returns {Promise<{targetIds:string[],items:object[],clearedIds:string[],notClearedIds:string[]}>}
   */
  async clearSelectedLayers({ origin = 'user', notificationToken = null } = {}) {
    const clearBatchId = Symbol('clear-selected-layers');
    const targets = [...this.layers]
      .filter(([, entry]) => this._effectiveEnabled(entry))
      .map(([layerId, entry]) => ({
        layerId,
        intentEpoch: entry.visibilityIntentEpoch,
      }))
      .reverse();
    // Reserve the whole batch before the first awaited OFF. This makes Clear
    // All's global OFF authority observable synchronously while preserving
    // reverse-order lifecycle teardown. Any later absolute intent advances
    // the epoch and therefore owns that layer instead.
    for (const { layerId, intentEpoch } of targets) {
      const entry = this.layers.get(layerId);
      if (entry) entry.clearVisibilityReservation = { clearBatchId, intentEpoch };
    }
    const targetIds = targets.map(({ layerId }) => layerId);
    const attempts = new Map();
    try {
      for (const { layerId, intentEpoch } of targets) {
        const entry = this.layers.get(layerId);
        const superseded = entry && entry.visibilityIntentEpoch !== intentEpoch;
        if (superseded) {
          attempts.set(layerId, { superseded: true });
          continue;
        }
        try {
          const clearIntentEpoch = entry.visibilityIntentEpoch + 1;
          const result = await this.setEnabled(layerId, false, {
            origin,
            ...(notificationToken ? { notificationToken } : {}),
          });
          attempts.set(layerId, {
            result,
            superseded: entry.visibilityIntentEpoch !== clearIntentEpoch,
          });
        } catch (error) {
          attempts.set(layerId, { error });
        }
      }
    } finally {
      for (const { layerId } of targets) {
        const entry = this.layers.get(layerId);
        if (entry?.clearVisibilityReservation?.clearBatchId === clearBatchId) {
          entry.clearVisibilityReservation = null;
        }
      }
    }
    const items = targetIds.map((id) => {
      const state = this.getLayerLifecycleState(id) || {
        enabled: false,
        lifecycleState: 'missing',
        uncertain: true,
      };
      const attempt = attempts.get(id) || {};
      const cleared = !state.enabled && state.lifecycleState === 'disabled' && !state.uncertain;
      return {
        id,
        requested: false,
        cleared,
        result: attempt.result,
        error: attempt.error || null,
        superseded: attempt.superseded === true,
        ...state,
      };
    });
    return {
      targetIds,
      items,
      clearedIds: items.filter((item) => item.cleared).map((item) => item.id),
      notClearedIds: items.filter((item) => !item.cleared).map((item) => item.id),
    };
  }

  /**
   * Restore the exact enabled set captured before a focused mode took over.
   * Each transition uses the normal serialized lifecycle and visibility event
   * path so subscribers observe the same state changes as direct operations.
   *
   * @param {Iterable<string>} enabledLayerIds Exact target enabled layer ids.
   * @param {object} [options] Restore notification options.
   * @param {string} [options.origin='programmatic'] Visibility event origin.
   * @param {symbol|null} [options.notificationToken] Opaque caller token used
   * to correlate one transition's user-facing failure notification.
   * @param {Iterable<string>} [options.excludeLayerIds] Layers owned by an
   * in-flight transition that must not enqueue behind themselves.
   * @param {AbortSignal|null} [options.signal] Caller cancellation authority.
   * @returns {Promise<void>} Resolves after every registered layer settles.
   */
  async restoreEnabledLayerIds(
    enabledLayerIds,
    {
      origin = 'programmatic',
      excludeLayerIds = [],
      notificationToken = null,
      signal = null,
    } = {},
  ) {
    const target = new Set(enabledLayerIds || []);
    const excluded = new Set(excludeLayerIds || []);
    const layerIds = [...this.layers.keys()].filter((layerId) => {
      if (excluded.has(layerId)) return false;
      const entry = this.layers.get(layerId);
      // Pre-destroy restoration cannot enqueue onto the layer whose teardown
      // already owns OFF. That terminal teardown satisfies an OFF snapshot;
      // an impossible ON target remains visible to the failure checks below.
      return !(entry?.destroying && !target.has(layerId));
    });
    const transitionOptions = {
      origin,
      ...(notificationToken ? { notificationToken } : {}),
      ...(signal ? { signal } : {}),
    };
    const handles = layerIds.map((layerId) => this._setEnabledWithIntent(
      layerId,
      target.has(layerId),
      transitionOptions,
    ));
    const results = await Promise.allSettled(handles.map((handle, index) => (
      this._waitForAuthoritativeVisibilityIntent(layerIds[index], handle.intentEpoch)
    )));
    const failedLayerIds = results.flatMap((result, index) => {
      if (result.status === 'rejected') return [layerIds[index]];
      const outcome = result.value;
      const layerId = layerIds[index];
      const state = this.getLayerLifecycleState(layerId);
      const desiredState = target.has(layerId);
      const failed = !outcome
        || outcome.error
        || !state
        || state.enabled !== desiredState
        || state.lifecycleState !== (desiredState ? 'enabled' : 'disabled')
        || state.uncertain
        || this.layers.get(layerId)?.latestQueuedAbsoluteIntent;
      return failed ? [layerId] : [];
    });
    if (failedLayerIds.length === 0) return;
    const failedIndex = layerIds.indexOf(failedLayerIds[0]);
    const failed = results[failedIndex];
    const error = failed.status === 'rejected'
      ? failed.reason
      : new Error(`Failed to restore layer "${layerIds[failedIndex]}" visibility`);
    error.failedLayerIds = [...new Set([
      ...(Array.isArray(error.failedLayerIds) ? error.failedLayerIds : []),
      ...failedLayerIds,
    ])];
    throw error;
  }

  /**
   * Wait until lifecycle work already queued for one layer has settled.
   * Callers use this outside manager listeners before scheduling reconciliation.
   * @param {string} layerId Layer identifier.
   * @returns {Promise<void>} Resolves after the captured queue settles.
   */
  async waitForLayerSettled(layerId) {
    const entry = this.layers.get(layerId);
    if (!entry) return;
    await entry.toggleChain.catch(() => {});
  }

  _reserveLayerParamsIntent(layerId, params, origin = 'programmatic') {
    const entry = this.layers.get(layerId);
    if (!entry || entry.destroying || typeof entry.module?.setParams !== 'function') return null;
    cancelPendingLayerRestore(entry, origin, 'explicit-params');
    const paramsIntentEpoch = ++entry.paramsIntentEpoch;
    entry.paramsIntentOrigin = origin;
    this._notifyListeners({
      type: 'params-requested',
      layerId,
      params: cloneLayerParams(params || {}),
      origin,
      paramsIntentEpoch,
    });
    return paramsIntentEpoch;
  }

  _applyLayerParamsIntent(layerId, params, {
    origin = 'programmatic',
    paramsIntentEpoch = null,
  } = {}) {
    const entry = this.layers.get(layerId);
    if (!entry || !entry.module || typeof entry.module.setParams !== 'function') {
      return { succeeded: false, error: paramsRejectedError(layerId), params: null };
    }
    if (!Number.isInteger(paramsIntentEpoch) || entry.paramsIntentEpoch !== paramsIntentEpoch) {
      const result = { succeeded: false, cancellationReason: 'superseded', params: null };
      this._notifyListeners({
        type: 'params-cancelled',
        layerId,
        origin,
        paramsIntentEpoch,
        cancellationReason: result.cancellationReason,
        successorParamsIntentEpoch: entry.paramsIntentEpoch,
        successorOrigin: entry.paramsIntentOrigin,
      });
      return result;
    }
    try {
      const accepted = entry.module.setParams(params || {}, { origin, paramsIntentEpoch });
      if (accepted === false) throw paramsRejectedError(layerId);
      if (entry.paramsIntentEpoch !== paramsIntentEpoch) {
        const result = { succeeded: false, cancellationReason: 'superseded', params: null };
        this._notifyListeners({
          type: 'params-cancelled',
          layerId,
          origin,
          paramsIntentEpoch,
          cancellationReason: result.cancellationReason,
          successorParamsIntentEpoch: entry.paramsIntentEpoch,
          successorOrigin: entry.paramsIntentOrigin,
        });
        return result;
      }
      const appliedParams = this.getLayerParams(layerId) || cloneLayerParams(params || {});
      this._refreshTogglePanel();
      governorRequestRender(`layer-params:${layerId}`);
      this._notifyListeners({
        type: 'params',
        layerId,
        params: appliedParams,
        requestedParams: cloneLayerParams(params || {}),
        origin,
        paramsIntentEpoch,
      });
      return { succeeded: true, params: appliedParams, paramsIntentEpoch };
    } catch (error) {
      console.warn(`[Data] ${layerId} setParams error:`, error);
      this._notifyListeners({
        type: 'params-failed',
        layerId,
        params: cloneLayerParams(params || {}),
        origin,
        paramsIntentEpoch,
        error,
      });
      return { succeeded: false, error, params: null, paramsIntentEpoch };
    }
  }

  /** Apply runtime parameters through an origin-bearing intent lane. */
  setLayerParams(layerId, params, { origin = 'programmatic' } = {}) {
    const paramsIntentEpoch = this._reserveLayerParamsIntent(layerId, params, origin);
    if (!Number.isInteger(paramsIntentEpoch)) return false;
    return this._applyLayerParamsIntent(layerId, params, { origin, paramsIntentEpoch }).succeeded;
  }

  /** Cancel a module-owned pending restore without creating a parameter intent. */
  cancelPendingLayerRestore(layerId, {
    origin = 'programmatic',
    reason = 'cancelled',
  } = {}) {
    const entry = this.layers.get(layerId);
    const cancel = entry?.module?.cancelPendingRestore
      || entry?.module?.cancelPendingTrackingRestore;
    if (typeof cancel !== 'function') return false;
    try {
      cancel.call(entry.module, { origin, reason });
      return true;
    } catch (error) {
      console.warn(`[Data] ${layerId} pending restore cancellation error:`, error);
      return false;
    }
  }

  /** Publish parameters already applied by a layer's direct interaction. */
  adoptLayerParams(layerId, params, { origin = 'programmatic' } = {}) {
    const requestedParams = cloneLayerParams(params || {});
    const paramsIntentEpoch = this._reserveLayerParamsIntent(layerId, requestedParams, origin);
    if (!Number.isInteger(paramsIntentEpoch)) return false;
    const appliedParams = this.getLayerParams(layerId);
    const matches = appliedParams && Object.entries(requestedParams)
      .every(([key, value]) => Object.is(appliedParams[key], value));
    if (!matches) {
      const error = paramsRejectedError(layerId);
      this._notifyListeners({
        type: 'params-failed', layerId, params: requestedParams, origin, paramsIntentEpoch, error,
      });
      return false;
    }
    this._refreshTogglePanel();
    governorRequestRender(`layer-params:${layerId}`);
    this._notifyListeners({
      type: 'params', layerId, params: appliedParams, requestedParams, origin, paramsIntentEpoch,
    });
    return true;
  }

  /**
   * Publish an explicit owner adoption of an already-settled layer visibility.
   * This is used when a direct selection promotes a Context-owned dependency
   * into durable user state without redundantly re-running its lifecycle.
   */
  adoptLayerVisibility(
    layerId,
    enabled,
    { origin = 'programmatic', adoptedFromSelection = false } = {},
  ) {
    const entry = this.layers.get(layerId);
    const desiredState = Boolean(enabled);
    if (!entry || entry.enabled !== desiredState || entry.lifecycleUncertain) return false;
    cancelPendingLayerRestore(entry, origin, 'superseded-by-explicit-visibility-adoption');
    this._refreshTogglePanel();
    this._notifyListeners({
      type: 'visibility',
      layerId,
      enabled: desiredState,
      origin,
      intentEpoch: entry.visibilityIntentEpoch,
      adopted: true,
      adoptedFromSelection: Boolean(adoptedFromSelection),
    });
    return true;
  }

  /**
   * Restore one finalized-registry layer independently. Parameters apply after
   * init and before enable, with a terminal envelope that never writes local
   * persistence.
   */
  async restoreLayerState(layerId, { enabled = false, params = null } = {}, {
    origin = 'programmatic',
    signal = null,
  } = {}) {
    if (!this._registrationsFinalized) throw new Error('Layer restore requires finalized registrations');
    const entry = this.layers.get(layerId);
    const targetEnabled = Boolean(enabled);
    if (!entry) {
      return {
        layerId,
        targetEnabled,
        origin,
        phase: 'missing',
        settledEnabled: false,
        lifecycleState: 'missing',
        lifecycleUncertain: false,
        appliedOptions: {},
        errorClass: 'UnknownLayer',
        persistenceWrite: false,
        succeeded: false,
      };
    }

    const requestedParams = params && typeof params === 'object' && Object.keys(params).length
      ? cloneLayerParams(params)
      : null;
    let paramsEnvelope = null;
    let beforeEnableParams = null;
    if (requestedParams) {
      const paramsIntentEpoch = this._reserveLayerParamsIntent(layerId, requestedParams, origin);
      if (Number.isInteger(paramsIntentEpoch)) {
        if (targetEnabled && !entry.enabled) {
          beforeEnableParams = { params: requestedParams, origin, paramsIntentEpoch, result: null };
        } else {
          paramsEnvelope = this._applyLayerParamsIntent(layerId, requestedParams, {
            origin,
            paramsIntentEpoch,
          });
        }
      } else {
        paramsEnvelope = { succeeded: false, error: paramsRejectedError(layerId) };
      }
    }

    const handle = this._setEnabledWithIntent(layerId, targetEnabled, {
      origin,
      signal,
      beforeEnableParams,
    });
    const requestedVisibility = await this._waitForVisibilityIntent(layerId, handle.intentEpoch);
    const authoritativeVisibility = requestedVisibility?.cancellationReason === 'superseded'
      ? await this._waitForAuthoritativeVisibilityIntent(layerId, handle.intentEpoch)
      : requestedVisibility;
    paramsEnvelope = paramsEnvelope || beforeEnableParams?.result;
    const state = this.getLayerLifecycleState(layerId);
    const paramsSucceeded = !requestedParams || paramsEnvelope?.succeeded === true;
    const visibilitySucceeded = authoritativeVisibility?.succeeded === true
      && state?.enabled === targetEnabled
      && state?.uncertain === false;
    const error = paramsEnvelope?.error || authoritativeVisibility?.error
      || requestedVisibility?.error || null;
    return {
      layerId,
      targetEnabled,
      origin,
      phase: requestedVisibility?.phase || (signal?.aborted ? 'reserved' : 'unknown'),
      completionPhase: authoritativeVisibility?.phase || null,
      settledEnabled: Boolean(state?.enabled),
      lifecycleState: state?.lifecycleState || 'missing',
      lifecycleUncertain: Boolean(state?.uncertain),
      appliedOptions: paramsSucceeded && requestedParams ? requestedParams : {},
      intentEpoch: handle.intentEpoch,
      authoritativeIntentEpoch: authoritativeVisibility?.intentEpoch ?? handle.intentEpoch,
      authoritativeEnabled: authoritativeVisibility?.enabled ?? null,
      authoritativeOrigin: authoritativeVisibility?.origin ?? null,
      paramsIntentEpoch: paramsEnvelope?.paramsIntentEpoch ?? beforeEnableParams?.paramsIntentEpoch ?? null,
      cancellationReason: requestedVisibility?.cancellationReason
        || paramsEnvelope?.cancellationReason || null,
      successorIntentEpoch: requestedVisibility?.successorIntentEpoch ?? null,
      successorEnabled: requestedVisibility?.successorEnabled ?? null,
      successorOrigin: requestedVisibility?.successorOrigin ?? null,
      errorClass: error?.name || (signal?.aborted ? 'AbortError' : null),
      ...(error ? { error: String(error.message || error) } : {}),
      persistenceWrite: false,
      succeeded: paramsSucceeded && visibilitySucceeded,
    };
  }

  /**
   * Read runtime parameters from a layer if it exposes `getParams()`.
   */
  getLayerParams(layerId) {
    const entry = this.layers.get(layerId);
    if (!entry || !entry.module || typeof entry.module.getParams !== 'function') return null;
    try {
      const params = entry.module.getParams();
      if (!params || typeof params !== 'object') return null;
      return cloneLayerParams(params);
    } catch (error) {
      console.warn(`[Data] ${layerId} getParams error:`, error);
      return null;
    }
  }

  /**
   * Destroy a single layer — calls its destroy() method if it has one,
   * then removes it from the manager. This is the proper cleanup path
   * that was previously missing.
   */
  async destroyLayer(layerId) {
    const entry = this.layers.get(layerId);
    if (!entry || entry.destroying) return false;
    entry.destroying = true;
    this._invalidateRefresh(layerId, entry, 'layer-destroyed');
    // Teardown becomes authoritative before the first await. Advancing the
    // intent epoch and aborting active work prevents a pending enable/update
    // from publishing a settled ON while the layer is being destroyed. The
    // synthetic successor metadata also lets Context restore rather than adopt.
    const teardownIntentEpoch = ++entry.visibilityIntentEpoch;
    entry.visibilityIntentEnabled = false;
    entry.visibilityIntentOrigin = 'teardown';
    entry.latestQueuedAbsoluteIntent = { intentEpoch: teardownIntentEpoch, enabled: false };
    entry.clearVisibilityReservation = null;
    entry.activeVisibilityIntent?.controller.abort(SUPERSEDED_VISIBILITY_INTENT);
    entry.paramsIntentEpoch += 1;
    entry.paramsIntentOrigin = 'teardown';
    await entry.toggleChain.catch(() => {});
    // Let focused UI modes restore their exact pre-session state before any
    // dependency is irreversibly removed. The intent revocation above makes
    // this callback safe to run before the old queue drains.
    for (const callback of this._beforeDestroyListeners) {
      try {
        await callback({ type: 'before-destroy', layerId });
      } catch (error) {
        console.warn('[Data] before-destroy listener error:', error);
      }
    }
    await entry.toggleChain.catch(() => {});
    if (this.layers.get(layerId) !== entry) return false;
    entry.latestQueuedAbsoluteIntent = null;
    if (entry.enabled) {
      try {
        const disabled = await entry.module.disable(this.viewer);
        if (disabled === false) throw lifecycleRejectedError(layerId, 'destroy-disable');
      } catch (e) {
        console.warn(`[Data] ${layerId} disable error:`, e);
        entry.destroying = false;
        entry.visibilityIntentEnabled = entry.enabled;
        this._settleLifecycle(entry);
        this._refreshTogglePanel();
        return false;
      }
      if (entry.intervalId) {
        clearInterval(entry.intervalId);
        entry.intervalId = null;
      }
      entry.enabled = false;
    }
    if (typeof entry.module.destroy === 'function') {
      try {
        const destroyed = await entry.module.destroy(this.viewer);
        if (destroyed === false) throw lifecycleRejectedError(layerId, 'destroy');
      } catch (e) {
        console.warn(`[Data] ${layerId} destroy error:`, e);
        entry.destroying = false;
        entry.visibilityIntentEnabled = entry.enabled;
        this._settleLifecycle(entry);
        this._refreshTogglePanel();
        return false;
      }
    }
    this.layers.delete(layerId);
    this._qaLayerIds.delete(layerId);
    this._datasetLayerIds.delete(layerId);
    return true;
  }

  /**
   * Destroy all layers and clear the manager.
   * Should be called when the viewer is being torn down.
   */
  async destroyAll() {
    for (const layerId of [...this.layers.keys()]) {
      await this.destroyLayer(layerId);
    }
  }

  isEnabled(layerId) {
    const entry = this.layers.get(layerId);
    return entry ? entry.enabled : false;
  }

  /** Return authoritative settled visibility and the current lifecycle phase. */
  getLayerLifecycleState(layerId) {
    const entry = this.layers.get(layerId);
    if (!entry) return null;
    return Object.freeze({
      enabled: entry.enabled,
      lifecycleState: entry.lifecycleState,
      uncertain: entry.lifecycleUncertain,
    });
  }

  getAll() {
    const result = [];
    for (const [id, entry] of this.layers) {
      // Present but null on a manager sealed without a taxonomy, so a consumer
      // reads "not categorized here" rather than crashing on a missing field.
      const taxonomy = this._registrationTaxonomy?.get(id) || null;
      result.push({
        id,
        name: entry.module.name,
        // The human-facing name, when a taxonomy supplied one. Kept beside
        // `name` rather than replacing it: `name` is what the layer module
        // calls itself and what the voice layer and LLM context still report,
        // so a consumer that needs the canonical string keeps having one.
        label: taxonomy?.label || null,
        icon: entry.module.icon,
        // A ROW's icon, when the taxonomy states one — a data URI the panel
        // masks, never a character. Kept beside `icon` rather than replacing
        // it: `icon` is what the module calls itself and what the voice layer
        // and the LLM scene context still read back.
        iconGlyph: taxonomy?.iconGlyph || null,
        source: entry.module.source,
        // The registry's own wording for that source, when the taxonomy has
        // one. Kept BESIDE `source` rather than replacing it, like `label`
        // beside `name`: `source` is the string the module calls its feed, and
        // `_buildMetaText` is the only place that prefers the registry's.
        sourceLabel: taxonomy?.sourceLabel || null,
        // A withheld layer (`withholdLayers`) has no control anywhere: its
        // row, its chip, and its line in the voice agent's layer list all
        // read this.
        showInTogglePanel: entry.module.showInTogglePanel !== false && !this._withheldLayerIds.has(id),
        category: taxonomy?.category || null,
        kind: taxonomy?.kind || null,
        // The fusion facets, passed through exactly as the taxonomy stated
        // them. `companions` is the list of layers this row's toggle carries;
        // `fusedInto` is the row a layer disappeared into. Both null on the
        // layers that are neither, and on a manager sealed without a taxonomy.
        companions: taxonomy?.companions || null,
        fusedInto: taxonomy?.fusedInto || null,
        tags: taxonomy
          ? Object.freeze({
            coverage: taxonomy.coverage,
            // Resolved by the taxonomy module, not here: which coverage values
            // deserve a badge is product copy, and the manager owns none.
            scopeChip: taxonomy.scopeChip ?? null,
            auth: taxonomy.auth,
            cadence: taxonomy.cadence,
            // Whether this layer draws anything at all from a wide view. Read
            // by `_buildMetaText` to warn a reader BEFORE they switch a row on
            // over a country and see nothing. See `layerTaxonomy.js`.
            closeRange: taxonomy.closeRange === true,
          })
          : null,
        enabled: entry.enabled,
        lifecycleState: entry.lifecycleState,
        lifecycleUncertain: entry.lifecycleUncertain,
        stats: this._normalizedStats(entry),
      });
    }
    return result;
  }

  subscribe(callback) {
    if (typeof callback !== 'function') return () => {};
    this._listeners.add(callback);
    return () => this._listeners.delete(callback);
  }

  /**
   * Subscribe to explicit setEnabled intent before it joins the lifecycle queue.
   * This lets a newer direct-user OFF request cancel older work before that work
   * can publish an intermediate settled visibility state.
   * @param {(change:{type:string,layerId:string,enabled:boolean,origin:string}) => void} callback
   * @returns {() => void} Unsubscribe function.
   */
  subscribeVisibilityRequests(callback) {
    if (typeof callback !== 'function') return () => {};
    this._visibilityRequestListeners.add(callback);
    return () => this._visibilityRequestListeners.delete(callback);
  }

  /**
   * Register a visibility guard evaluated before layer lifecycle work. Guards
   * may await bounded mode preparation and return a string or `{reason}` to
   * refuse a transition.
   * @param {(change:{type:string,layerId:string,enabled:boolean,origin:string}) => (string|object|null|void)} callback Guard.
   * @returns {() => void} Unsubscribe function.
   */
  addVisibilityGuard(callback) {
    if (typeof callback !== 'function') return () => {};
    this._visibilityGuards.add(callback);
    return () => this._visibilityGuards.delete(callback);
  }

  /**
   * Subscribe to the awaited pre-destroy lifecycle boundary.
   * @param {(change:{type:string,layerId:string}) => (void|Promise<void>)} callback
   * @returns {() => void} Unsubscribe function.
   */
  subscribeBeforeDestroy(callback) {
    if (typeof callback !== 'function') return () => {};
    this._beforeDestroyListeners.add(callback);
    return () => this._beforeDestroyListeners.delete(callback);
  }

  _notifyListeners(change) {
    for (const callback of this._listeners) {
      try {
        callback(change);
      } catch (error) {
        console.warn('[Data] listener error:', error);
      }
    }
  }

  _notifyVisibilityRequest(change) {
    for (const callback of this._visibilityRequestListeners) {
      try {
        callback(change);
      } catch (error) {
        console.warn('[Data] visibility request listener error:', error);
      }
    }
  }

  async _visibilityBlockReason(change) {
    for (const callback of this._visibilityGuards) {
      try {
        const result = await callback(change);
        if (typeof result === 'string' && result.trim()) return result.trim();
        if (result && typeof result.reason === 'string' && result.reason.trim()) {
          return result.reason.trim();
        }
      } catch (error) {
        console.warn('[Data] visibility guard error:', error);
      }
    }
    // After the guards, not before: the shell's guard may WAIT for the
    // deployment to say what it withholds (src/main.js), and this is the read
    // that has to see the answer. Switching a withheld layer OFF is never refused.
    if (change?.enabled && this._withheldLayerIds.has(change.layerId)) {
      return this.withheldLayerReason(change.layerId);
    }
    return null;
  }

  /**
   * Build the toggle panel UI inside the given container element.
   */
  buildTogglePanel(container) {
    this._toggleContainer = container;
    this._restoreCollapsedCategories();
    this._renderToggles();
  }

  /**
   * Tell the panel where the camera is looking, so controls with a territory
   * can say whether they have anything here.
   *
   * REPAINTS ONLY WHEN THE ANSWER CHANGED. This is called on every camera
   * settle, and the panel is the most expensive DOM in the app to rebuild; a
   * pan across Paris must not cost one. `coverageSignature` folds every row of
   * `layerCoverage.js` into a string, so "did any control change territory"
   * is one string compare.
   *
   * @param {?{south:number, west:number, north:number, east:number}} view
   * @returns {boolean} Whether the change was worth a repaint.
   */
  setCoverageView(view) {
    this._coverageView = view || null;
    const signature = coverageSignature(this._coverageView);
    if (signature === this._coverageSignature) return false;
    // THE SIGNATURE IS COMMITTED ONLY IF THE PANEL ACTUALLY PAINTED.
    //
    // `_refreshTogglePanel` declines while the document is hidden and defers to
    // the visibilitychange pass. Recording the signature anyway would tell the
    // NEXT call "nothing changed" — so a reader who flew from Tokyo to Paris in
    // a background tab came back to a strip still composed for Tokyo, with the
    // Paris chips missing and no event left that would bring them.
    const painted = this._refreshTogglePanel();
    if (painted) this._coverageSignature = signature;
    return painted;
  }

  /**
   * Install the surface that briefs a reader before a territorial layer starts.
   *
   * `ask` is asked for a DECISION, never told what to do: it resolves `'goto'`
   * (fly to the layer's territory and switch it on), `'here'` (switch it on
   * where we stand) or anything else (do nothing). `flyTo` performs the
   * flight. Both verbs stay on the shell side, which is what lets the flight
   * reuse the app's own "go to this city" path — the same one a city pill
   * runs — instead of this module growing a camera of its own.
   *
   * @param {?{ask: function(object): (string|Promise<string>), flyTo?: function(string): any}} surface
   * @returns {void}
   */
  setCoverageBriefingHandler(surface) {
    this._coverageBriefingHandler = typeof surface?.ask === 'function' ? surface : null;
  }

  /**
   * A layer's territory relative to the current camera.
   * @param {string} layerId Registered layer id.
   * @returns {?('in'|'out'|'dark')} Null when the layer claims no territory.
   */
  coverageStateFor(layerId) {
    return layerCoverageState(layerId, this._coverageView);
  }

  /**
   * Whether switching this layer on deserves a card first.
   *
   * Three conditions, and dropping any one of them makes the card a nuisance:
   * the layer has briefing copy at all, the shell can show it, and the camera
   * is somewhere the layer cannot draw. That last one is what keeps the card
   * quiet for the reader who is already over Paris and pressed the chip
   * knowing exactly what they wanted — for them the card would be an
   * interruption between a click and its result.
   *
   * @param {string} layerId Registered layer id.
   * @returns {boolean}
   */
  _shouldBriefCoverage(layerId) {
    if (!this._coverageBriefingHandler) return false;
    const entry = layerCoverageFor(layerId);
    if (!entry?.brief) return false;
    return this.coverageStateFor(layerId) === 'out';
  }

  /**
   * Where switching this layer on should take the camera, if anywhere.
   *
   * `dark` deliberately yields nothing. A national layer inside a hole is not
   * somewhere to fly AWAY from — it draws everywhere else in the country, and
   * teleporting a reader out of Paris because DIRIF publishes nothing would
   * answer a question they did not ask.
   *
   * @param {string} layerId Registered layer id.
   * @returns {?string} Preset city id, or null.
   */
  _coverageFlightFor(layerId) {
    if (typeof this._coverageBriefingHandler?.flyTo !== 'function') return null;
    const entry = layerCoverageFor(layerId);
    if (!entry?.goto) return null;
    return this.coverageStateFor(layerId) === 'out' ? entry.goto : null;
  }

  /**
   * Run the briefing and act on what the reader chose.
   *
   * The layer is enabled BEFORE the flight, not after: every territorial layer
   * here loads off its own `moveEnd`, so arming it first means the data is in
   * hand as the camera lands rather than one debounce later.
   *
   * @param {string} layerId Registered layer id.
   * @returns {Promise<void>}
   */
  async _runCoverageBriefing(layerId) {
    const entry = layerCoverageFor(layerId);
    const surface = this._coverageBriefingHandler;
    if (!entry || !surface) return;
    let choice = null;
    try {
      choice = await surface.ask({
        layerId,
        chip: entry.chip,
        where: entry.where,
        goto: entry.goto || null,
        brief: entry.brief,
        layerName: this.layers.get(layerId)?.module?.name || layerId,
      });
    } catch (error) {
      // A briefing surface that throws must not swallow the reader's click.
      // Falling through to the plain toggle is the behaviour they would have
      // got if the card had never been built.
      console.warn(`[Data] ${layerId} coverage briefing failed:`, error);
      choice = 'here';
    }
    if (choice !== 'goto' && choice !== 'here') return;
    await this.setEnabled(layerId, true, { origin: 'user' })
      .catch((error) => console.warn(`[Data] ${layerId} briefing enable error:`, error));
    if (choice === 'goto' && entry.goto && typeof surface.flyTo === 'function') {
      try {
        await surface.flyTo(entry.goto);
      } catch (error) {
        console.warn(`[Data] ${layerId} coverage flight failed:`, error);
      }
    }
  }

  /**
   * Paint the panel: one collapsible group per category when the manager was
   * sealed with a category list, the historical flat list otherwise.
   *
   * The flat branch is not a leftover. `getAll()` already contracts that a
   * manager sealed without a taxonomy reports no category, and the unit tests
   * build exactly such managers; a renderer that assumed groups would make an
   * ungrouped manager unrenderable rather than unstyled.
   * @returns {void}
   */
  _renderToggles() {
    if (!this._toggleContainer) return;
    this._toggleContainer.innerHTML = '';
    // The switched-on rows, pinned to the top of the scroller. Built BEFORE the
    // list — in both branches — so it is the first thing in the container and
    // CSS can make it sticky. See `_buildActiveStrip`.
    this._toggleContainer.appendChild(this._buildActiveStrip());

    const categories = this._registrationCategories;
    if (!categories) {
      for (const layer of this.getAll()) {
        if (!layer.showInTogglePanel) continue;
        this._toggleContainer.appendChild(this._buildToggleRow(layer));
      }
      this._notifyPanelPaint(true);
      return;
    }

    const rail = this._panelLayout === 'rail';
    for (const group of this._groupedPanelLayers()) {
      // A group whose every member is hidden — a coordinator-only category, or
      // one whose layers all opted out — draws no header. An empty accordion
      // section is a promise of content that is not there.
      if (!group.layers.length) continue;

      // The rail has no collapsed group: see `setPanelLayout`.
      const collapsed = !rail && this._collapsedCategories.has(group.id);
      const bodyId = `data-category-body-${group.id}`;

      const section = document.createElement('div');
      section.className = collapsed ? 'data-category collapsed' : 'data-category';
      section.dataset.categoryId = group.id;

      // The caret glyph is in the markup rather than a CSS pseudo-element so
      // the header still reads as expandable if the stylesheet fails to load;
      // CSS only rotates it. On the rail the header opens nothing — it names
      // the group in the search results — so it is a heading with no caret.
      const header = document.createElement(rail ? 'div' : 'button');
      header.className = 'data-category-header';
      if (rail) {
        header.setAttribute('role', 'heading');
        header.setAttribute('aria-level', '3');
      } else {
        header.type = 'button';
        header.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        header.setAttribute('aria-controls', bodyId);
      }
      header.innerHTML = (rail ? '' : '<span class="data-category-caret" aria-hidden="true">▾</span>')
        + `<span class="data-category-icon" aria-hidden="true">${group.icon || ''}</span>`
        + `<span class="data-category-label">${group.label}</span>`;

      const headerCount = document.createElement('span');
      headerCount.className = 'data-category-count';
      header.appendChild(headerCount);

      const body = document.createElement('div');
      body.className = 'data-category-body';
      body.id = bodyId;
      body.hidden = collapsed;
      for (const layer of group.layers) body.appendChild(this._buildToggleRow(layer));

      if (!rail) header.addEventListener('click', () => {
        const nowCollapsed = !this._collapsedCategories.has(group.id);
        if (nowCollapsed) this._collapsedCategories.add(group.id);
        else this._collapsedCategories.delete(group.id);
        header.setAttribute('aria-expanded', nowCollapsed ? 'false' : 'true');
        section.classList.toggle('collapsed', nowCollapsed);
        body.hidden = nowCollapsed;
        this._saveCollapsedCategories();
      });

      section.appendChild(header);
      section.appendChild(body);
      this._syncCategoryHeader(section, group);
      this._toggleContainer.appendChild(section);
    }
    this._notifyPanelPaint(true);
  }

  /**
   * The strip of currently-lit rows, one chip each, pinned above the list.
   *
   * SWITCHING A LAYER ON IS ONE CLICK; SWITCHING THE PREVIOUS ONE OFF WAS A
   * SEARCH. The panel is 59 rows in seven groups, so the row a reader wants to
   * darken is almost never the one under their cursor — they had to remember
   * which group it was filed under and scroll back to it, and the friction fell
   * entirely on the one action that costs nothing to perform and everything to
   * find. The strip inverts that: what is ON is a short list by definition, so
   * it fits above the fold and stays there while the list scrolls under it.
   *
   * The chips are built empty and filled by {@link _syncActiveStrip}, which
   * runs on the ordinary refresh — the strip is a VIEW of layer state, not a
   * second copy of it, so nothing here has to be told when a row changes.
   *
   * @returns {object} The strip element, already wired.
   */
  _buildActiveStrip() {
    const strip = document.createElement('div');
    strip.className = 'data-active-strip';
    strip.setAttribute('role', 'group');
    const m = messages();
    strip.setAttribute('aria-label', m.strip.ariaLabel);
    // Hidden until something is on, so a panel at rest looks exactly as it did.
    strip.hidden = true;

    const head = document.createElement('div');
    head.className = 'data-active-head';

    const label = document.createElement('span');
    label.className = 'data-active-label';
    label.textContent = m.strip.heading;

    const count = document.createElement('span');
    count.className = 'data-active-count';
    count.textContent = '0';

    const clear = document.createElement('button');
    clear.className = 'data-active-clear';
    clear.type = 'button';
    clear.textContent = m.strip.clear;
    clear.title = m.strip.clearTitle;
    // Shown from two rows up. With one chip on the strip it would be a second
    // button that does exactly what the chip beside it does.
    clear.hidden = true;
    clear.addEventListener('click', () => {
      clear.disabled = true;
      void this.turnOffPanelRows().finally(() => { clear.disabled = false; });
    });

    head.appendChild(label);
    head.appendChild(count);
    head.appendChild(clear);

    const chips = document.createElement('div');
    chips.className = 'data-active-chips';

    strip.appendChild(head);
    strip.appendChild(chips);
    this._syncActiveStrip(strip);
    return strip;
  }

  /**
   * Reconcile the strip against live state: one chip per lit row.
   *
   * CHIPS ARE KEPT, NOT REBUILT. This runs on every panel refresh — a stats
   * tick, a camera settle — and rebuilding would destroy the button under the
   * reader's cursor several times a second, taking keyboard focus and the
   * hover state with it.
   *
   * NEW CHIPS ARE APPENDED, so the strip reads in the order the reader
   * switched things on. That is the order the friction is in: the layer they
   * are about to regret is the one at the LEFT, the one they just added is at
   * the right.
   *
   * @param {object} strip The strip element.
   * @param {Array<object>} [layers] Pre-computed `getAll()` projection, so the
   *   ordinary refresh pass does not project the registry a second time.
   * @returns {void}
   */
  _syncActiveStrip(strip, layers) {
    if (!strip) return;
    const list = strip.querySelector?.('.data-active-chips');
    if (!list) return;
    const m = messages();
    const active = this._panelRowLayers(layers).filter((layer) => this._rowEnabled(layer.id));

    writeProperty(strip, 'hidden', active.length === 0);
    writeText(strip.querySelector('.data-active-count'), String(active.length));
    writeProperty(strip.querySelector('.data-active-clear'), 'hidden', active.length < 2);

    const stale = new Map();
    for (const node of [...(list.children || [])]) {
      if (node.dataset?.activeLayerId) stale.set(node.dataset.activeLayerId, node);
    }

    for (const layer of active) {
      let chip = stale.get(layer.id);
      stale.delete(layer.id);
      if (!chip) {
        chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'data-active-chip';
        // NOT `data-layer-id`. That attribute addresses a ROW — the voice
        // surface scrolls to `#data-toggles [data-layer-id=…]` and the phone
        // shell hangs a badge off the first match — and a chip carrying it
        // would be found first and decorated instead of the row.
        chip.dataset.activeLayerId = layer.id;
        const name = document.createElement('span');
        name.className = 'data-active-chip-name';
        const cross = document.createElement('span');
        cross.className = 'data-active-chip-x';
        cross.textContent = '×';
        cross.setAttribute('aria-hidden', 'true');
        chip.appendChild(name);
        chip.appendChild(cross);
        chip.addEventListener('click', () => { void this._turnRowOff(layer.id, chip); });
        list.appendChild(chip);
      }
      const displayName = this._displayName(layer);
      writeText(chip.querySelector('.data-active-chip-name'), displayName);
      // A row mid-transition cannot be asked to move again; the button that
      // owns the transition is the one on the row, and this one says so.
      const transitioning = layer.lifecycleState === 'enabling' || layer.lifecycleState === 'disabling';
      writeProperty(chip, 'disabled', transitioning);
      chip.classList?.toggle?.('transitioning', transitioning);
      writeProperty(chip, 'title', m.strip.chipTitle(displayName));
      writeAttribute(chip, 'aria-label', m.strip.chipAriaLabel(displayName));
    }
    for (const node of stale.values()) node.remove();
  }

  /**
   * The tiles, selects and hint a row draws under itself (`rowTiles`),
   * reconciled in place like the chips — the click that pressed a tile
   * repaints the row, and a rebuilt button would drop the keyboard focus.
   * @param {HTMLElement} container The row's `.data-toggle-controls`.
   * @param {Array<{key: string, label: string, title: string, icon?: ?string,
   *   blurb?: string, active: boolean}>} tiles
   * @param {Array<object>} selects
   * @param {string} hint
   * @param {?object} [picker] A lit member's menu, from {@link rowPickerOf}.
   * @param {?HTMLElement} [form] The row's form, from {@link _syncRowSections}.
   */
  _syncRowTiles(container, tiles, selects, hint, picker = null, form = null) {
    const hasClass = (node, className) => String(node?.className || '').split(/\s+/).includes(className);
    const children = () => [...(container.children || [])];
    const take = (className) => children().find((node) => hasClass(node, className)) || null;
    // Every row runs through here; only a row with tiles under it has anything
    // to draw or to take down.
    if (!tiles.length && !selects.length && !hint && !picker && !form
        && !children().some((node) => hasClass(node, 'data-row-tiles')
          || hasClass(node, 'data-row-hint') || hasClass(node, 'data-row-picker')
          || hasClass(node, 'data-row-form') || node.dataset?.rowSelect)) return;
    // The form heads the row: it is the row's whole set of controls when a
    // layer publishes one (`rowSections`).
    const desired = form ? [form] : [];

    let menu = take('data-row-picker');
    if (picker) {
      menu = this._syncRowPicker(menu, picker);
      desired.push(menu);
    }

    let grid = take('data-row-tiles');
    if (tiles.length) {
      if (!grid) {
        grid = document.createElement('div');
        grid.className = 'data-row-tiles';
      }
      // Tiles with a glyph are LINES (`rowTiles` in layerFusions.js).
      const listed = tiles.some((tile) => tile.icon);
      grid.classList.toggle('is-list', listed);
      const stale = new Map([...(grid.children || [])].map((node) => [node.dataset.rowTile, node]));
      const buttons = [];
      for (const tile of tiles) {
        let button = stale.get(tile.key);
        stale.delete(tile.key);
        if (!button) {
          button = document.createElement('button');
          button.type = 'button';
          button.className = 'data-row-tile';
          button.dataset.rowTile = tile.key;
        }
        if (listed) this._fillRowTileLine(button, tile);
        else writeText(button, tile.label);
        writeProperty(button, 'title', tile.title || '');
        button.classList.toggle('active', Boolean(tile.active));
        writeAttribute(button, 'aria-pressed', tile.active ? 'true' : 'false');
        buttons.push(button);
      }
      reorderChildren(grid, buttons);
      desired.push(grid);
    }

    for (const select of selects) {
      const id = `${select.layerId}:${select.param}`;
      let wrap = children().find((node) => node.dataset?.rowSelect === id) || null;
      if (!wrap) {
        wrap = document.createElement('label');
        wrap.className = 'data-row-select-wrap';
        wrap.dataset.rowSelect = id;
        const caption = document.createElement('span');
        caption.className = 'data-row-select-label';
        const field = document.createElement('select');
        field.className = 'data-row-select';
        wrap.appendChild(caption);
        wrap.appendChild(field);
      }
      const [caption, field] = wrap.children;
      writeText(caption, select.label || '');
      field.dataset.selectLayer = select.layerId;
      field.dataset.selectParam = select.param;
      if (select.fanOut === true) field.dataset.selectFanOut = '1';
      else delete field.dataset.selectFanOut;
      writeProperty(field, 'title', select.title || '');
      const signature = select.options.map((option) => `${option.value}=${option.label}`).join('|');
      if (field.dataset.options !== signature) {
        const options = select.options.map((option) => {
          const node = document.createElement('option');
          node.value = String(option.value);
          node.textContent = option.label;
          return node;
        });
        if (typeof field.replaceChildren === 'function') field.replaceChildren(...options);
        field.dataset.options = signature;
      }
      if (field.value !== String(select.value)) field.value = String(select.value);
      desired.push(wrap);
    }

    let note = take('data-row-hint');
    if (hint) {
      if (!note) {
        note = document.createElement('div');
        note.className = 'data-row-hint';
      }
      writeText(note, hint);
      desired.push(note);
    }

    // The chips of the strip, if any, keep their place after these.
    const chips = children().filter((node) => node.dataset?.chipId);
    reorderChildren(container, [...desired, ...chips]);
  }

  /**
   * One row tile drawn as a LINE: its glyph, its name over what it shows, and
   * a round light lit with it. Built once per button and then only rewritten,
   * like the rest of the strip.
   * @param {HTMLElement} button
   * @param {{label: string, icon?: ?string, blurb?: string}} tile
   */
  _fillRowTileLine(button, tile) {
    let name = button.querySelector?.('.data-row-tile-name') || null;
    let blurb = button.querySelector?.('.data-row-tile-blurb') || null;
    if (!name) {
      const icon = document.createElement('span');
      icon.className = 'data-row-tile-icon';
      icon.setAttribute('aria-hidden', 'true');
      const words = document.createElement('span');
      words.className = 'data-row-tile-words';
      name = document.createElement('span');
      name.className = 'data-row-tile-name';
      blurb = document.createElement('span');
      blurb.className = 'data-row-tile-blurb';
      words.append(name, blurb);
      const light = document.createElement('span');
      light.className = 'data-row-tile-light';
      light.setAttribute('aria-hidden', 'true');
      button.replaceChildren(icon, words, light);
    }
    if (tile.icon) setCssVar(button, '--row-tile-icon', `url("${tile.icon}")`);
    writeText(name, tile.label);
    writeText(blurb, tile.blurb || '');
    writeProperty(blurb, 'hidden', !tile.blurb);
  }

  /**
   * The picker at the head of a row: a native `<select>` for the keyboard and
   * the screen reader, laid over a face that prints the choice the way the
   * mock does — a glyph, the name, its code in a small box.
   * @param {?HTMLElement} wrap The node drawn last pass, if any.
   * @param {object} picker From {@link rowPickerOf}, with its `layerId`.
   * @returns {HTMLElement}
   */
  _syncRowPicker(wrap, picker) {
    if (!wrap) {
      wrap = document.createElement('label');
      wrap.className = 'data-row-picker';
      const icon = document.createElement('span');
      icon.className = 'data-row-picker-icon';
      icon.setAttribute('aria-hidden', 'true');
      const face = document.createElement('span');
      face.className = 'data-row-picker-name';
      face.setAttribute('aria-hidden', 'true');
      const code = document.createElement('span');
      code.className = 'data-row-picker-code';
      code.setAttribute('aria-hidden', 'true');
      const field = document.createElement('select');
      field.className = 'data-row-picker-field';
      wrap.append(icon, face, code, field);
    }
    const [icon, face, code, field] = wrap.children;
    wrap.dataset.rowPicker = `${picker.layerId}:${picker.id}`;
    if (picker.icon) setCssVar(wrap, '--row-picker-icon', `url("${picker.icon}")`);
    writeProperty(icon, 'hidden', !picker.icon);
    field.dataset.pickerLayer = picker.layerId;
    field.dataset.pickerId = picker.id;
    writeAttribute(field, 'aria-label', picker.label || picker.placeholder);
    writeProperty(wrap, 'title', picker.title || '');
    // The placeholder is an option of its own, so the menu can say « nothing
    // picked » without claiming the first airport of the list.
    const signature = `${picker.placeholder}|${picker.options.map((option) => `${option.value}=${option.label}`).join('|')}`;
    if (field.dataset.options !== signature) {
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = picker.placeholder;
      blank.disabled = true;
      const options = picker.options.map((option) => {
        const node = document.createElement('option');
        node.value = option.value;
        node.textContent = option.code ? `${option.label} · ${option.code}` : option.label;
        return node;
      });
      if (typeof field.replaceChildren === 'function') field.replaceChildren(blank, ...options);
      field.dataset.options = signature;
    }
    if (field.value !== picker.value) field.value = picker.value;
    const chosen = picker.options.find((option) => option.value === picker.value) || null;
    writeText(face, chosen ? chosen.label : picker.placeholder);
    wrap.classList.toggle('is-empty', !chosen);
    writeText(code, chosen?.code || '');
    writeProperty(code, 'hidden', !chosen?.code);
    return wrap;
  }

  /**
   * The form a row draws under itself (`rowSections`, see
   * {@link rowSectionsOf}), reconciled in place and keyed by section: the
   * click that pressed a choice repaints the row, and a rebuilt button would
   * drop the keyboard focus — or close the disclosure the reader opened.
   * @param {HTMLElement} container The row's `.data-toggle-controls`.
   * @param {Array<object>} sections Normalised by {@link rowSectionsOf}.
   * @param {string} layerId The layer the form belongs to.
   */
  _syncRowSections(container, sections, layerId) {
    let form = childByClass(container, 'data-row-form');
    if (!sections.length) return null;
    if (!form) {
      form = document.createElement('div');
      form.className = 'data-row-form';
    }
    const stale = new Map([...(form.children || [])].map((node) => [node.dataset.rowSection, node]));
    const nodes = [];
    for (const section of sections) {
      let node = stale.get(section.key) || null;
      stale.delete(section.key);
      // A section that changed KIND is a different control: rebuilt, not bent.
      if (node && node.dataset.kind !== section.kind) node = null;
      if (!node) {
        node = document.createElement(section.kind === 'details' ? 'details' : 'div');
        node.dataset.rowSection = section.key;
        node.dataset.kind = section.kind;
      }
      writeProperty(node, 'className', `data-row-section is-${section.kind}${section.ruled ? ' is-ruled' : ''}`);
      if (section.kind === 'place') this._fillRowPlace(node, section);
      else if (section.kind === 'choices') this._fillRowChoices(node, section);
      else if (section.kind === 'details') this._fillRowDetails(node, section);
      else this._fillRowSelect(node, section, layerId);
      nodes.push(node);
    }
    reorderChildren(form, nodes);
    return form;
  }

  /**
   * The caption at the head of a section, created once and kept first.
   * @param {HTMLElement} node
   * @param {string} text
   * @param {string} [tag] `summary` for a disclosure.
   * @returns {?HTMLElement}
   */
  _rowSectionCaption(node, text, tag = 'div') {
    let caption = childByClass(node, 'data-row-section-caption');
    if (!caption && text) {
      caption = document.createElement(tag);
      caption.className = 'data-row-section-caption';
      reorderChildren(node, [caption, ...(node.children || [])]);
    }
    if (caption) {
      writeText(caption, text);
      writeProperty(caption, 'hidden', !text);
    }
    return caption;
  }

  /**
   * `place`: the caption, the point in one or two lines under a pin, the
   * button, and — while its action is armed — the hint saying what to do next.
   * @param {HTMLElement} node
   * @param {object} section
   */
  _fillRowPlace(node, section) {
    if (!childByClass(node, 'data-row-place-where')) {
      const where = document.createElement('div');
      where.className = 'data-row-place-where';
      const pin = document.createElement('span');
      pin.className = 'data-row-place-pin';
      pin.setAttribute('aria-hidden', 'true');
      const lines = document.createElement('span');
      lines.className = 'data-row-place-lines';
      where.append(pin, lines);
      const actions = document.createElement('div');
      actions.className = 'data-row-place-actions';
      const hint = document.createElement('div');
      hint.className = 'data-row-place-hint';
      hint.setAttribute('role', 'status');
      node.append(where, actions, hint);
    }
    this._rowSectionCaption(node, section.caption);
    const where = childByClass(node, 'data-row-place-where');
    const lines = childByClass(where, 'data-row-place-lines');
    const lineNodes = section.lines.map((line, index) => {
      const child = lines.children[index] || document.createElement('span');
      writeProperty(child, 'className', index === 0 ? 'data-row-place-line is-first' : 'data-row-place-line');
      writeText(child, line);
      return child;
    });
    reorderChildren(lines, lineNodes);
    writeProperty(where, 'hidden', !section.lines.length);
    const actions = childByClass(node, 'data-row-place-actions');
    const buttons = [section.action, section.secondary].filter(Boolean).map((action, index) => {
      let button = [...(actions.children || [])].find((child) => child.dataset.rowAction === action.id) || null;
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.dataset.rowAction = action.id;
      }
      button.dataset.rowSection = section.key;
      writeProperty(button, 'className', `data-row-action ${index === 0 ? 'is-primary' : 'is-quiet'}`
        + (action.pressed ? ' is-pressed' : ''));
      writeText(button, action.label);
      writeProperty(button, 'title', action.title || '');
      writeAttribute(button, 'aria-pressed', action.pressed ? 'true' : 'false');
      return button;
    });
    reorderChildren(actions, buttons);
    const hint = childByClass(node, 'data-row-place-hint');
    writeText(hint, section.hint || '');
    writeProperty(hint, 'hidden', !section.hint);
  }

  /**
   * `choices`: a caption over one segmented row; tiles when every option
   * carries a glyph. The pressed option is filled in the accent.
   * @param {HTMLElement} node
   * @param {object} section
   */
  _fillRowChoices(node, section) {
    this._rowSectionCaption(node, section.caption);
    let group = childByClass(node, 'data-row-choices');
    if (!group) {
      group = document.createElement('div');
      group.setAttribute('role', 'group');
      node.appendChild(group);
    }
    writeProperty(group, 'className', `data-row-choices${section.tiles ? ' is-tiles' : ''}`);
    writeAttribute(group, 'aria-label', section.caption || '');
    const stale = new Map([...(group.children || [])].map((child) => [child.dataset.choice, child]));
    const buttons = section.options.map((option) => {
      let button = stale.get(option.id) || null;
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.dataset.choice = option.id;
        const icon = document.createElement('span');
        icon.className = 'data-row-choice-icon';
        icon.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.className = 'data-row-choice-label';
        button.append(icon, label);
      }
      button.dataset.rowSection = section.key;
      const [icon, label] = button.children;
      if (option.icon) setCssVar(icon, '--row-choice-icon', `url("${option.icon}")`);
      writeProperty(icon, 'hidden', !option.icon);
      writeText(label, option.label);
      writeProperty(button, 'className', `data-row-choice${option.active ? ' active' : ''}`);
      writeProperty(button, 'title', option.title || '');
      writeAttribute(button, 'aria-pressed', option.active ? 'true' : 'false');
      return button;
    });
    reorderChildren(group, buttons);
  }

  /**
   * `details`: a native disclosure, so the keyboard and the screen reader get
   * the real control; only its text is rewritten, never its open state.
   * @param {HTMLElement} node A `<details>`.
   * @param {object} section
   */
  _fillRowDetails(node, section) {
    this._rowSectionCaption(node, section.caption, 'summary');
    let body = childByClass(node, 'data-row-details-body');
    if (!body) {
      body = document.createElement('div');
      body.className = 'data-row-details-body';
      node.appendChild(body);
    }
    const lines = section.lines.map((line, index) => {
      const child = body.children[index] || document.createElement('p');
      writeText(child, line);
      return child;
    });
    reorderChildren(body, lines);
  }

  /**
   * `select`: one line, the caption then the menu. The menu is the row's own
   * `.data-row-select`, so the change reaches the layer by the path the
   * permits' « Période » already takes.
   * @param {HTMLElement} node
   * @param {object} section
   * @param {string} layerId
   */
  _fillRowSelect(node, section, layerId) {
    let wrap = childByClass(node, 'data-row-select-line');
    if (!wrap) {
      wrap = document.createElement('label');
      wrap.className = 'data-row-select-line';
      const caption = document.createElement('span');
      caption.className = 'data-row-select-line-caption';
      const menu = document.createElement('select');
      menu.className = 'data-row-select';
      wrap.append(caption, menu);
      node.appendChild(wrap);
    }
    const [caption, field] = wrap.children;
    writeText(caption, section.caption);
    field.dataset.selectLayer = layerId;
    field.dataset.selectParam = section.param;
    writeProperty(field, 'title', section.title || '');
    const signature = section.options.map((option) => `${option.value}=${option.label}`).join('|');
    if (field.dataset.options !== signature) {
      const options = section.options.map((option) => {
        const child = document.createElement('option');
        child.value = option.value;
        child.textContent = option.label;
        return child;
      });
      if (typeof field.replaceChildren === 'function') field.replaceChildren(...options);
      field.dataset.options = signature;
    }
    if (field.value !== section.value) field.value = section.value;
  }

  /**
   * A press inside a row's form: a choice sends its params, an action its
   * params or its id — both read off the LIVE descriptor, never the button,
   * so a stale row cannot apply a choice the layer no longer offers.
   * @param {object} layer `getAll()` projection for the row.
   * @param {HTMLElement} target The element pressed.
   * @returns {boolean} True when the press belonged to the form.
   */
  _pressRowSection(layer, target) {
    const choice = target?.closest?.('.data-row-choice[data-choice]');
    const action = choice ? null : target?.closest?.('.data-row-action[data-row-action]');
    const pressed = choice || action;
    if (!pressed) return false;
    const sections = rowSectionsOf(this._composedRowControls(layer)?.rowSections);
    const section = sections.find((entry) => entry.key === pressed.dataset.rowSection);
    if (!section) return true;
    if (choice) {
      const option = section.options?.find((entry) => entry.id === choice.dataset.choice);
      if (option && !option.active) this.setLayerParams(layer.id, option.params, { origin: 'user' });
      return true;
    }
    const chosen = [section.action, section.secondary].find((entry) => entry?.id === action.dataset.rowAction);
    if (!chosen) return true;
    if (chosen.params) {
      this.setLayerParams(layer.id, chosen.params, { origin: 'user' });
      return true;
    }
    try {
      this.layers.get(layer.id)?.module?.rowAction?.(chosen.id);
    } catch (error) {
      console.warn(`[Data] ${layer.id} row action error:`, error);
    }
    this._refreshTogglePanel();
    return true;
  }


  /**
   * Switch one row off from the strip, with the chip as its own busy light.
   * @param {string} layerId Primary layer id of the row.
   * @param {?object} chip The chip that was pressed.
   * @returns {Promise<void>}
   */
  async _turnRowOff(layerId, chip) {
    if (chip) chip.disabled = true;
    try {
      await this._setRowEnabled(layerId, false);
    } catch (error) {
      console.warn(`[Data] ${layerId} active-chip off error:`, error);
    } finally {
      // Unconditional, and it matters on the path where it looks pointless: a
      // turn-off that SUCCEEDED has already taken this chip off the strip, so
      // the write lands on a detached node and costs nothing — while a
      // turn-off that FAILED left the chip in place, and that is the one the
      // reader has to be able to press again.
      if (chip) chip.disabled = false;
    }
  }

  /**
   * The panel's rows as a surface OUTSIDE the panel reads them: the phone's
   * row of layer chips under its search bar (`src/phoneLayerChips.js`).
   *
   * A projection, never a second copy of layer state — the same one the
   * active strip reads, with the same two filters on what owns a row.
   *
   * @returns {Array<{id: string, label: string, icon: ?string,
   *   iconGlyph: ?string, enabled: boolean, transitioning: boolean}>}
   */
  getPanelRowStates() {
    return this._panelRowLayers().map((layer) => ({
      id: layer.id,
      label: this._displayName(layer),
      icon: layer.icon ?? null,
      iconGlyph: layer.iconGlyph ?? null,
      enabled: this._rowEnabled(layer.id),
      transitioning: layer.lifecycleState === 'enabling' || layer.lifecycleState === 'disabling',
    }));
  }

  /**
   * Switch a whole row, exactly as its own toggle button does: the direction
   * is read from the primary, and companions travel with it.
   * @param {string} layerId Primary layer id of the row.
   * @returns {Promise<void>}
   */
  toggleRow(layerId) {
    if (!this.layers.has(layerId)) return Promise.resolve();
    return this._setRowEnabled(layerId, !this.isEnabled(layerId));
  }

  /**
   * Switch off every row the panel shows as lit — the strip's "TOUT ÉTEINDRE".
   *
   * ROWS, NOT LAYERS. A coordinator with no row of its own is not something
   * the reader switched on and not something they can switch back on, so a
   * sweep that took it down would leave the panel unable to undo itself.
   * Companions travel with their primary through `_setRowEnabled`.
   *
   * @returns {Promise<string[]>} The row ids that were asked to go dark.
   */
  turnOffPanelRows() {
    const active = this._panelRowLayers().filter((layer) => this._rowEnabled(layer.id));
    return Promise.all(active.map((layer) => this._setRowEnabled(layer.id, false)
      .catch((error) => { console.warn(`[Data] ${layer.id} sweep off error:`, error); })))
      .then(() => active.map((layer) => layer.id));
  }

  /**
   * The layers that own a row in the panel, in `getAll()` order.
   *
   * Deliberately NOT `_groupedPanelLayers()`: that one exists to place rows
   * inside their categories, and the strip has no categories. The two filters
   * it shares are the ones that decide whether a row exists at all — a module
   * that opted out, and a companion whose control is a chip on somebody else's
   * row.
   *
   * @param {Array<object>} [layers] Pre-computed `getAll()` projection.
   * @returns {Array<object>} Row layers, possibly empty.
   */
  _panelRowLayers(layers) {
    return (layers || this.getAll()).filter((layer) => layer.showInTogglePanel
      && !this._registrationTaxonomy?.get(layer.id)?.fusedInto);
  }

  /**
   * Put a handful of layers in a synthetic group at the TOP of the panel.
   *
   * THE ONLY CALLER IS THE PHONE SHELL, and the reason is a number: 59 rows in
   * seven groups is an inventory, and the first screen of a 390 px phone has
   * room for eight rows. A reader who has to scroll a taxonomy before they can
   * switch anything on concludes the app has nothing for them.
   *
   * THEY ARE MOVED, NOT COPIED. A duplicated row would draw a second toggle
   * button for the same layer, and only one of the two would ever be
   * synchronised — `_syncToggleButton` is closed over one specific element at
   * build time, so the twin would sit at OFF under a layer that is on.
   *
   * @param {string[]|null} ids - Layer ids, in the order they should appear;
   *   null or empty removes the group.
   * @returns {void}
   */
  setPanelFeaturedLayers(ids) {
    const list = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [];
    this._featuredPanelLayerIds = list.length ? list : null;
    this._renderToggles();
  }

  /**
   * Project the panel-visible layers into their categories, in category order
   * and — within a group — in taxonomy order rather than registration order.
   *
   * Registration order is the accident the taxonomy exists to replace, so
   * reading it back here would reintroduce it inside every group.
   * @returns {Array<{id: string, label: string, icon: string, layers: object[]}>} Groups.
   */
  _groupedPanelLayers() {
    const categories = this._registrationCategories || [];
    const byId = new Map(this.getAll().map((layer) => [layer.id, layer]));
    const buckets = new Map(categories.map((category) => [category.id, []]));
    for (const [id, entry] of this._registrationTaxonomy || []) {
      const layer = byId.get(id);
      // `showInTogglePanel` stays the single gate, exactly as in the flat path:
      // the module decides whether it has a row, the taxonomy decides where.
      if (!layer?.showInTogglePanel) continue;
      // A fused companion has no row of its own — it is a chip on its
      // primary's row. Skipping it here, and not in the module, is what keeps
      // the merge a product decision in one table rather than 23 edits.
      if (entry.fusedInto) continue;
      buckets.get(entry.category)?.push(layer);
    }
    const groups = categories.map((category) => ({
      id: category.id,
      label: category.label,
      shortLabel: category.shortLabel,
      icon: category.icon,
      glyph: category.glyph,
      layers: buckets.get(category.id) || [],
    }));
    const featuredIds = this._featuredPanelLayerIds;
    if (!featuredIds) return groups;

    // Order comes from the FEATURED LIST, not from the taxonomy: the list is a
    // ranking, and re-sorting it into category order would bury the reason it
    // exists. An id naming a layer that has no row (never registered, fused
    // into another, opted out) is skipped in silence — the list is a product
    // decision written by hand, and a phone is not where a typo should become
    // a missing panel.
    const featured = [];
    const claimed = new Set();
    for (const id of featuredIds) {
      const layer = byId.get(id);
      if (!layer?.showInTogglePanel) continue;
      if (this._registrationTaxonomy?.get(id)?.fusedInto) continue;
      if (claimed.has(id)) continue;
      claimed.add(id);
      featured.push(layer);
    }
    if (!featured.length) return groups;
    for (const group of groups) {
      group.layers = group.layers.filter((layer) => !claimed.has(layer.id));
    }
    return [{ id: 'featured', label: messages().panel.featured, icon: '★', layers: featured }, ...groups];
  }

  /**
   * Update one group header's "n/m ON" tally from live layer state.
   * @param {object} section Group element.
   * @param {{id: string, layers: object[]}} group Group projection.
   * @returns {void}
   */
  _syncCategoryHeader(section, group) {
    const countEl = section?.querySelector?.('.data-category-count');
    if (!countEl) return;
    const enabled = group.layers.filter((layer) => layer.enabled).length;
    writeText(countEl, messages().panel.categoryCount(enabled, group.layers.length));
    section.classList?.toggle?.('has-active', enabled > 0);
  }

  /** @returns {string} Versioned storage key for the collapsed-group set. */
  _collapsedCategoriesStorageKey() {
    return 'godsEyeView.v1.dataLayerCategoriesCollapsed';
  }

  /**
   * Restore which groups the visitor last left closed.
   *
   * Every group opens by default. A first visit that showed eight closed
   * headers would hide all 31 datasets behind a second click and read as an
   * empty product; the grouping is there to make a long list scannable, not to
   * make it disappear.
   * @returns {void}
   */
  _restoreCollapsedCategories() {
    this._collapsedCategories = new Set();
    try {
      const raw = globalThis.localStorage?.getItem(this._collapsedCategoriesStorageKey());
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const id of parsed) if (typeof id === 'string') this._collapsedCategories.add(id);
      }
    } catch {
      // Storage unavailable or corrupt: every group opens, which is the default.
    }
  }

  /** @returns {void} */
  _saveCollapsedCategories() {
    try {
      globalThis.localStorage?.setItem(
        this._collapsedCategoriesStorageKey(),
        JSON.stringify([...this._collapsedCategories]),
      );
    } catch {
      // Best effort — a collapsed group that does not survive a reload is a
      // smaller failure than a panel that throws while painting.
    }
  }

  /**
   * Build one layer's row, identically in the flat and grouped renderers.
   * @param {object} layer `getAll()` projection for the layer.
   * @returns {object} The row element.
   */
  _buildToggleRow(layer) {
    const row = document.createElement('div');
    row.className = 'data-toggle-row';
    row.dataset.layerId = layer.id;

    const topRow = document.createElement('div');
    topRow.className = 'data-toggle-top';

    const left = document.createElement('div');
    left.className = 'data-toggle-left';
    // The chip is a SIBLING of .data-name, not part of it: the voice layer
    // reads that element's textContent back as the layer's spoken name, and
    // "Mix électrique FR" is not what anyone calls it.
    // The territory table outranks the taxonomy facet when it has a row. The
    // facet answers "which country", and for a layer whose whole extent is one
    // city that answer is technically true and practically a lie: `fraicheur-fr`
    // is 25 045 Paris trees and it was chipped `FR`, which promises a reader in
    // Bordeaux something nobody built.
    const coverageEntry = layerCoverageFor(layer.id);
    const scopeText = coverageEntry?.chip || layer.tags?.scopeChip || '';
    // A row whose taxonomy states an `iconGlyph` draws a vendored MAP glyph
    // instead of a character, and draws it the way the map key draws a class
    // silhouette: as a MASK, so the panel's own colour paints through it and
    // the icon inherits every state the row already has. An `<img>` would
    // carry its own black-and-white and read as a sticker beside thirty rows
    // of text.
    //
    // The URI travels as a CSS CUSTOM PROPERTY on the row rather than inside
    // the markup below, because custom properties inherit — `.data-icon` picks
    // it up without this method having to reach back into a string it just
    // serialised — and because a data URI interpolated into an `innerHTML`
    // blob is a string nothing here can escape safely.
    if (layer.iconGlyph) {
      row.style?.setProperty?.('--data-icon-glyph', `url("${layer.iconGlyph}")`);
    }
    left.innerHTML = `<span class="data-icon${layer.iconGlyph ? ' has-glyph' : ''}">`
      + `${layer.iconGlyph ? '' : layer.icon}</span>`
      + `<span class="data-name">${this._displayName(layer)}</span>`;
    // Appended as a NODE rather than interpolated into the markup above,
    // because unlike the icon and the name this badge has a live state:
    // `_syncScopeChip` dims it when the camera leaves the layer's territory,
    // and a string in an innerHTML blob is not something a refresh can reach.
    if (scopeText) {
      const badge = document.createElement('span');
      badge.className = 'data-scope-chip';
      badge.textContent = scopeText;
      badge.title = messages().panel.coverageTitle(coverageEntry ? coverageEntry.where : scopeText);
      left.appendChild(badge);
    }

    const right = document.createElement('div');
    right.className = 'data-toggle-right';

    const count = document.createElement('span');
    count.className = 'data-count';
    const rowCount = this._rowCount(layer);
    count.textContent = rowCount ? this._formatCount(rowCount) : '—';

    const toggle = document.createElement('button');
    const painted = this._rowToggleProjection(layer);
    toggle.className = `data-toggle-btn${painted.enabled ? ' active' : ''}`;
    this._syncToggleButton(toggle, painted);
    toggle.addEventListener('click', async () => {
      toggle.disabled = true;
      try {
        // The DIRECTION is read from the primary, which is what the button
        // paints. A row whose primary is off but whose companion a share link
        // left on still reads OFF and still turns the whole subject on — the
        // alternative, reading the group here, would make an OFF-looking
        // button switch everything off.
        //
        // A row whose members are TILES UNDER IT reads the group instead, and
        // paints it too (`_rowToggleProjection`): there the reader puts the
        // primary out with a tile while the row stays on, and a button that
        // read OFF over the zoning it was still drawing would be a switch
        // lying about the map.
        const on = fusionRowTilesFor(layer.id) ? this._rowEnabled(layer.id) : this.isEnabled(layer.id);
        await this._setRowEnabled(layer.id, !on);
      } catch (error) {
        console.warn(`[Data] ${layer.id} toggle error:`, error);
      } finally {
        toggle.disabled = false;
      }
    });

    right.appendChild(count);
    right.appendChild(toggle);
    topRow.appendChild(left);
    topRow.appendChild(right);

    const bottomRow = document.createElement('div');
    bottomRow.className = 'data-toggle-meta';
    bottomRow.textContent = this._buildMetaText(layer);

    row.appendChild(topRow);
    row.appendChild(bottomRow);

    // Optional per-layer sub-controls (chips + color legend). The click
    // listener is delegated and attached once here, so it survives
    // _refreshTogglePanel — which only rewrites the container's contents.
    {
      // The container is built for EVERY row, and that is a fix rather than a
      // simplification. It used to be gated on
      // `typeof module.getRowControls === 'function'`, and at the moment
      // rows are built every module is a lazy STUB — `getRowControls` is
      // deliberately not one of `LAZY_LAYER_CAPABILITIES` (see lazyLayer.js),
      // so the stub does not have it. Rows survived only because they had
      // FUSION COMPANIONS, which opened the same branch. A lazy layer with
      // chips and no companion therefore rendered a row with no container at
      // all, and since `_refreshTogglePanel` only ever fills a container it
      // finds, its chips could never appear later either — measured on
      // `gironde-megafire-2026`, whose five step chips existed in the module
      // and never reached the DOM.
      // An empty container costs one hidden div: `_syncRowControls` sets
      // `container.hidden = chips.length === 0`, so a layer with no controls
      // looks exactly as it did.
      //
      // A layer whose controls settle asynchronously (a chunked catalog load
      // that can also fail) pushes a re-render through this; nothing else
      // would repaint the row before its next scheduled refresh. The
      // companions register the same listener, for the same reason: their
      // chips are painted on THIS row. See `_installRowControlsListener`,
      // which is why it has to be installed a SECOND time after the module
      // behind the row actually loads.
      this._installRowControlsListener(layer.id);
      const controls = document.createElement('div');
      controls.className = 'data-toggle-controls';
      controls.addEventListener('click', (event) => {
        // A tile under the row switches its group of members — see `rowTiles`
        // in layerFusions.js.
        const tile = event.target?.closest?.('.data-row-tile[data-row-tile]');
        if (tile) {
          this._toggleRowTile(layer.id, tile.dataset.rowTile);
          return;
        }
        // The row's form (`rowSections`): a choice or an action.
        if (this._pressRowSection(layer, event.target)) return;
        const button = event.target?.closest?.('.data-toggle-chip');
        if (!button || button.disabled) return;
        // Re-read the live descriptor rather than trusting the rendered
        // chip, so a stale row can never apply an inverted toggle.
        const chip = this._composedRowControls(layer)?.chips
          ?.find((entry) => entry.id === button.dataset.chipId);
        if (!chip) return;
        // Two kinds of chip on one strip, and the descriptor says which:
        // a fusion chip switches a COMPANION LAYER on or off, an option chip
        // applies params to whichever layer published it — the primary, or an
        // enabled companion whose own controls are shown here.
        if (chip.fusionToggle) {
          this._toggleFusionMember(chip.targetLayerId);
          return;
        }
        if (chip.params) {
          const owner = chip.targetLayerId || layer.id;
          this.setLayerParams(owner, chip.params, { origin: 'user' });
          // A chip may declare `fanOut`: see `_offerParamsToRow`.
          if (chip.fanOut) this._offerParamsToRow(owner, chip.params, layer.id);
        }
      });
      // The row's select (« Période »): one param, sent to the layer that
      // published it and offered to the rest of the row when it says so.
      controls.addEventListener('change', (event) => {
        // The row's picker hands the choice to the layer that published it.
        const pick = event.target?.closest?.('.data-row-picker-field');
        if (pick) {
          if (pick.value) {
            this.layers.get(pick.dataset.pickerLayer)?.module?.pickRowOption?.(pick.dataset.pickerId, pick.value);
          }
          return;
        }
        const select = event.target?.closest?.('.data-row-select');
        if (!select) return;
        const owner = select.dataset.selectLayer || layer.id;
        const params = { [select.dataset.selectParam]: select.value };
        this.setLayerParams(owner, params, { origin: 'user' });
        if (select.dataset.selectFanOut === '1') this._offerParamsToRow(owner, params, layer.id);
      });
      row.appendChild(controls);
      this._syncRowControls(controls, layer);
    }

    return row;
  }

  /**
   * What a row's ON/OFF button paints: the primary, or — on a row whose
   * members are tiles under it, when the primary is out and a tile is still
   * lit — the first lit member, so the button says ON while the row draws.
   * @param {object} layer `getAll()` projection for the row's primary.
   * @param {?Array<object>} [layers] This pass's `getAll()`, when the caller has it.
   * @returns {object} A projection `_syncToggleButton` can paint.
   */
  _rowToggleProjection(layer, layers = null) {
    if (layer.enabled || !fusionRowTilesFor(layer.id)) return layer;
    const lit = this._fusionCompanions(layer.id).find((entry) => this.isEnabled(entry.id));
    if (!lit) return layer;
    const projection = (layers || this.getAll()).find((entry) => entry.id === lit.id);
    return projection ? { ...projection, label: layer.label, name: layer.name } : layer;
  }

  /**
   * Press a tile under a row: put its members out when any is lit, light them
   * all when none is.
   *
   * The first member goes the way a chip goes — briefed, or flown to its
   * territory — and the others follow it only if it came on, so a reader who
   * turns the briefing down is not left with half a tile lit.
   * @param {string} rowId The row's primary.
   * @param {string} key The tile's key.
   * @returns {Promise<void>|undefined}
   */
  _toggleRowTile(rowId, key) {
    const tile = fusionRowTilesFor(rowId)?.find((entry) => entry.key === key);
    if (!tile) return undefined;
    const ids = tile.ids.filter((id) => this.layers.has(id) && !this._withheldLayerIds.has(id));
    if (!ids.length) return undefined;
    const warn = (error) => console.warn(`[Data] ${rowId}:${key} tile toggle error:`, error);
    const lit = ids.filter((id) => this.isEnabled(id));
    if (lit.length) {
      return Promise.all(lit.map((id) => this.setEnabled(id, false, { origin: 'user' })))
        .then(() => undefined)
        .catch(warn);
    }
    const [lead, ...rest] = ids;
    return Promise.resolve(this._toggleFusionMember(lead))
      .then(() => {
        if (!this.isEnabled(lead)) return undefined;
        return Promise.all(rest.map((id) => this.setEnabled(id, true, { origin: 'user' })));
      })
      .then(() => undefined)
      .catch(warn);
  }

  /**
   * Switch ONE member of a fused row, as its chip or its tile in the key asks.
   *
   * Fire-and-forget for a click handler, which the panel repaints after from
   * the lifecycle events either way; the promise it returns settles once the
   * press is done with — briefing answered, layer switched — for a caller that
   * has to know what came of it.
   * @param {string} layerId The member layer.
   * @returns {Promise<void>|undefined}
   */
  _toggleFusionMember(layerId) {
    if (!layerId || !this.layers.has(layerId)) return undefined;
    const turningOn = !this.isEnabled(layerId);
    // Only ON is briefed. Interrupting somebody who is switching a layer
    // OFF to explain what it was would be the most annoying card in the
    // app, and they have already seen whatever it had to say.
    if (turningOn && this._shouldBriefCoverage(layerId)) {
      return this._runCoverageBriefing(layerId);
    }
    // The dimmed chip's tooltip ends "cliquer pour y aller", and a
    // promise made in a tooltip is still a promise. A territorial layer
    // with no briefing copy keeps it by flying — switched on first, so
    // its data is in hand as the camera lands.
    const destination = turningOn ? this._coverageFlightFor(layerId) : null;
    return this.setEnabled(layerId, turningOn, { origin: 'user' })
      .then(() => {
        if (!destination) return;
        return this._coverageBriefingHandler?.flyTo?.(destination);
      })
      .catch((error) => console.warn(`[Data] ${layerId} chip toggle error:`, error));
  }

  /**
   * Whether a member is on or on its way: its visibility INTENT when the
   * manager holds one, else its settled state (or a part tile's press still
   * switching it on).
   * @param {string} layerId
   * @returns {boolean}
   */
  _memberWanted(layerId) {
    const entry = this.layers.get(layerId);
    if (typeof entry?.visibilityIntentEnabled === 'boolean') return entry.visibilityIntentEnabled;
    return this._tileLayerOn(layerId);
  }

  /**
   * Put out every other lit member of an `exclusive` row: the tile just
   * pressed is that row's one mode from now on. See `exclusive` in
   * layerFusions.js.
   * @param {string} layerId The member being lit.
   */
  _putOutOtherModes(layerId) {
    const rowId = fusedIntoFor(layerId) || layerId;
    for (const tile of fusionTilesFor(rowId) || []) {
      // The INTENT, not the settled state: a mode still coming on (its data in
      // flight) when the other tile is pressed must be put out too, or two
      // quick presses leave both lit once the first one lands.
      if (tile.id === layerId || !this._memberWanted(tile.id)) continue;
      this._tileLayerEnabling?.delete(tile.id);
      this.setEnabled(tile.id, false, { origin: 'user' })
        .catch((error) => console.warn(`[Data] ${tile.id} mode switch error:`, error));
    }
  }

  /**
   * What a split layer says about one of its parts it cannot draw, or ''.
   * Asked of a loaded module only (`tilePartNotice`): a lazy stub knows nothing
   * yet, and loading the chunk to ask would cost the download the stub exists
   * to avoid.
   * @param {{id: string, part: string}} tile
   * @returns {string}
   */
  _tilePartNotice(tile) {
    const module = this.layers.get(tile.id)?.module;
    if (typeof module?.tilePartNotice !== 'function') return '';
    try {
      const notice = module.tilePartNotice(tile.part);
      return typeof notice === 'string' ? notice.trim() : '';
    } catch {
      return '';
    }
  }

  /**
   * Whether a tile that switches PART of a layer is lit: the layer is on and
   * its params do not put that part out. See `part` in layerFusions.js.
   * @param {{id: string, off: object}} tile
   * @returns {boolean}
   */
  _tilePartLit(tile) {
    return this._tileLayerOn(tile.id) && !tilePartIsOff(this.getLayerParams(tile.id), tile);
  }

  /**
   * Whether a split layer is on, or on its way on from a part tile. While the
   * module loads, `isEnabled` still says no: without this a second press in
   * that window read the layer as off, re-asked for it, and the first press —
   * superseded — put the row's params back under the second (a double press on
   * « Couverture 4G » drew the masts alone).
   * @param {string} layerId
   * @returns {boolean}
   */
  _tileLayerOn(layerId) {
    return this.isEnabled(layerId) || Boolean(this._tileLayerEnabling?.has(layerId));
  }

  /**
   * Press a member tile in the key.
   *
   * A whole-layer tile is the chip it replaced ({@link _toggleFusionMember}).
   * A PART tile — the 4G coverage of the antennas' layer — switches that part
   * alone, and the layer follows its parts: it comes on with the pressed part
   * and no other, and goes off when its last lit part is put out, back to the
   * params the row's toggle lights it with. Otherwise the masts would come
   * back with the coverage the next time the row was switched on, although the
   * reader had put both out.
   * @param {string} layerId The member layer.
   * @param {?string} part The part the tile switches, or null for the layer.
   */
  _toggleFusionTile(layerId, part = null) {
    if (!part) {
      // A mode tile (`exclusive`) lit by a press puts the row's other modes
      // out first, so the row never shows two of them for a frame.
      if (fusionIsExclusive(layerId) && !this._tileLayerOn(layerId)) this._putOutOtherModes(layerId);
      this._toggleFusionMember(layerId);
      return;
    }
    const rowId = fusedIntoFor(layerId) || layerId;
    const parts = (fusionTilesFor(rowId) || []).filter((tile) => tile.id === layerId && tile.part);
    const tile = parts.find((entry) => entry.part === part);
    if (!tile || !this.layers.has(layerId)) return;
    if (this._tilePartLit(tile)) {
      if (parts.some((entry) => entry !== tile && this._tilePartLit(entry))) {
        this.setLayerParams(layerId, tile.off, { origin: 'user' });
        return;
      }
      // Off FIRST, then back to the row's own params: set on a layer still
      // drawing, they would light its other part for a frame. An earlier press
      // still switching it on is over: this one has the last word.
      this._tileLayerEnabling?.delete(layerId);
      this.setEnabled(layerId, false, { origin: 'user' })
        .then(() => {
          if (!this.isEnabled(layerId)) this.setLayerParams(layerId, tilePartDefaults(parts), { origin: 'user' });
        })
        .catch((error) => console.warn(`[Data] ${layerId} tile toggle error:`, error));
      return;
    }
    if (this._tileLayerOn(layerId)) {
      this.setLayerParams(layerId, tile.on, { origin: 'user' });
      return;
    }
    // Off: the layer comes on showing the pressed part alone — unless the
    // reader turns down the briefing a layer off its territory opens with, in
    // which case it stays off with the params the row lights it with. Until it
    // is on, the layer counts as on for the next press (`_tileLayerOn`).
    const alone = Object.assign({}, ...parts.filter((entry) => entry !== tile).map((entry) => entry.off), tile.on);
    this.setLayerParams(layerId, alone, { origin: 'user' });
    if (!this._tileLayerEnabling) this._tileLayerEnabling = new Map();
    const press = {};
    this._tileLayerEnabling.set(layerId, press);
    Promise.resolve(this._toggleFusionMember(layerId))
      .then(() => {
        // A later press owns the layer now, and has said what it wants.
        if (this._tileLayerEnabling.get(layerId) !== press) return;
        this._tileLayerEnabling.delete(layerId);
        if (!this.isEnabled(layerId)) this.setLayerParams(layerId, tilePartDefaults(parts), { origin: 'user' });
        this._refreshTogglePanel();
      })
      .catch((error) => console.warn(`[Data] ${layerId} tile toggle error:`, error));
  }

  /**
   * Hand a row's layer — and every companion painted on that row — the
   * "your controls changed, repaint me" callback.
   *
   * CALLED TWICE PER ROW, AND THE SECOND CALL IS THE ONE THAT WORKS. Panels are
   * built once, at boot, by `_renderToggles()`; at that moment every layer is a
   * LAZY STUB (`lazyLayer.js`), and `setRowControlsListener` is deliberately not
   * one of `LAZY_LAYER_CAPABILITIES`, so the stub does not have the method and
   * the optional call silently does nothing. The real module only appears when
   * the layer is first switched on, and `adopt()` republishes its methods on
   * the stub then — so the install has to be repeated after `init()`.
   *
   * Until this existed, EVERY lazy layer that pushes its own repaints had a
   * dead listener: measured on `gironde-megafire-2026`, whose replay ran ten
   * days of fire behind a chip strip frozen on whatever it said when the reader
   * pressed play, including a Pause button on a replay that had already
   * finished. It is the same shape of defect as the missing chip CONTAINER
   * fixed just before it, and for the same underlying reason — a row is built
   * against a stub and lives against a module.
   *
   * @param {string} layerId Primary layer id of the row.
   * @returns {void}
   */
  _installRowControlsListener(layerId) {
    const repaint = () => this._refreshTogglePanel();
    this.layers.get(layerId)?.module?.setRowControlsListener?.(repaint);
    for (const companion of this._fusionCompanions(layerId)) {
      this.layers.get(companion.id)?.module?.setRowControlsListener?.(repaint);
    }
  }

  /**
   * The name a human reads. `label` when the taxonomy supplied one, the layer
   * module's own `name` otherwise.
   * @param {object} layer `getAll()` projection.
   * @returns {string} Display name.
   */
  _displayName(layer) {
    return layer.label || layer.name;
  }

  /**
   * The companions a fused row carries, restricted to layers this manager
   * actually registered.
   *
   * The filter is load-bearing rather than defensive: a key-gated layer that
   * failed to register, and every bare manager the unit tests build, would
   * otherwise put a chip on the row for a layer that cannot be toggled.
   * @param {string} layerId Registered layer id.
   * @returns {Array<object>} Companion descriptors, possibly empty.
   */
  _fusionCompanions(layerId) {
    const companions = this._registrationTaxonomy?.get(layerId)?.companions;
    if (!Array.isArray(companions)) return [];
    // A withheld layer is off the row like one that never registered: no chip,
    // and not among the followers a row's toggle switches on.
    return companions.filter((entry) => entry?.id && this.layers.has(entry.id)
      && !this._withheldLayerIds.has(entry.id));
  }

  /**
   * Every layer a fused row carries, the primary first.
   *
   * The fan-out's address book. `_fusionCompanions` answers "what hangs off
   * this row"; a chip that steers the whole subject needs the row itself in
   * the list, because the chip's owner is not always the primary.
   * @param {string} layerId Primary layer id of the row.
   * @returns {string[]}
   */
  _fusionGroupIds(layerId) {
    return [layerId, ...this._fusionCompanions(layerId).map((entry) => entry.id)];
  }

  /**
   * Whether a row reads as ON — the primary, or ANY companion.
   *
   * A share link carries one token per layer and always has: a link sent
   * before the merge can restore `sup-fr` alone, and so can one sent after it,
   * because nothing about a companion's token changed. Such a row shows OFF on
   * its primary but a lit chip, and the reader must be able to switch it off
   * from the row. Reading the group here is what makes that possible.
   * @param {string} layerId Primary layer id.
   * @returns {boolean} True when anything in the row's group is enabled.
   */
  _rowEnabled(layerId) {
    if (this.isEnabled(layerId)) return true;
    return this._fusionCompanions(layerId).some((entry) => this.isEnabled(entry.id));
  }

  /**
   * Switch a whole row on or off.
   *
   * ON enables the primary and the companions that FOLLOW the row; an `optIn`
   * companion is left alone, because its chip is how it is asked for. OFF
   * disables everything in the group, `optIn` included — a chip still lit
   * under a dark row would be a layer drawing with no visible control.
   * @param {string} layerId Primary layer id.
   * @param {boolean} shouldEnable Target state.
   * @returns {Promise<void>} Settles when every member has settled.
   */
  _setRowEnabled(layerId, shouldEnable) {
    return Promise.all([
      this.setEnabled(layerId, shouldEnable, { origin: 'user' }),
      this.setRowFollowers(layerId, shouldEnable, { origin: 'user' }),
    ]).then(() => undefined);
  }

  /**
   * Switch the companions a fused row carries, WITHOUT touching the primary.
   *
   * Split out of {@link _setRowEnabled} for the voice surface, which cannot use
   * that method: `set_layer_visibility` drives the primary through the intent
   * protocol (`_setEnabledWithIntent`, epochs, cancellation reporting) because
   * the operator's utterance is reported on that one transition. The followers
   * are not what is being reported on, so they move through the ordinary path
   * and are named back in the result instead.
   *
   * Without this, naming a fused subject by voice switched on ONE of the layers
   * behind it — "montre les transports en commun" would light `transit-fr` and
   * leave Île-de-France with no vehicles, which is the exact gap the fusion
   * exists to close.
   *
   * @param {string} layerId Primary layer id.
   * @param {boolean} shouldEnable Target state.
   * @param {{origin?: string}} [options]
   * @returns {Promise<string[]>} The ids that were asked to move, possibly empty.
   */
  setRowFollowers(layerId, shouldEnable, { origin = 'programmatic' } = {}) {
    const companions = this._fusionCompanions(layerId);
    // ON carries the followers only; OFF takes everything down, `optIn`
    // included — a lit chip under a dark row would be a layer drawing with no
    // visible control.
    const targets = shouldEnable
      ? companions.filter((entry) => entry.optIn !== true).map((entry) => entry.id)
      : companions.map((entry) => entry.id);
    if (!targets.length) return Promise.resolve([]);
    return Promise.all(targets.map((id) => this.setEnabled(id, shouldEnable, { origin })))
      .then(() => targets);
  }

  /**
   * The number a fused row prints: its own subjects plus those of every
   * companion currently drawing.
   *
   * Summing only the ENABLED members is the honest reading — an off companion
   * still remembers its last count, and adding it would credit the row with
   * objects that are not on the map.
   * @param {object} layer `getAll()` projection for the row's primary.
   * @returns {number} Count to print, 0 when there is nothing to print.
   */
  _rowCount(layer) {
    let total = layer.enabled ? (layer.stats?.count || 0) : 0;
    for (const companion of this._fusionCompanions(layer.id)) {
      if (!this.isEnabled(companion.id)) continue;
      const entry = this.layers.get(companion.id);
      total += this._normalizedStats(entry)?.count || 0;
    }
    // An off row keeps printing what it last held, exactly as it always has.
    if (!this._rowEnabled(layer.id)) return layer.stats?.count || 0;
    return total;
  }

  /**
   * Read a layer's optional row-control descriptor, tolerating a throw so one
   * misbehaving layer cannot blank the whole panel. Resolved from the registry
   * rather than the `getAll()` projection, which deliberately omits `module`.
   * @param {string} layerId Registered layer id.
   * @returns {{ chips?: Array<object>, legend?: Array<object> }|null} Descriptor.
   */
  _rowControlsFor(layerId) {
    const module = this.layers.get(layerId)?.module;
    if (typeof module?.getRowControls !== 'function') return null;
    try {
      return module.getRowControls() || null;
    } catch (error) {
      console.warn(`[Data] ${layerId} getRowControls error:`, error);
      return null;
    }
  }

  /**
   * The chip strip a ROW shows, which on a fused row is more than one module's.
   *
   * Order is the reading order: the companions first, because they are what
   * the row is made of and a reader looking for "where did Sitadel go" must
   * find it without scanning past four palette chips; then the primary's own
   * options; then the options of each companion that is on, so an enabled
   * `avis-valeur` keeps the type and surface chips it owns rather than losing
   * them to the merge.
   *
   * Chip ids are namespaced by their target layer. Two modules can each
   * publish a chip called `week`, and on a shared strip that collision would
   * make one chip apply the other's params.
   *
   * `legend` and `surfaceFill` are passed through from the PRIMARY untouched:
   * the on-map key is gathered per layer from `getAll()`, so a companion's key
   * already reaches the map on its own and must not be duplicated here.
   * @param {object} layer `getAll()` projection for the row's primary.
   * @param {Map<string, object|null>} [resolved] Controls already read this pass.
   * @returns {{ chips?: Array<object>, legend?: Array<object> }|null} Descriptor.
   */
  _composedRowControls(layer, resolved = null) {
    // LIVE state, never the projection's. The click handler holds a `layer`
    // captured when the row was built, and a chip resolved through a stale
    // `enabled` would come back null the first time it is pressed.
    const read = (id) => {
      if (resolved) return resolved.get(id) ?? null;
      return this.isEnabled(id) ? this._rowControlsFor(id) : null;
    };
    const own = read(layer.id);
    const companions = this._fusionCompanions(layer.id);
    if (!companions.length) return own;
    // A row whose members are TILES in the key keeps no strip at all: the
    // tiles are its member switches, and each member prints its options as
    // segments over its own classes there. See `tiles` in layerFusions.js.
    if (fusionTilesFor(layer.id)) return { ...(own || {}), chips: [] };
    // A row whose members are TILES UNDER IT: the tiles, the select of the
    // members that are on, and the lit tile's hint. See `rowTiles` in
    // layerFusions.js.
    const rowTiles = fusionRowTilesFor(layer.id);
    if (rowTiles) return this._rowTileControls(layer, own, rowTiles, read);
    const chips = [];
    // The row's own primary, WHEN the fusion asks for it — a peer row whose
    // members are three different objects rather than one subject seen three
    // ways. Everywhere else this is null and the row toggle stays the primary's
    // only control. See `primaryToggle` in layerFusions.js.
    const primaryChip = fusionPrimaryChipFor(layer.id);
    // Nothing in the group is on: the row shows no chips at all, exactly as an
    // unfused off row shows none.
    if (this._rowEnabled(layer.id)) {
      // First in the strip when it exists: it is the member the row is named
      // after, and a reader scanning for "how do I switch the halls off" must
      // not have to read past the two companions to find it.
      for (const companion of primaryChip ? [primaryChip, ...companions] : companions) {
        const active = this.isEnabled(companion.id);
        // A control with a territory says so RATHER THAN DISAPPEARING. Hiding
        // it outside its coverage would make it undiscoverable — you would have
        // to already know it existed to fly somewhere and find it — so it stays
        // on the strip, dimmed, carrying the sentence that says where it works.
        const coverage = this.coverageStateFor(companion.id);
        const offCoverage = coverage === 'out' || coverage === 'dark';
        const notice = offCoverage
          ? coverageNoticeFor(
            companion.id,
            coverage,
            coverage === 'dark' ? layerDarkAreaAt(companion.id, this._coverageView) : null,
            { clickable: true },
          )
          : '';
        chips.push({
          id: `fusion:${companion.id}`,
          label: companion.chip,
          title: notice
            ? `${companion.title || companion.chip} — ${notice}`
            : (companion.title || ''),
          active,
          // Dimmed, NEVER `disabled`. A disabled button cannot be clicked, and
          // clicking is exactly how a reader out of coverage asks to be taken
          // to where the data is.
          state: offCoverage ? 'offcoverage' : (active ? 'active' : 'idle'),
          fusionToggle: true,
          targetLayerId: companion.id,
          // Two kinds of chip share this strip and they must not READ alike: a
          // fusion chip switches a whole layer, an option chip changes a
          // parameter of a layer already on. The class is what lets the
          // stylesheet make that difference visible.
          chipClass: 'chip-fusion',
        });
      }
      for (const chip of own?.chips || []) {
        chips.push({ ...chip, id: `${layer.id}::${chip.id}`, targetLayerId: layer.id });
      }
      for (const companion of companions) {
        if (!this.isEnabled(companion.id)) continue;
        // AN OPTION IS NOT A DECLARATION. The companion chip above stays put
        // because it has something to say; its seven hour chips have nothing —
        // `Moyenne ouvrée`, `Sem. 08 h` and `W-E 18 h` steer a Paris payload
        // that does not exist over Tokyo. That was seven of the fifteen
        // controls on the traffic row, on every view of the planet.
        if (this.coverageStateFor(companion.id) === 'out') continue;
        const sub = read(companion.id);
        for (const chip of sub?.chips || []) {
          chips.push({
            ...chip,
            id: `${companion.id}::${chip.id}`,
            targetLayerId: companion.id,
            chipClass: 'chip-companion',
            // WHOSE option is this? On a row carrying four layers the strip
            // holds a dozen chips, and "Sem. 04 h" beside "En cours" says
            // nothing about which of them it steers. The owner's chip name
            // leads the tooltip, which is the one place there is room for it.
            title: `${companion.chip} · ${chip.title || chip.label}`,
          });
        }
      }
    }
    return { ...(own || {}), chips };
  }

  /**
   * The controls of a row whose members are tiles under it.
   *
   * Nothing while the row is dark, like every strip. Lit: one tile per group
   * of members, pressed while any of them is on; then the `select` each lit
   * member publishes (the permits' « Période »); then the hint of the first
   * lit tile that has one, while none of its members holds a card — once a
   * project is open, « select a project » has been done. A lit member's
   * `picker` (the airport menu) goes above all of it.
   * @param {object} layer `getAll()` projection for the row's primary.
   * @param {?object} own The primary's own controls.
   * @param {ReadonlyArray<object>} rowTiles From `fusionRowTilesFor`.
   * @param {(id: string) => ?object} read Controls of a member, this pass.
   * @returns {object}
   */
  _rowTileControls(layer, own, rowTiles, read) {
    const controls = { ...(own || {}), chips: [], rowTiles: [], selects: [], hint: '', picker: null };
    delete controls.select;
    if (!this._rowEnabled(layer.id)) return controls;
    for (const tile of rowTiles) {
      const ids = tile.ids.filter((id) => this.layers.has(id) && !this._withheldLayerIds.has(id));
      if (!ids.length) continue;
      const active = ids.some((id) => this.isEnabled(id));
      controls.rowTiles.push({
        key: tile.key,
        label: tile.label,
        title: tile.title,
        icon: tile.icon || null,
        blurb: tile.blurb || '',
        active,
      });
      if (!active) continue;
      for (const id of ids) {
        if (!this.isEnabled(id)) continue;
        // The first lit member's picker heads the row (`rowPickerOf`).
        const picker = controls.picker ? null : rowPickerOf(read(id)?.picker);
        if (picker) controls.picker = { ...picker, layerId: id };
        const select = read(id)?.select;
        if (select && typeof select.param === 'string' && Array.isArray(select.options)) {
          // One select per param across the row: the permit layers share the
          // period, and two « Période » menus would be one question asked twice.
          if (!controls.selects.some((entry) => entry.param === select.param)) {
            controls.selects.push({ ...select, layerId: id });
          }
        }
      }
      if (!controls.hint && tile.hint && !ids.some((id) => this.isEnabled(id) && read(id)?.legendSelection)) {
        controls.hint = tile.hint;
      }
    }
    return controls;
  }

  /**
   * Render a layer's row chips — the CONTROLS, and only those. The key itself
   * is painted once, on the map, by {@link _refreshMapLegend}. The block stays
   * hidden while the layer is off (or while a dependency owner has surrendered
   * it) so a quiet row stays quiet.
   *
   * THE ROW USED TO REPAINT THE KEY TOO. Both mount points read the same
   * `getRowControls().legend`, so every enabled layer printed its swatches
   * twice: once under the row in `#data-panel`, once in `#map-legend` on the
   * right. Two copies of one key is not redundancy that protects — the reader
   * has to compare them to find out they are the same list, and the left copy
   * pushed the next layer's row off the panel while doing it. The on-map block
   * is the copy that survives: it is legible without opening a panel, it
   * carries each entry's `blurb` as TEXT rather than as a mouse-only `title`,
   * and it is the one a share-link recipient sees (`ui.js`,
   * `allowStored: !this._initialShareState`).
   *
   * Chip BUTTONS are reconciled in place, keyed by chip id, rather than
   * rebuilt: this runs on every panel refresh — including the one the chip's
   * own click triggers — and replacing the node would drop keyboard focus
   * mid-interaction.
   * @param {HTMLElement|null} container The row's `.data-toggle-controls` node.
   * @param {object} layer Registered layer entry.
   */
  _syncRowControls(container, layer, resolvedControls) {
    if (!container) return;
    // `resolvedControls` lets the caller share one `getRowControls()` answer
    // between this row and the on-map legend block. `undefined` means "not
    // resolved yet" (the direct callers); `null` means "resolved to nothing".
    const controls = resolvedControls === undefined
      ? this._composedRowControls(layer)
      : resolvedControls;
    const chips = controls?.chips || [];
    const rowTiles = Array.isArray(controls?.rowTiles) ? controls.rowTiles : [];
    const selects = Array.isArray(controls?.selects) ? controls.selects : [];
    const hint = typeof controls?.hint === 'string' ? controls.hint : '';
    const picker = controls?.picker && typeof controls.picker === 'object' ? controls.picker : null;
    // Controls are read only from a lit layer, so an off row has no form.
    const sections = rowSectionsOf(controls?.rowSections);
    // A legend-only layer now has nothing to show HERE: its key is on the map.
    writeProperty(container, 'hidden', chips.length === 0 && rowTiles.length === 0 && selects.length === 0
      && !picker && sections.length === 0);
    const form = this._syncRowSections(container, sections, layer.id);
    this._syncRowTiles(container, rowTiles, selects, hint, picker, form);

    const stale = new Map();
    for (const node of [...container.children]) {
      if (node.dataset?.chipId) stale.set(node.dataset.chipId, node);
    }

    for (const chip of chips) {
      let button = stale.get(chip.id);
      stale.delete(chip.id);
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.dataset.chipId = chip.id;
        container.appendChild(button);
      }
      const state = chip.state || (chip.active ? 'active' : 'idle');
      writeProperty(button, 'className', `data-toggle-chip chip-${state}${chip.active ? ' active' : ''}`
        + (chip.chipClass ? ` ${chip.chipClass}` : ''));
      writeText(button, chip.label);
      writeProperty(button, 'title', chip.title || '');
      writeProperty(button, 'disabled', Boolean(chip.disabled));
      writeAttribute(button, 'aria-pressed', chip.active ? 'true' : 'false');
      writeAttribute(button, 'aria-busy', chip.busy ? 'true' : 'false');
    }
    for (const node of stale.values()) node.remove();
  }

  /**
   * @returns {boolean} Whether the panel was actually repainted. Callers that
   *   cache "I have already reflected this state" — {@link setCoverageView} —
   *   must not do so on a pass that declined.
   */
  _refreshTogglePanel() {
    if (!this._toggleContainer) return false;
    // Skip DOM churn while hidden; visibilitychange (main.js) triggers one
    // refresh on return. (perf wave 2)
    if (typeof document !== 'undefined' && document.hidden) {
      this._panelRefreshPendingOnVisible = true;
      return false;
    }
    // Legend material for the ON-MAP block, gathered in this same pass.
    // `_rowControlsFor` runs a layer-supplied callback, so it is asked ONCE
    // per layer per refresh and one answer feeds both the row's chips and the
    // on-map key.
    const mapLegend = [];
    const layers = this.getAll();
    // Resolved ONCE per layer for the whole pass, and shared: a fused row asks
    // for its companions' controls too, and without this map a companion whose
    // `getRowControls()` is expensive would be called twice per refresh — once
    // for its own on-map key, once for the chip strip on somebody else's row.
    const resolved = new Map(
      layers.map((layer) => [layer.id, layer.enabled ? this._rowControlsFor(layer.id) : null]),
    );
    for (const layer of layers) {
      const controls = resolved.get(layer.id) || null;
      // A row whose members are TILES in the key owns its block for as long as
      // anything on it is on — even when no member publishes a single class,
      // since the tiles are the only switches the row has left. See `tiles`
      // in layerFusions.js.
      const tiles = fusionTilesFor(layer.id);
      // On, OR on its way: a mode tile pressed while the other mode goes out
      // has a layer still loading, and a block keyed on the settled state
      // vanished from the key for that second (« Incendies », 2026-09-23).
      if (tiles && (this._rowEnabled(layer.id) || tiles.some((tile) => this._memberWanted(tile.id)))) {
        mapLegend.push({ layer, tiles: this._legendTiles(layer.id, tiles) });
      }
      if (controls?.legend?.length) mapLegend.push(this._legendGroupOf(layer, controls));
      // MORE THAN ONE BLOCK FROM ONE LAYER. A layer drawing two different
      // things — the masts, and the coverage painted under them — keys each
      // under its own title, with its own control and its own source line, in
      // the order it lists them after its main block. A block with a control
      // and no class yet (the coverage while it is off) still prints: its
      // control is how it is switched on.
      for (const block of Array.isArray(controls?.legendBlocks) ? controls.legendBlocks : []) {
        const group = this._legendGroupOf(layer, block);
        if (!group.entries.length && !group.segments.length) continue;
        mapLegend.push({ ...group, blockKey: typeof block.key === 'string' ? block.key : null, subtitle: block.title || null });
      }

      const row = this._toggleContainer.querySelector(`[data-layer-id="${layer.id}"]`);
      if (!row) continue;

      const btn = row.querySelector('.data-toggle-btn');
      if (btn) {
        this._syncToggleButton(btn, this._rowToggleProjection(layer, layers));
      }

      // Written only when they change, like every write of this pass: it runs
      // on each layer's stats tick and reaches every row, lit or not — see
      // `domWrite.js` for what an identical write costs the rails.
      const count = row.querySelector('.data-count');
      if (count) {
        const rowCount = this._rowCount(layer);
        writeText(count, rowCount ? this._formatCount(rowCount) : '—');
      }

      writeText(row.querySelector('.data-toggle-meta'), this._buildMetaText(layer));

      this._syncScopeChip(row.querySelector('.data-scope-chip'), layer.id);

      this._syncRowControls(
        row.querySelector('.data-toggle-controls'),
        layer,
        this._composedRowControls(layer, resolved),
      );
    }
    // Same pass, same `getAll()`: the strip is the only surface that says
    // WHICH layers are on, so it must never name one the rows below contradict.
    this._syncActiveStrip(this._toggleContainer.querySelector('.data-active-strip'), layers);
    this._refreshMapLegend(mapLegend);
    // Same pass, same `getAll()`: the card and the rows must never disagree
    // about which layers are waiting for a closer camera.
    this._refreshZoomPrompt(layers);

    // Group tallies read live enabled state, so they have to be recomputed on
    // the same tick as the rows — a header still reading "0/6 ON" under six
    // green rows is worse than no header at all.
    if (this._registrationCategories) {
      for (const group of this._groupedPanelLayers()) {
        if (!group.layers.length) continue;
        const section = this._toggleContainer
          .querySelector(`.data-category[data-category-id="${group.id}"]`);
        if (section) this._syncCategoryHeader(section, group);
      }
    }
    this._notifyPanelPaint(false);
    return true;
  }

  /**
   * Can this layer carry the camera inside its own gate?
   *
   * Three modules answer yes today (`powerGrid`, `bdtopoBuildings`,
   * `cadastreParcels`); the rest are gated and cannot fly themselves. Asked as a
   * capability rather than held as a list, so the card grows a button the moment
   * a layer grows the method.
   * @param {string} layerId Registered layer id.
   * @returns {boolean}
   */
  canLayerFlyToGate(layerId) {
    const entry = this.layers.get(layerId);
    return Boolean(entry?.initialized) && typeof entry.module?.ensureViewGate === 'function';
  }

  /**
   * Take the camera inside a layer's gate, using the layer's own solver.
   *
   * NO CESIUM ENTERS THIS MODULE. `ensureViewGate()` lives on the layer, which
   * already imports Cesium and already knows the predicate that will decide its
   * next load; all this does is hand it the viewer it was constructed with.
   *
   * The layer reloads on its own after the flight — every gated layer re-reads
   * its viewport on `moveEnd`, and a flight ends in one. The repaint here is for
   * the CARD, which has to stop saying "zoom" the moment the camera obeyed.
   *
   * @param {string} layerId Registered layer id.
   * @returns {Promise<boolean>} Whether the camera ended inside the gate.
   */
  async ensureLayerViewGate(layerId) {
    if (!this.canLayerFlyToGate(layerId)) return false;
    const entry = this.layers.get(layerId);
    try {
      const settled = await entry.module.ensureViewGate(this.viewer);
      return settled !== false;
    } catch (error) {
      console.warn(`[Data] ${layerId} view gate error:`, error);
      return false;
    } finally {
      this._zoomPromptFlightEpoch += 1;
      this._zoomPromptFlyingSignature = '';
      // The panel pass repaints the card too, so this is one call and not two —
      // the second would re-run every layer's `getStats()` for nothing. It does
      // decline while the document is hidden, and the card must not be left
      // holding a disabled button because of that.
      if (!this._refreshTogglePanel()) this._refreshZoomPrompt();
    }
  }

  /**
   * Repaint the zoom card alone, without the panel around it.
   *
   * The public door for the shell's camera watch: a layer's verdict about the
   * camera lands some hundreds of milliseconds AFTER `moveEnd` (it has its own
   * debounce), and the panel's own repaint on that event reads the verdict the
   * layer is about to leave. Cheap enough to run again a moment later — it reads
   * stats and touches one element.
   * @returns {boolean} Whether a card is on screen.
   */
  refreshZoomPrompt() {
    return this._refreshZoomPrompt();
  }

  /**
   * Has the reader got a subject in hand?
   *
   * Two slots, because the app has two ways of holding one. A FOLLOWED contact
   * (an aircraft, a satellite) is `viewer.trackedEntity` and never reaches the
   * selection event lane; a clicked feature is the shared context slot and
   * never sets a tracked entity. Either way the click was aimed at one object,
   * and a card that announces the layers underneath it is answering a question
   * nobody asked.
   *
   * Read fresh each pass rather than latched on an event: the card must return
   * on its own when the subject is let go, and a missed `cleared` event would
   * otherwise silence it for the rest of the session.
   *
   * NO CESIUM: `trackedEntity` is read as a plain property, exactly as
   * `ensureLayerViewGate` hands `this.viewer` straight to the layer.
   * @returns {boolean}
   */
  _zoomPromptSubjectFocused() {
    if (this.viewer?.trackedEntity) return true;
    // The context store hangs off `window`, and the manager's unit tests run
    // without one.
    if (typeof window === 'undefined') return false;
    try {
      return Boolean(getSelectedEntityContext({ dataManager: this }));
    } catch {
      return false;
    }
  }

  /**
   * @param {Array<object>} [layers] `getAll()` rows, when a caller already has
   *   them — the panel refresh does, and asking twice would run every layer's
   *   `getStats()` a second time.
   * @returns {boolean} Whether a card is on screen.
   */
  _refreshZoomPrompt(layers = null) {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return false;
    const host = document.getElementById('zoom-prompt');
    if (!host) return false;
    const model = zoomPromptModel(layers || this.getAll(), {
      canFly: (layerId) => this.canLayerFlyToGate(layerId),
      epoch: this._zoomPromptFlightEpoch,
    });
    // The dismissal is released as soon as the situation it was aimed at is
    // over, so the reader who closed a card and then flew somewhere else does
    // not carry the silence with them.
    if (this._zoomPromptDismissedSignature
      && model?.signature !== this._zoomPromptDismissedSignature) {
      this._zoomPromptDismissedSignature = '';
    }
    const visible = zoomPromptVisible(
      model,
      this._zoomPromptDismissedSignature,
      exclusiveSurfaceActive(document),
      this._zoomPromptFlyingSignature,
      this._zoomPromptSubjectFocused(),
    );
    return renderZoomPrompt(host, visible ? model : null, {
      onFly: (layerId) => {
        // Take the card off NOW, before the 1,6 s of camera: pressing it is the
        // answer to what it asked. `ensureLayerViewGate` releases the flag when
        // the flight settles, and a flight that failed leaves the layer gated —
        // so the card comes back on the next pass, button re-armed.
        this._zoomPromptFlyingSignature = model?.signature || '';
        this._refreshZoomPrompt(layers);
        void this.ensureLayerViewGate(layerId);
      },
      onDismiss: (signature) => {
        this._zoomPromptDismissedSignature = signature;
        this._refreshZoomPrompt();
      },
    });
  }

  /**
   * Keep a ROW's scope chip honest about the current camera.
   *
   * The chip is built once, with the row; only its dimming moves. A layer whose
   * territory is elsewhere reads as a quiet badge with the reason in its
   * tooltip, which is the row-level equivalent of what a companion chip does on
   * the strip — and the reason `fraicheur-fr`, which has a row rather than a
   * chip, is not left out of this repair.
   *
   * @param {HTMLElement|null} node The row's `.data-scope-chip`, when it has one.
   * @param {string} layerId Registered layer id.
   * @returns {void}
   */
  _syncScopeChip(node, layerId) {
    if (!node) return;
    const entry = layerCoverageFor(layerId);
    if (!entry) return;
    const state = this.coverageStateFor(layerId);
    const offCoverage = state === 'out' || state === 'dark';
    node.classList.toggle('off-coverage', offCoverage);
    const notice = offCoverage
      ? coverageNoticeFor(layerId, state, state === 'dark' ? layerDarkAreaAt(layerId, this._coverageView) : null)
      : '';
    writeProperty(node, 'title', notice || messages().panel.coverageTitle(entry.where));
  }

  /**
   * Paint the on-map legend block — THE mount point for the
   * `{color, glyph, label, count, blurb, heading}` entries each enabled layer
   * publishes through `getRowControls()`.
   *
   * WHY HERE AND NOWHERE ELSE (CARTOGRAPHY, "a map without a key is a
   * picture"). The entries used to render in the layer row as well, inside
   * `#data-panel`, which ships `collapsed` — and the collapsed rule hides
   * `.data-toggle-list` outright, so no legend was visible in the default
   * state, and opening the panel covered the left quarter of the map. Worse,
   * a share link deliberately ignores the recipient's stored panel preference
   * (`ui.js`, `allowStored: !this._initialShareState`), so the one moment
   * somebody reads a map they did not build was the moment the key was
   * structurally guaranteed absent. That copy is gone: the row keeps the
   * chips, which are controls, and the key is painted once, here.
   *
   * The `blurb` is rendered as TEXT here, not as a `title` tooltip. Those
   * strings carry statements the map has to make — "the fill is an absolute
   * count, so the card also gives the rate per 1 000 km²" — and a tooltip puts
   * them out of reach of anyone without a mouse.
   *
   * ── TWO TIERS, AND ONLY WHERE THERE IS SOMETHING TO DISAMBIGUATE ──────────
   *
   * The key used to have exactly one tier: one enabled layer, one titled block.
   * The PANEL has had two since the fusion table — one row, several chips — and
   * the mismatch is what made « Trafic routier » unreadable. Measured in
   * Île-de-France at 1440×900 on 2026-09-10, one panel row printed THREE blocks
   * with identical titling (`TRAFIC ROUTIER`, `ÉVÉNEMENTS ROUTIERS`,
   * `COMPTAGES ROUTIERS` — same weight, same colour, same trailing word), 23
   * rows, 559 words and 1 256 px of content into a 216 px window. Nothing said
   * the three were one row, and nothing said they were three different
   * questions.
   *
   * So the key is grouped by PANEL ROW, and a row that has more than one member
   * on screen prints its name once and then one sub-block per member, indented
   * behind a rule. The sub-title is the member's CHIP LABEL — the word the
   * reader pressed — and not its taxonomy label, which for a companion appears
   * nowhere in the panel.
   *
   * A row with ONE member keeps today's rendering exactly: that member's own
   * name, no tier, no rule. This is deliberate and it is not laziness. `bruit-fr`
   * alone under the `local-airports` row would otherwise be titled `Aéroports`
   * over a list of PEB noise bands, which is worse than what it replaced — and
   * six of the fifteen fusions, plus every unfused layer, are in that case.
   * Chrome that disambiguates nothing is chrome that costs pixels.
   *
   * `legendNote` is the block's own sentence — its provenance and its CLOCK —
   * printed once under the sub-title instead of once per row. Four blocks land
   * on the road row and they run on four different clocks; E1 is P0 and the
   * per-row copies it replaces were, on `road-status-fr`, five English
   * sentences in an otherwise French key.
   *
   * @param {Array<{layer: object, entries: Array<object>}>} groups Enabled layers with legends.
   * @returns {void}
   */
  /**
   * One block of the on-map key, read off a layer's controls — or off one of
   * the extra `legendBlocks` it publishes, which take the same fields.
   * @param {object} layer `getAll()` projection.
   * @param {object} controls `getRowControls()` answer, or one of its blocks.
   * @returns {object} The group `_legendRows` folds into a row.
   */
  _legendGroupOf(layer, controls) {
    return {
      layer,
      entries: Array.isArray(controls.legend) ? controls.legend : [],
      surfaceFill: controls.surfaceFill === true,
      // A5's slot: what a layer had to leave out, and where its marks came
      // from, printed WITH the key rather than in a panel that ships
      // collapsed. Optional — a layer with nothing to disclose sends none.
      note: typeof controls.note === 'string' ? controls.note.trim() : '',
      // The block's OWN provenance and CLOCK. A DIFFERENT sentence from
      // `note`, and deliberately a different slot: that one says what was
      // left OUT of the classes and sits under them, this one says who
      // published what IS in them and how often, and frames them from
      // above. Four blocks land on the fused road row and they run on four
      // different clocks — E1 is P0, and until this existed a reader had no
      // way to tell last minute from last month.
      source: typeof controls.legendNote === 'string' && controls.legendNote.trim()
        ? controls.legendNote.trim()
        : null,
      // Ordered classes get ONE segmented bar above them instead of six
      // stacked rows — see `_legendBar`.
      bar: controls.legendBar === true,
      // A segmented control over the key, when the layer has one — and a
      // second strip under it for a choice that only exists once the first
      // is made (« Par opérateur », then which operator).
      segments: Array.isArray(controls.legendSegments) ? controls.legendSegments : [],
      subSegments: Array.isArray(controls.legendSubSegments) ? controls.legendSubSegments : [],
      segmentsLabel: typeof controls.legendSegmentsLabel === 'string' ? controls.legendSegmentsLabel : '',
      // Side-by-side entries laid out in this many columns, filled down
      // first, so a ladder still reads top to bottom — see the DPE key.
      columns: Number.isInteger(controls.legendColumns) && controls.legendColumns > 1
        ? Math.min(controls.legendColumns, 3) : 1,
      // WHERE these classes are, and whether any of them is on screen.
      // A layer whose whole dataset sits 800 km away was still printing a
      // six-class key above the layer the reader was actually looking at.
      scope: legendScopeOf(controls.legendScope),
      // The object the reader selected, printed under the key it is read
      // against instead of in a card over the map — see `_legendSelection`.
      selection: legendSelectionOf(controls.legendSelection),
      // The block's own NAME, when it is not the member's chip: a tile named
      // « Grands incendies » keys ONE of them, « Gironde · été 2026 », and a
      // block titled by the tile above it would say nothing the tile does not.
      ...(typeof controls.legendTitle === 'string' && controls.legendTitle.trim()
        ? { subtitle: controls.legendTitle.trim() } : {}),
      // The classes FOLDED under a title (« Couleurs des projets »), with the
      // card above them: the approved mock of « Urbanisme » leads with the
      // project the reader clicked and keeps its palette one click away.
      fold: typeof controls.legendFold === 'string' && controls.legendFold.trim()
        ? controls.legendFold.trim()
        : null,
      // A block drawn as a card: its head over the classes, its document's
      // link under them — see `legendHeadOf` and `legendLinkOf`.
      head: legendHeadOf(controls.legendHead),
      link: legendLinkOf(controls.legendLink),
    };
  }

  /**
   * The member tiles of a row, with the state each one shows right now.
   *
   * Same states and the same coverage sentence as the chip it replaces: a
   * member off its territory is DIMMED and says where it works, never
   * disabled, because pressing it is how a reader asks to be taken there.
   * @param {string} rowId The row's primary.
   * @param {ReadonlyArray<object>} tiles From `fusionTilesFor`.
   * @returns {Array<object>}
   */
  _legendTiles(rowId, tiles) {
    return tiles
      // A withheld layer (`withholdLayers`) has no control anywhere, a tile
      // included — the same filter `_fusionCompanions` applies to the chips.
      .filter((tile) => this.layers.has(tile.id) && !this._withheldLayerIds.has(tile.id))
      .map((tile) => {
        const coverage = this.coverageStateFor(tile.id);
        const offCoverage = coverage === 'out' || coverage === 'dark';
        const notice = offCoverage
          ? coverageNoticeFor(
            tile.id,
            coverage,
            coverage === 'dark' ? layerDarkAreaAt(tile.id, this._coverageView) : null,
            { clickable: true },
          )
          : '';
        const title = tile.title || '';
        // A part the layer knows it cannot draw here — the coverage on a
        // server without the map — is dimmed and says why, never removed.
        const unavailable = tile.part ? this._tilePartNotice(tile) : '';
        if (unavailable) {
          return {
            id: tile.id,
            part: tile.part,
            label: tile.label,
            color: tile.color,
            icon: tile.icon,
            active: this._tilePartLit(tile),
            offCoverage: true,
            title: `${title || tile.label} — ${unavailable}`,
          };
        }
        return {
          id: tile.id,
          part: tile.part || null,
          label: tile.label,
          color: tile.color,
          icon: tile.icon,
          // The press shows at once, not when the layer's data lands.
          active: tile.part ? this._tilePartLit(tile) : this._memberWanted(tile.id),
          offCoverage,
          title: notice ? `${title || tile.label} — ${notice}` : title,
        };
      });
  }

  /**
   * Fold the per-layer legend groups into the PANEL ROWS they belong to.
   *
   * Pure, and exported through `_legendRowsForTest` so the shape can be pinned
   * without a DOM. Order is the order the groups arrive in — which is
   * `getAll()` order — with a row taking the position of its FIRST member on
   * screen. A row whose primary is off and whose companion is on therefore
   * still lands where that companion would have, rather than jumping.
   *
   * @param {Array<{layer: object, entries: Array<object>, note?: string}>} groups
   * @returns {Array<{rowId: string, title: string, split: boolean, members: Array<object>}>}
   */
  _legendRows(groups) {
    const rows = [];
    const byRowId = new Map();
    for (const group of groups) {
      // `fusedInto` travels on the layer record `getAll()` builds, so the key
      // reads the same fusion table the panel does rather than a second copy.
      const rowId = group.layer.fusedInto || group.layer.id;
      let row = byRowId.get(rowId);
      if (!row) {
        // The row's NAME comes from the layer that keeps the row, which may not
        // be on screen at all — a companion can be enabled by share token
        // without its primary, and the row still has to be nameable. Last
        // fallback is the member's own name, which is what a manager sealed
        // without a taxonomy gets.
        const title = this._registrationTaxonomy?.get(rowId)?.label
          || this.layers.get(rowId)?.module?.name
          || this._displayName(group.layer);
        row = {
          rowId, title, split: false, tiles: null, members: [],
        };
        byRowId.set(rowId, row);
        rows.push(row);
      }
      // The row's own switches, not a block of classes: they sit under the
      // row's name, and they are what makes the row a split one even while a
      // single member — or none — has classes to print.
      if (Array.isArray(group.tiles)) {
        row.tiles = group.tiles;
        row.split = true;
        continue;
      }
      row.members.push({
        layer: group.layer,
        blockKey: group.blockKey || null,
        entries: group.entries,
        note: group.note || null,
        source: group.source || null,
        bar: group.bar === true,
        segments: group.segments || [],
        subSegments: group.subSegments || [],
        segmentsLabel: group.segmentsLabel || '',
        columns: group.columns || 1,
        scope: group.scope || null,
        selection: group.selection || null,
        fold: group.fold || null,
        head: group.head || null,
        link: group.link || null,
        subtitle: group.subtitle
          || fusionRowTileOf(rowId, group.layer.id)?.label
          || fusionMemberChipFor(rowId, group.layer.id)
          || this._displayName(group.layer),
      });
      row.split = Boolean(row.tiles) || row.members.length > 1;
    }
    // MEMBERS THAT SHARE A TILE UNDER THE ROW SHARE ONE BLOCK. The two permit
    // layers of « Urbanisme » are one tile and one palette (`permitProjects.js`):
    // printed apart, the key said « Permis accordé » twice under two names the
    // reader never pressed.
    // And the blocks follow the tiles' order, the permits before the rules,
    // whatever order the layers registered in.
    for (const row of rows) {
      const rowTiles = fusionRowTilesFor(row.rowId);
      if (!rowTiles || row.members.length < 2) continue;
      const tileOf = (member) => fusionRowTileOf(row.rowId, member.layer.id)?.key;
      const rank = (member) => {
        const index = rowTiles.findIndex((tile) => tile.key === tileOf(member));
        return index < 0 ? rowTiles.length : index;
      };
      row.members = mergeTileMembers(row.members, tileOf)
        .map((member, index) => ({ member, index }))
        .sort((a, b) => (rank(a.member) - rank(b.member)) || (a.index - b.index))
        .map((entry) => entry.member);
      row.split = Boolean(row.tiles) || row.members.length > 1;
    }
    // WHAT IS ON SCREEN LEADS ITS OWN ROW. A fused row can hold a viewport
    // layer next to a national one, and the national one is not smaller for
    // being everywhere: over Biarritz, `velo-pulse-fr` opened the block with
    // six classes describing Paris and Lyon while the 84 objects in the view
    // sat below the fold, unread. Stable within each side — a member that says
    // nothing about its extent keeps its arrival order and is never demoted.
    for (const row of rows) {
      if (row.members.length < 2) continue;
      row.members = row.members
        .map((member, index) => ({ member, index }))
        .sort((a, b) => (offScreenRank(a.member) - offScreenRank(b.member)) || (a.index - b.index))
        .map((entry) => entry.member);
    }
    return rows;
  }

  /**
   * One delegated click handler for every toggling key line, attached once.
   *
   * Delegated rather than per-entry because `_refreshMapLegend` replaces the
   * whole list whenever the key changes — as often as once a second while a
   * count in it moves — and re-binding a hundred listeners at that rate is how
   * a key becomes the most expensive thing on the screen.
   */
  _installLegendToggleListener(list) {
    if (list.dataset.toggleListener === '1') return;
    list.dataset.toggleListener = '1';
    list.addEventListener('click', (event) => {
      // The selection card's close: the layer dismisses its own selection, as
      // Escape does, and the key repaints without it.
      const close = event.target?.closest?.('.map-legend-selection-close[data-selection-layer]');
      if (close) {
        this.layers.get(close.dataset.selectionLayer)?.module?.clearSelectedCard?.();
        return;
      }
      // A member tile switches its whole layer, exactly as the chip it
      // replaces did on the row — or the part of it the tile names.
      const tile = event.target?.closest?.('.map-legend-tile[data-tile-layer]');
      if (tile) {
        this._toggleFusionTile(tile.dataset.tileLayer, tile.dataset.tilePart || null);
        return;
      }
      const button = event.target?.closest?.('.is-toggle[data-toggle-layer]');
      if (!button) return;
      const { toggleLayer, toggleParam, toggleValue, toggleFanOut } = button.dataset;
      if (!toggleLayer || !toggleParam) return;
      const params = { [toggleParam]: toggleValue };
      this.setLayerParams(toggleLayer, params, { origin: 'user' });
      if (toggleFanOut === '1') this._offerParamsToRow(toggleLayer, params);
    });
  }

  /**
   * Make a key line or a segment its own switch: the layer, the one param it
   * sends, and whether the rest of the row is offered it too.
   * @param {HTMLElement} node
   * @param {{id: string}} layer
   * @param {{param: string, value: *, fanOut?: boolean}} toggle
   */
  _bindLegendToggle(node, layer, toggle) {
    node.dataset.toggleParam = toggle.param;
    node.dataset.toggleValue = String(toggle.value ?? '');
    node.dataset.toggleLayer = String(layer.id);
    if (toggle.fanOut === true) node.dataset.toggleFanOut = '1';
  }

  /**
   * ONE CONTROL FOR ONE READER INTENTION, ACROSS A FUSED ROW.
   *
   * A fusion says these layers are one subject. When two of them take the
   * SAME parameter about it — DVF filters the mutations by dwelling type, the
   * estimate chooses the type it is valuing; the shared fleets and the Vélib'
   * docks both take an operator focus — two controls on one row is not
   * redundancy, it is a trap: the reader presses one `Maison`, the other stays
   * on `Appartement`, and the map and the headline above it describe
   * different populations. Measured on exactly that row in Bayonne,
   * 2026-09-14.
   *
   * So the params are OFFERED to every other enabled member of the row.
   * Offered, not imposed: `setParams` is a closed enum per layer and returns
   * false on anything outside it, so a member that does not take the key — or
   * does not take that value, which is how `tous` stays a map-only
   * instruction — keeps the question it was already asking.
   * @param {string} ownerId The layer the control belongs to.
   * @param {object} params
   * @param {string} [rowId] The row's primary, when the caller already knows it.
   */
  _offerParamsToRow(
    ownerId,
    params,
    rowId = this._registrationTaxonomy?.get(ownerId)?.fusedInto || fusedIntoFor(ownerId) || ownerId,
  ) {
    // The ROW, not the owner's own companions: a control on a companion's
    // block (the shared fleets, under the Vélib' row) must reach the primary.
    for (const member of this._fusionGroupIds(rowId)) {
      if (member === ownerId || !this.isEnabled(member)) continue;
      const module = this.layers.get(member)?.module;
      // ASKED, NOT ATTEMPTED. `setParams` returning false is a refusal the
      // manager logs and notifies as `params-failed`, which is right for a
      // caller that meant it — and wrong here, where declining is the normal
      // outcome and the mechanism.
      if (typeof module?.acceptsParams !== 'function') continue;
      if (!module.acceptsParams(params)) continue;
      this.setLayerParams(member, params, { origin: 'user' });
    }
  }

  _refreshMapLegend(groups) {
    // Tolerant of the partial `document` stubs the panel unit tests install:
    // a manager that cannot reach a real DOM simply has no on-map mount point.
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const host = document.getElementById('map-legend');
    if (!host) return;
    const list = document.getElementById('map-legend-items');
    if (!list) return;
    this._installLegendToggleListener(list);

    if (!groups.length) {
      // `hidden` is written only when it flips: the right rail re-measures on
      // every write of it (`src/ui.js`), and this branch runs on each stats
      // tick of a lit layer that has no key.
      writeProperty(host, 'hidden', true);
      if (list.children?.length) list.replaceChildren();
      this._legendPainted = null;
      // The watch would go on scrolling a list that no longer holds a card.
      this._stopLegendReveal?.();
      this._legendSelections = new Map();
      this._legendSelectionTouched = new Set();
      return;
    }
    writeProperty(host, 'hidden', false);

    // One shared note, not one per layer: the drape is a property of the MAP
    // STACK, and repeating it under every zonal layer would bury the key it is
    // meant to qualify.
    const drapeNote = groups.some((group) => group.surfaceFill)
      && surfaceFillDrapesBuildings(this.viewer?.scene);
    const rows = this._legendRows(groups);

    // THE KEY IS REBUILT ONLY WHEN WHAT IT SAYS CHANGED. This runs on every
    // stats tick of every lit layer — the submarine cables tick twice a
    // second, the data centres once — and a rebuild is never free even when
    // it draws the same key: the list is thrown away, the right rail's
    // observer answers with a measuring layout pass, and the globe's per-frame
    // size check pays for the layout that pass dirtied. With « Infrastructure
    // numérique » on and the camera still, that was 3 rebuilds a second of an
    // identical key (ThinkCentre, CPU ×4, 2026-09-23). A skipped pass also
    // keeps what a rebuild could only restore — the focused control, the
    // hovered tile, an open list, the scroll.
    const signature = legendSignature(rows, {
      locale: getLocale(),
      drapeNote,
      displayName: (layer) => this._displayName(layer),
    });
    if (signature !== null
        && this._legendPainted?.list === list
        && this._legendPainted.signature === signature) {
      return;
    }

    // Every card on screen, by layer and key: TWO layers can hold a selection
    // at once (a DVF sale and an antenna do not dismiss each other), and the
    // one revealed has to be the one that just opened or just learned
    // something — not whichever block was rendered last.
    const selections = new Map();
    const fragment = document.createDocumentFragment();
    if (drapeNote) {
      const note = document.createElement('div');
      note.className = 'map-legend-surface-note';
      note.textContent = SURFACE_FILL_DRAPE_NOTE;
      fragment.appendChild(note);
    }
    for (const row of rows) {
      const rowNode = document.createElement('div');
      rowNode.className = 'map-legend-row';
      // Tier 1 exists only when tier 2 does. A single-member row keeps the
      // member's own name in the one title it has always had.
      if (row.split) {
        const rowTitle = document.createElement('div');
        rowTitle.className = 'map-legend-row-title';
        rowTitle.textContent = row.title;
        rowNode.appendChild(rowTitle);
      }
      if (row.tiles?.length) rowNode.appendChild(this._legendTileGrid(row));
      for (const {
        layer, blockKey, entries, note, source, subtitle, bar, scope, segments, subSegments, segmentsLabel,
        selection, columns, fold, head, link, cards: mergedCards,
      } of row.members) {
        // Every card this block carries, each with the layer that owns it.
        const cards = mergedCards || (selection ? [{ layerId: layer?.id ?? null, selection }] : []);
        const group = document.createElement('div');
        group.className = row.split ? 'map-legend-group is-sub' : 'map-legend-group';
        // Which layer this block keys: a filming harness keeps one block on
        // screen, and a test can find it without matching translated titles.
        if (layer?.id) group.dataset.layer = layer.id;
        // And which of its blocks, when the layer publishes more than one.
        if (blockKey) group.dataset.block = blockKey;

        // A sub-title that would only repeat the row's says nothing, so it is
        // dropped rather than printed — the rule and the indent already say
        // "this belongs to the block above".
        // An extra block always goes by its own name: « Couverture 4G » alone
        // on screen is still not « Antennes ».
        // A FOLDED block is named by its fold: « Couleurs des projets » under
        // the card says what the block is, and a sub-title above the card
        // would name it twice.
        // A block with its own head is a card and names itself.
        const heading = (fold && row.split) || head
          ? null
          : (row.split || blockKey ? subtitle : this._displayName(layer));
        if (head) {
          // The member's own name on its row — the tile it is pressed by —
          // whether or not the row is split.
          const name = head.title || subtitle || this._displayName(layer);
          group.appendChild(legendHeadNode({ ...head, title: name }, legendScopeLabel(scope)));
        }
        if (heading && heading !== (row.split ? row.title : null)) {
          const title = document.createElement('div');
          title.className = 'map-legend-layer';
          title.textContent = heading;
          // The block's own EXTENT, on the line that names it: "84 ici" or
          // "Paris et Lyon, hors de cette vue". Same line on purpose — a key
          // that needs a second sentence to say where it applies gets read as
          // if it applied here.
          const extent = legendScopeLabel(scope);
          if (extent) {
            const span = document.createElement('span');
            span.className = 'map-legend-scope';
            span.textContent = extent;
            title.appendChild(span);
          }
          group.appendChild(title);
        }
        if (source) {
          const sourceNode = document.createElement('div');
          sourceNode.className = 'map-legend-source';
          sourceNode.textContent = source;
          group.appendChild(sourceNode);
        }

        // A SEGMENTED CONTROL, WHEN THE LAYER PUBLISHES ONE. « Tous · Vélos ·
        // Scooters » is a filter over the classes below, so it sits between
        // the block's name and its key, where the reader looks before reading
        // the dots. Same click path as a toggling key line: one delegated
        // listener, one param per press, and `fanOut` offers it to the row.
        if (segments.length) {
          group.appendChild(this._legendSegmentStrip(layer, segments, segmentsLabel, `${blockKey || layer.id}:`));
          // The follow-up choice, under the one that opened it: smaller, and
          // indented, so « Orange · SFR » reads as a detail of « Par opérateur ».
          if (subSegments.length) {
            const sub = this._legendSegmentStrip(layer, subSegments, '', `${blockKey || layer.id}:sub:`);
            sub.className += ' is-sub';
            group.appendChild(sub);
          }
        }

        // ORDERED CLASSES GET ONE BAR. Six stacked rows spend six lines saying
        // what a 300px track says at a glance — and the shape of the
        // distribution, which is the layer's whole argument, was never on
        // screen at all. The swatches below still carry the exact counts.
        if (bar) {
          const widths = legendBarWidths(entries);
          if (widths.length) {
            const track = document.createElement('div');
            track.className = 'map-legend-bar';
            entries.forEach((item, index) => {
              if (!(widths[index] > 0)) return;
              const segment = document.createElement('span');
              segment.className = 'map-legend-bar-segment';
              segment.style.width = `${widths[index].toFixed(2)}%`;
              if (item.color) segment.style.background = item.color;
              // Read by a screen reader in the order it is drawn; the visual
              // bar is decoration over counts that are printed either way.
              segment.title = `${item.label} — ${this._formatCount(item.count)}`;
              track.appendChild(segment);
            });
            track.setAttribute('role', 'img');
            track.setAttribute('aria-label', entries
              .map((item) => `${item.label} ${this._formatCount(item.count)}`).join(', '));
            group.appendChild(track);
          }
        }

        // THE CARD LEADS A FOLDED BLOCK. What the reader clicked is the answer;
        // the palette it is read against waits, folded, under it.
        if (fold) {
          for (const card of cards) {
            const node = group.appendChild(this._legendSelection({ id: card.layerId }, card.selection));
            selections.set(`${card.layerId}|${card.selection.key}`, { node, text: JSON.stringify(card.selection) });
          }
        }
        const foldNode = fold ? this._legendFold(row.rowId, fold, cards.length > 0) : null;
        if (foldNode) group.appendChild(foldNode);
        // Everything the block would have printed below its segments goes in
        // the fold when it has one.
        const body = foldNode ? foldNode.querySelector('.map-legend-fold-body') : group;

        // Entries of one CHANNEL sit side by side under the channel's name.
        // A layer painting two independent channels — shape for what, colour
        // for who — was printing two lists of the same population, and a
        // reader with no word for either added 84 and 84 and got 168.
        let channelList = null;
        let channelName = null;
        const entryHost = () => channelList || body;

        for (const item of entries) {
        const channel = typeof item.channel === 'string' && item.channel.trim() ? item.channel.trim() : null;
        if (bar || channel) {
          if (channel !== channelName || !channelList) {
            channelName = channel;
            if (channel) {
              const label = document.createElement('div');
              label.className = 'map-legend-channel';
              label.textContent = channel;
              body.appendChild(label);
            }
            channelList = document.createElement('div');
            channelList.className = 'map-legend-inline';
            // COLUMNS, FILLED DOWN FIRST. A ladder of eight classes side by side
            // wraps at whatever the rail's width allows and reads left to
            // right; in two columns of four it reads A to D, then E to G, the
            // way the classes rise.
            if (columns > 1) {
              const count = entries.filter((entry) => (entry.channel || null) === (channel || null)).length;
              channelList.classList.add('is-columns');
              channelList.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
              channelList.style.gridTemplateRows = `repeat(${Math.max(1, Math.ceil(count / columns))}, auto)`;
            }
            body.appendChild(channelList);
          }
        } else {
          channelList = null;
          channelName = null;
        }

        // A CAPTION IS NOT A CLASS. An entry flagged `heading` names the
        // channel the classes under it belong to, and it takes no swatch: an
        // empty slot before « Vitesse de charge » reads as a seventh class
        // drawn in nothing — and worse, it is the same hollow disc a layer
        // uses for its refused class (D3), so the caption and « puissance
        // inconnue » were two hollow rings one above the other. Same node and
        // same styling as a `channel` name, without forcing the entries under
        // it side by side.
        if (item.heading === true) {
          const caption = document.createElement('div');
          caption.className = 'map-legend-channel';
          caption.textContent = item.label;
          if (item.blurb) caption.title = item.blurb;
          entryHost().appendChild(caption);
          continue;
        }

        // A KEY LINE THAT IS ALSO ITS OWN SWITCH.
        //
        // An entry carrying `toggle: {param, value}` becomes a button: pressing
        // it sends that one parameter to the layer that published it. It is the
        // shortest possible distance between "I can see which mark that is" and
        // "show me only those", and it is why a layer with thirteen classes no
        // longer needs thirteen chips on a 300 px row.
        //
        // A `<button>` and not a div with a handler, so it is reachable by
        // keyboard and announced as pressable; `aria-pressed` carries the ON
        // state, which is the one thing the dimming alone would not say to a
        // screen reader.
        const toggle = item.toggle && typeof item.toggle.param === 'string'
          ? item.toggle
          : null;
        const entry = document.createElement(toggle ? 'button' : 'div');
        entry.className = 'map-legend-entry';
        if (toggle) {
          entry.type = 'button';
          entry.classList.add('is-toggle');
          this._bindLegendToggle(entry, layer, toggle);
          entry.setAttribute('aria-pressed', item.off ? 'false' : 'true');
          if (item.off) entry.classList.add('is-off');
        }
        // AN ACTION IS NOT A CLASS. « Tout afficher » releases a focus; it
        // gets no swatch, because a dot beside it would read as one more
        // operator drawn in some colour.
        if (item.action === true) {
          entry.classList.add('is-action');
          const text = document.createElement('span');
          text.className = 'map-legend-label';
          text.textContent = item.label;
          entry.appendChild(text);
          entryHost().appendChild(entry);
          continue;
        }

        const swatch = document.createElement('span');
        // Same contract as the row legend: the swatch IS the datum, and a
        // layer whose channel is SHAPE hands over its own glyph to be masked.
        // An entry with `color: null` is a deliberate "not drawn here" line —
        // it gets an empty slot so the text still aligns with the coloured
        // ones, and never a swatch that would imply it was mapped.
        swatch.className = item.glyph
          ? 'map-legend-swatch has-glyph'
          : (item.color ? 'map-legend-swatch' : 'map-legend-swatch is-unmapped');
        // AN AREA IS KEYED BY A PATCH, not a dot: a class painted over the
        // ground (a coverage rung) reads as a surface only if its swatch is
        // one. `pattern: 'hatch'` draws the patch the way the map draws that
        // class — stripes of the full colour over its translucent fill.
        if (item.swatch === 'area' && !item.glyph) swatch.className += ' is-area';
        // A LINE IS KEYED BY A STROKE: a route drawn as a hairline over the sea
        // reads as that route only if its swatch is one, not a dot — which is
        // what the landing points beside it are.
        else if (item.swatch === 'line' && !item.glyph) swatch.className += ' is-line';
        const hatched = item.pattern === 'hatch' && Boolean(item.color) && !item.glyph;
        if (hatched) {
          swatch.className += ' is-hatched';
          setCssVar(swatch, '--swatch-ink', item.color);
        } else if (item.color) {
          swatch.style.background = item.color;
        }
        if (item.glyph) {
          const mask = `url("${item.glyph}")`;
          swatch.style.webkitMaskImage = mask;
          swatch.style.maskImage = mask;
        }

        const text = document.createElement('span');
        text.className = 'map-legend-text';
        const label = document.createElement('span');
        label.className = 'map-legend-label';
        label.textContent = Number.isFinite(item.count)
          ? `${item.label} ${this._formatCount(item.count)}`
          : item.label;
        text.appendChild(label);
        // A blurb belongs to a STACKED entry. Side by side there is no column
        // to hang a sentence under, and one per class is what a block-level
        // sentence (`legendNote`) says once — so it moves to the tooltip
        // rather than being dropped, and the pointer still reaches it.
        if (item.blurb && channelList) {
          entry.title = item.blurb;
        } else if (item.blurb) {
          const blurb = document.createElement('span');
          blurb.className = 'map-legend-blurb';
          blurb.textContent = item.blurb;
          text.appendChild(blurb);
        }

        entry.append(swatch, text);
        // A MEASURE, NOT A COUNT: a class whose figure is an area or a length
        // carries it formatted (`value`, « 0,29 km² ») and it is printed at the
        // line's right edge, where the eye runs down a column of them.
        if (typeof item.value === 'string' && item.value.trim()) {
          const value = document.createElement('span');
          value.className = 'map-legend-value';
          value.textContent = item.value.trim();
          entry.appendChild(value);
        }
        entryHost().appendChild(entry);
        }
        // Under the classes, not above them: the classes are what the key is
        // FOR, and the disclosure qualifies them. It hangs off the SUB-BLOCK
        // and never off the row — what one layer had to leave out is not what
        // its neighbour left out.
        if (note) {
          const line = document.createElement('div');
          line.className = 'map-legend-note';
          line.textContent = note;
          body.appendChild(line);
        }
        // The document the block is drawn from, last: the key is read first,
        // and the source is where a reader who wants more goes next.
        if (link) {
          const anchor = document.createElement('a');
          anchor.className = 'map-legend-link';
          anchor.href = link.href;
          anchor.target = '_blank';
          anchor.rel = 'noopener noreferrer';
          anchor.textContent = link.label;
          anchor.dataset.focusKey = `link:${layer?.id ?? ''}`;
          body.appendChild(anchor);
        }
        if (!fold) {
          for (const card of cards) {
            const node = group.appendChild(this._legendSelection({ id: card.layerId }, card.selection));
            selections.set(`${card.layerId}|${card.selection.key}`, { node, text: JSON.stringify(card.selection) });
          }
        }
        rowNode.appendChild(group);
      }
      fragment.appendChild(rowNode);
    }
    // The key is rebuilt, not reconciled, so a focused control is a NEW node
    // after this line. Its focus key finds its successor and hands the focus
    // over; without it a keyboard reader who pressed a tile or a segment was
    // dropped back to the page within a second, by the next repaint.
    const focusKey = legendFocusKeyIn(list);
    list.replaceChildren(fragment);
    // Recorded once the list holds what it describes: a paint that threw half
    // way must not leave a signature that skips the next attempt.
    this._legendPainted = signature === null ? null : { list, signature };
    if (focusKey) findByFocusKey(list, focusKey)?.focus?.({ preventScroll: true });
    // A NEW selection is brought into view once; a repaint of the same one
    // leaves the reader's scroll where they put it. The key can repaint once
    // a second while its counts move, and scrolling on every pass would pin
    // the list.
    //
    // A card that LEARNED something is brought back too, until the reader
    // takes THAT card's list over. A card often opens before its answer: the
    // coverage spot says « Chargement… » for the few hundred milliseconds its
    // tile takes, the antenna waits for Cartoradio and its line of sight.
    // Revealed at one line, the card grew its table under the fold of a
    // 370 px key (measured at 1280 × 800 over the Mont-Blanc, 2026-09-22).
    const previous = this._legendSelections || new Map();
    const touched = this._legendSelectionTouched || new Set();
    this._legendSelections = selections;
    for (const key of touched) if (!selections.has(key)) touched.delete(key);
    this._legendSelectionTouched = touched;
    for (const [key, card] of selections) {
      const before = previous.get(key);
      if (!before) touched.delete(key);
      else if (before.text === card.text || touched.has(key)) continue;
      this._revealLegendSelection(list, key);
      break;
    }
  }

  /**
   * One strip of segments — a filter or a mode over the classes under it.
   *
   * Same click path as a toggling key line: one delegated listener, one param
   * per press, and `fanOut` offers it to the row. `focusPrefix` keys each
   * button for {@link _refreshMapLegend}'s focus carry-over.
   * @param {{id: string}} layer
   * @param {Array<object>} segments
   * @param {string} label The strip's accessible name.
   * @param {string} focusPrefix
   * @returns {HTMLElement}
   */
  _legendSegmentStrip(layer, segments, label, focusPrefix) {
    const strip = document.createElement('div');
    strip.className = 'map-legend-segments';
    strip.setAttribute('role', 'group');
    if (label) strip.setAttribute('aria-label', label);
    // SWATCH SEGMENTS: a segment carrying `color` is drawn filled in it,
    // with its label in dark ink — the DPE's seven lettered plates. The
    // strip then reads as the classes themselves, and a class pressed
    // off is dimmed rather than emptied, so its colour stays findable.
    if (segments.some((segment) => typeof segment.color === 'string' && segment.color)) {
      strip.className += ' is-swatches';
    }
    segments.forEach((segment, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      let className = 'map-legend-segment';
      button.textContent = segment.label;
      button.dataset.focusKey = `${focusPrefix}${segment.key || segment.label || index}`;
      if (typeof segment.color === 'string' && segment.color) {
        className += ' is-swatch';
        button.style.background = segment.color;
      }
      button.setAttribute('aria-pressed', segment.active ? 'true' : 'false');
      // Asked for and still arriving: the segment is lit, and says it is busy.
      if (segment.busy === true) button.setAttribute('aria-busy', 'true');
      if (segment.title) button.title = segment.title;
      const toggle = segment.toggle && typeof segment.toggle.param === 'string' ? segment.toggle : null;
      if (toggle) {
        className += ' is-toggle';
        this._bindLegendToggle(button, layer, toggle);
        // A segment that would blank the map is refused, not hidden:
        // the control keeps its shape under the reader's hand.
        if (segment.disabled === true) button.disabled = true;
      } else {
        // The lit « Tous »: pressing where one already is does nothing,
        // and says so rather than looking pressable.
        button.disabled = true;
      }
      button.className = className;
      strip.appendChild(button);
    });
    return strip;
  }

  /**
   * A row's members as TILES: icon, name and switch, one per member, in the
   * order the fusion table lays them out.
   *
   * A tile is a `<button aria-pressed>` — a switch a screen reader announces
   * as one — and it goes through the same path as the chip it replaces
   * ({@link _toggleFusionMember}), briefing and coverage flight included. A
   * lit tile wears its layer's MAP colour on its icon and border, so it also
   * says what that member looks like on the globe.
   * @param {{title: string, tiles: Array<object>}} row
   * @returns {HTMLElement}
   */
  _legendTileGrid(row) {
    const grid = document.createElement('div');
    grid.className = 'map-legend-tiles';
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', row.title);
    for (const tile of row.tiles) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'map-legend-tile'
        + (tile.active ? ' is-on' : '')
        + (tile.offCoverage ? ' is-offcoverage' : '');
      button.dataset.tileLayer = tile.id;
      if (tile.part) button.dataset.tilePart = tile.part;
      button.dataset.focusKey = tile.part ? `tile:${tile.id}:${tile.part}` : `tile:${tile.id}`;
      button.setAttribute('aria-pressed', tile.active ? 'true' : 'false');
      if (tile.title) button.title = tile.title;
      setCssVar(button, '--tile-color', tile.color);
      if (tile.icon) setCssVar(button, '--tile-icon', `url("${tile.icon}")`);

      const icon = document.createElement('span');
      icon.className = 'map-legend-tile-icon';
      icon.setAttribute('aria-hidden', 'true');
      const toggle = document.createElement('span');
      toggle.className = 'map-legend-tile-switch';
      toggle.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.className = 'map-legend-tile-label';
      label.textContent = tile.label;
      button.append(icon, toggle, label);
      grid.appendChild(button);
    }
    return grid;
  }

  /**
   * Scroll a new selection card into view, and keep it there while the rail
   * settles.
   *
   * The card lands in the key BEFORE the rail's layout pass hands the key its
   * height: scrolled at insertion, it was whole in a key about to shrink, and
   * the pass then cut it under the price — measured at 1440 × 900 with the
   * DVF key, 568 px of content in 403 px of list and the list still at its
   * top. So the list's box is watched for a short window and the card is
   * revealed again each time that box changes, until the reader scrolls,
   * clicks or touches the list themselves — which also hands them the list
   * for the rest of the selection (`_legendSelectionTouched`).
   *
   * @param {HTMLElement} list `#map-legend-items`.
   * @param {string} key Which card, as `<layer id>|<selection key>`: the node
   *   is looked up again on every pass, since the key is rebuilt around it.
   */
  _revealLegendSelection(list, key) {
    const reveal = () => {
      this._legendSelections?.get(key)?.node?.scrollIntoView?.({ block: 'nearest' });
    };
    reveal();
    this._stopLegendReveal?.();
    if (typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(reveal);
    const events = ['wheel', 'pointerdown', 'touchstart', 'keydown'];
    let timer = null;
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      for (const type of events) list.removeEventListener(type, onReader);
      if (this._stopLegendReveal === stop) this._stopLegendReveal = null;
    };
    const onReader = () => {
      this._legendSelectionTouched?.add(key);
      stop();
    };
    observer.observe(list);
    for (const type of events) list.addEventListener(type, onReader, { passive: true });
    timer = setTimeout(stop, LEGEND_SELECTION_REVEAL_MS);
    this._stopLegendReveal = stop;
  }

  /**
   * The card of the selected object, as a section of its layer's key block.
   *
   * WHY HERE AND NOT OVER THE MAP. A card anchored on a marker covers the
   * block around it, which is the block the reader is reading; the key sits in
   * the rail beside the map and already carries the classes the card's colour
   * is read against. The layer keeps a tag over the object on the globe — its
   * title alone — so map and card still point at each other.
   *
   * Everything is `textContent`, and the link is an `https:` URL or nothing:
   * the strings come from registers, not from us.
   *
   * @param {{id: string}} layer
   * @param {object} selection From {@link legendSelectionOf}.
   * @returns {HTMLElement}
   */
  _legendSelection(layer, selection) {
    const section = document.createElement('section');
    section.className = 'map-legend-selection';
    section.setAttribute('aria-label', selection.title);
    const add = (className, text, tag = 'div') => {
      const node = document.createElement(tag);
      node.className = className;
      node.textContent = text;
      section.appendChild(node);
      return node;
    };
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'map-legend-selection-close';
    close.dataset.selectionLayer = String(layer.id);
    close.setAttribute('aria-label', messages().legendSelection.close);
    close.title = messages().legendSelection.close;
    close.textContent = '×';
    section.appendChild(close);
    if (selection.kicker) add('map-legend-selection-kicker', selection.kicker);
    if (selection.emblem) {
      // The mark beside the name, the name and its small print in a column.
      const identity = document.createElement('div');
      identity.className = 'map-legend-selection-identity';
      identity.appendChild(legendSelectionEmblem(selection.emblem));
      const column = document.createElement('div');
      column.className = 'map-legend-selection-identity-text';
      const title = document.createElement('div');
      title.className = 'map-legend-selection-title';
      title.textContent = selection.title;
      column.appendChild(title);
      for (const meta of selection.meta) {
        const node = document.createElement('div');
        node.className = 'map-legend-selection-meta';
        node.textContent = meta;
        column.appendChild(node);
      }
      identity.appendChild(column);
      section.appendChild(identity);
    } else {
      add('map-legend-selection-title', selection.title);
      for (const meta of selection.meta) add('map-legend-selection-meta', meta);
    }
    if (selection.headline) add('map-legend-selection-headline', selection.headline);
    if (selection.badge) {
      const badge = add('map-legend-selection-badge', selection.badge.label, 'span');
      if (selection.badge.color) setCssVar(badge, '--badge-ink', selection.badge.color);
    }
    if (selection.chips) {
      if (selection.chips.caption) add('map-legend-selection-caption is-heading', selection.chips.caption);
      const strip = document.createElement('div');
      strip.className = 'map-legend-selection-chips';
      for (const item of selection.chips.items) {
        const chip = document.createElement('span');
        chip.className = selection.chips.outline
          ? 'map-legend-selection-chip is-outline'
          : 'map-legend-selection-chip';
        chip.textContent = item.label;
        if (item.color && selection.chips.outline) setCssVar(chip, '--chip-ink', item.color);
        else if (item.color) chip.style.background = item.color;
        strip.appendChild(chip);
      }
      if (selection.chips.text) {
        const range = document.createElement('span');
        range.className = 'map-legend-selection-chips-text';
        range.textContent = selection.chips.text;
        strip.appendChild(range);
      }
      section.appendChild(strip);
    }
    for (const line of selection.lines) add('map-legend-selection-line', line);
    if (selection.board) section.appendChild(legendSelectionBoard(selection.board));
    if (selection.rows) section.appendChild(this._legendSelectionRows(selection.rows));
    if (selection.steps) section.appendChild(legendSelectionSteps(selection.steps));
    if (selection.notice) {
      const notice = document.createElement('div');
      notice.className = 'map-legend-selection-notice';
      const head = document.createElement('div');
      head.className = 'map-legend-selection-notice-title';
      head.textContent = selection.notice.title;
      notice.appendChild(head);
      if (selection.notice.text) {
        const body = document.createElement('div');
        body.className = 'map-legend-selection-notice-text';
        body.textContent = selection.notice.text;
        notice.appendChild(body);
      }
      section.appendChild(notice);
    }
    if (selection.metric) {
      if (selection.metric.heading) add('map-legend-selection-caption is-heading', selection.metric.heading);
      const metric = document.createElement('div');
      metric.className = 'map-legend-selection-metric';
      const swatch = document.createElement('span');
      swatch.className = 'map-legend-selection-swatch';
      if (selection.metric.color) swatch.style.background = selection.metric.color;
      const text = document.createElement('div');
      text.className = 'map-legend-selection-metric-text';
      const value = document.createElement('div');
      value.className = 'map-legend-selection-value';
      value.textContent = selection.metric.value;
      text.appendChild(value);
      for (const caption of selection.metric.caption) {
        const node = document.createElement('div');
        node.className = 'map-legend-selection-caption';
        node.textContent = caption;
        text.appendChild(node);
      }
      metric.append(swatch, text);
      section.appendChild(metric);
    }
    if (selection.footnote) add('map-legend-selection-footnote', selection.footnote);
    if (selection.list) section.appendChild(this._legendSelectionList(selection));
    if (selection.link) {
      const link = add('map-legend-selection-link', selection.link.label, 'a');
      link.href = selection.link.href;
      link.target = '_blank';
      link.rel = 'noopener';
    }
    if (selection.source) add('map-legend-selection-source', selection.source);
    return section;
  }

  /**
   * A selection's table of named values — the level of each of the four
   * operators at a clicked point.
   *
   * A real `<table>`, so a screen reader announces the rows as rows. The meter
   * is bars, not a colour: a swatch in the key's pink would read as one of the
   * classes above it, and the four levels are an order a phone already taught
   * everyone to read as bars.
   *
   * @param {{caption: ?string, items: Array<object>}} rows From {@link legendSelectionOf}.
   * @returns {HTMLElement}
   */
  _legendSelectionRows(rows) {
    const block = document.createElement('div');
    block.className = 'map-legend-selection-rows';
    if (rows.caption) {
      const caption = document.createElement('div');
      caption.className = 'map-legend-selection-caption is-heading';
      caption.textContent = rows.caption;
      block.appendChild(caption);
    }
    const table = document.createElement('table');
    const body = document.createElement('tbody');
    for (const item of rows.items) {
      const row = document.createElement('tr');
      const name = document.createElement('th');
      name.scope = 'row';
      name.textContent = item.label;
      const value = document.createElement('td');
      if (item.meter) {
        const meter = document.createElement('span');
        meter.className = 'map-legend-selection-bars';
        meter.setAttribute('aria-hidden', 'true');
        for (let step = 1; step <= item.meter.max; step += 1) {
          const bar = document.createElement('i');
          if (step <= item.meter.value) bar.className = 'is-on';
          meter.appendChild(bar);
        }
        value.appendChild(meter);
      }
      const label = document.createElement('span');
      label.textContent = item.value || '';
      value.appendChild(label);
      row.append(name, value);
      body.appendChild(row);
    }
    table.appendChild(body);
    block.appendChild(table);
    return block;
  }

  /**
   * A block's classes folded under their title — « Couleurs des projets ».
   *
   * Open by default while no card is on screen, since the classes are then all
   * the block says; folded under a card, as the mock draws it. The reader's own
   * choice outlives the repaint and the next card: it is recorded from the
   * summary's CLICK, not from `toggle`, which also fires when the open state
   * is set here.
   * @param {string} rowId
   * @param {string} title
   * @param {boolean} hasCards
   * @returns {HTMLElement}
   */
  _legendFold(rowId, title, hasCards) {
    if (!this._legendFoldOpen) this._legendFoldOpen = new Map();
    const key = `${rowId}|${title}`;
    const details = document.createElement('details');
    details.className = 'map-legend-fold';
    const chosen = this._legendFoldOpen.get(key);
    details.open = typeof chosen === 'boolean' ? chosen : !hasCards;
    const summary = document.createElement('summary');
    summary.className = 'map-legend-fold-title';
    summary.textContent = title;
    summary.dataset.focusKey = `fold:${key}`;
    summary.addEventListener('click', () => {
      this._legendFoldOpen.set(key, !details.open);
    });
    const body = document.createElement('div');
    body.className = 'map-legend-fold-body';
    details.append(summary, body);
    return details;
  }

  /**
   * The records behind a selection, folded under one button — the DPE's
   * « Voir les 16 diagnostics ».
   *
   * A `<details>`, so it opens by keyboard and says whether it is open without
   * a line of script. Its OPEN STATE OUTLIVES THE REPAINT: the key is rebuilt
   * as often as once a second while its counts move, and a list that folded
   * itself back every second would be a list nobody could read. The manager
   * remembers which selection's list the reader opened, and a new selection
   * starts folded.
   *
   * Every line is `textContent`, and a link is an `https:` URL or nothing —
   * {@link legendSelectionOf} has already dropped the rest.
   *
   * @param {object} selection From {@link legendSelectionOf}.
   * @returns {HTMLElement}
   */
  _legendSelectionList(selection) {
    const { list } = selection;
    const block = document.createElement('div');
    block.className = 'map-legend-selection-list';
    if (list.caption) {
      const caption = document.createElement('div');
      caption.className = 'map-legend-selection-caption is-heading';
      caption.textContent = list.caption;
      block.appendChild(caption);
    }
    const details = document.createElement('details');
    details.open = this._legendSelectionListOpen === selection.key;
    details.addEventListener('toggle', () => {
      if (details.open) this._legendSelectionListOpen = selection.key;
      else if (this._legendSelectionListOpen === selection.key) this._legendSelectionListOpen = null;
    });
    const summary = document.createElement('summary');
    summary.textContent = list.summary;
    details.appendChild(summary);
    const items = document.createElement('ol');
    for (const item of list.items) {
      const row = document.createElement('li');
      if (item.label) {
        const chip = document.createElement('span');
        chip.className = 'map-legend-selection-chip is-small';
        chip.textContent = item.label;
        if (item.color) chip.style.background = item.color;
        row.appendChild(chip);
      }
      const text = document.createElement(item.href ? 'a' : 'span');
      text.className = 'map-legend-selection-list-text';
      text.textContent = item.text || '';
      if (item.href) {
        text.href = item.href;
        text.target = '_blank';
        text.rel = 'noopener';
        if (item.title) text.title = item.title;
      }
      row.appendChild(text);
      items.appendChild(row);
    }
    details.appendChild(items);
    block.appendChild(details);
    return block;
  }

  /**
   * What a row says while it is OFF — the one state in which the layer itself
   * cannot speak.
   *
   * Two facts belong here and nowhere else, because both are decided before
   * anything loads: WHAT IS UNDER THE ROW, and WHETHER IT WILL DRAW AT ALL
   * from where the camera is.
   *
   * WHY NOT GREYED CHIPS. The strip is empty while a row is off, by product
   * decision (2026-09-14): a panel that painted 25 dim buttons over 33 rows is
   * a panel nobody reads. But a fusion that nobody can SEE is a fusion that
   * hid a layer rather than filing it, so the chips' labels are printed here
   * as TEXT, on a line that already exists, at the cost of no new pixel.
   *
   * THREE NAMES, THEN A COUNT. The meta line is one line at 300 px, and « +2 »
   * carries the same information as two names that would be truncated anyway.
   *
   * @returns {string} The line, or '' when the row has nothing extra to say.
   */
  _dormantMetaText(layer) {
    const parts = [];
    const companions = this._fusionCompanions(layer.id);
    const rowTiles = fusionRowTilesFor(layer.id);
    if (rowTiles) {
      // A row with tiles under it names its TILES: they are what the reader
      // will find when the row is on, and « Autorisations, Sur parcelle » named
      // two layers that one tile now switches together.
      parts.push(rowTiles.map((tile) => tile.label).join(', '));
    } else if (companions.length) {
      const primaryChip = fusionPrimaryChipFor(layer.id);
      const names = (primaryChip ? [primaryChip, ...companions] : companions)
        .map((entry) => entry.chip)
        .filter(Boolean);
      const shown = names.slice(0, 3).join(', ');
      parts.push(names.length > 3 ? `${shown} +${names.length - 3}` : shown);
    }
    // LAST, so it is the word the line ends on: it is the one that predicts
    // whether switching the row on will show anything.
    if (layer.tags?.closeRange) parts.push(messages().meta.closeRange);
    return parts.join(' · ');
  }

  /**
   * The source a row names, in the reader's language.
   *
   * THREE STRINGS, AND THEY ARE NOT INTERCHANGEABLE. `stats.source` is what the
   * loaded module says it actually reached — `adsb.lol` when the civil flights
   * fall back off OpenSky — and it always wins, because it is the only one
   * that can be news. `sourceLabel` is the registry's wording for the layer's
   * declared source, and it exists for the thirteen whose `source` is French
   * words rather than publisher names ("cadastre PCI vecteur"). `source` is the
   * module's own, and it is what everything else still prints.
   *
   * The equality test is what keeps the substitution honest: a module that
   * merely echoes its declared source into its stats gets the translated line,
   * and a module that names a different feed keeps its own word.
   *
   * @param {object} layer `getAll()` projection.
   * @param {object} stats The layer's current stats.
   * @returns {string} The source line.
   */
  _sourceLine(layer, stats) {
    const live = typeof stats?.source === 'string' && stats.source.trim() ? stats.source.trim() : '';
    if (live && live !== layer.source) return live;
    return layer.sourceLabel || layer.source;
  }

  _buildMetaText(layer) {
    const stats = layer.stats || {};
    const feedState = layerFeedState(stats);
    const m = messages();
    const stateLabel = feedStateLabel(feedState);
    const source = this._sourceLine(layer, stats);
    const lifecycleState = layer.lifecycleState || (layer.enabled ? 'enabled' : 'disabled');
    if (lifecycleState === 'enabling' || lifecycleState === 'disabling') {
      return `${lifecycleState.toUpperCase()} · ${source}`;
    }
    if (layer.lifecycleUncertain) {
      return `${m.feedState.uncertain} · ${source} · ${m.meta.reconciliation}`;
    }
    // An OFF row has no module loaded and therefore no stats worth printing:
    // the age it would show is `jamais`, which is true and useless. What it can
    // say is what it holds and whether it needs a close camera.
    if (!layer.enabled) {
      const dormant = this._dormantMetaText(layer);
      if (dormant) return `${source} · ${dormant}`;
    }
    // GUIDANCE BEFORE FAULT — the same carve-out `layerFeedState()` makes for
    // the chip. A layer at its zoom gate is not failing, and the two halves of
    // one row must not disagree about that. Without this, a zoom prompt that a
    // layer happened to put in `stats.error` printed in the fault slot under a
    // green ON chip, and the row read as broken while the layer was fine.
    //
    // The guidance TEXT is read from `loadingLabel` first — that is where the
    // layers which got this right already put it (`roadStatusFrance`,
    // `transitFrance`, `sharedMobilityFrance`) — and falls back to whatever the
    // layer left in `error`, so a layer is never silenced for having stored its
    // prompt in the wrong field. It is presented as a prompt either way.
    const status = typeof stats.status === 'string' ? stats.status.toLowerCase() : '';
    const guidanceLabel = typeof stats.loadingLabel === 'string' && stats.loadingLabel.trim()
      ? stats.loadingLabel.trim()
      : '';
    const presentedError = stats.error || stats.lastError || stats.managerRefreshError;
    if (GUIDANCE_STATUSES.has(status) && !stats.loading) {
      const prompt = guidanceLabel || (presentedError ? String(presentedError) : '');
      if (prompt) return `${source} · ${prompt}`;
    }
    if (presentedError) {
      if (typeof stats.retryInSec === 'number' && stats.retryInSec > 0) {
        return `${stateLabel} · ${source} · ${presentedError}${m.meta.retryIn(stats.retryInSec)}`;
      }
      return `${stateLabel} · ${source} · ${presentedError}`;
    }
    // WHAT THE AGE MEANS (CARTOGRAPHY E2). The registry has always carried a
    // `cadence` facet — `live` / `periodic` / `static` — validated at boot
    // (`layerTaxonomy.js` throws on an invalid one) and displayed nowhere. The
    // cost of that silence is concentrated on `static`: a pack bundled in the
    // repo printed "il y a 4 min", which reads as freshness when it is only the
    // moment the file was parsed. A static layer now says it is a fixed
    // snapshot; a live one says it is a stream. `periodic` keeps the plain age,
    // which is exactly what an age means there.
    const cadence = layer.tags?.cadence || null;
    const ago = cadence === 'static'
      ? m.meta.frozenSnapshot
      : (stats.lastUpdate
        ? `${cadence === 'live' ? m.meta.streamPrefix : ''}${this._timeAgo(stats.lastUpdate)}`
        : m.meta.never);
    // COVERAGE — the boundary of what the layer could have drawn at all
    // (CARTOGRAPHY H1: a map states the edge of its own data). Three layers
    // publish it — "533 of 892 measuring sea", "RRN non concédé", "couverture
    // mondiale" — and it was only ever read in the `fallback` branch
    // below, which none of them reach. `marineBuoys.js` even asserts in a
    // comment that "the manager prints it into the chip"; it did not.
    // A string by contract (`coverageLabel()` documents why), so a layer
    // handing over an object cannot print "[object Object]" here.
    const coverage = typeof stats.coverage === 'string' && stats.coverage.trim()
      ? `${stats.coverage.trim()} · `
      : '';
    if (stats.loading) {
      const loadingLabel = typeof stats.loadingLabel === 'string' && stats.loadingLabel.trim()
        ? stats.loadingLabel.trim()
        : m.meta.loading;
      return `${source} · ${loadingLabel}`;
    }
    if (feedState === 'fallback') {
      const detail = typeof stats.loadingLabel === 'string' && stats.loadingLabel.trim()
        ? stats.loadingLabel.trim()
        : (stats.coverage || ago);
      return `${stateLabel} · ${source} · ${detail}`;
    }
    if (feedState === 'stale') {
      const retry = typeof stats.retryInSec === 'number' && stats.retryInSec > 0
        ? m.meta.retryIn(stats.retryInSec)
        : '';
      return `${stateLabel} · ${source} · ${coverage}${ago}${retry}`;
    }
    if (typeof stats.loadingLabel === 'string' && stats.loadingLabel.trim()) {
      return `${source} · ${coverage}${stats.loadingLabel.trim()}`;
    }
    return `${source} · ${coverage}${ago}`;
  }

  _syncToggleButton(button, layer) {
    const feedState = layer.enabled ? layerFeedState(layer.stats) : 'off';
    const transitioning = layer.lifecycleState === 'enabling' || layer.lifecycleState === 'disabling';
    const uncertain = Boolean(layer.lifecycleUncertain);
    button.classList.toggle('active', layer.enabled);
    button.classList.toggle('transitioning', transitioning);
    button.classList.toggle('enabling', layer.lifecycleState === 'enabling');
    button.classList.toggle('disabling', layer.lifecycleState === 'disabling');
    button.classList.toggle('lifecycle-uncertain', uncertain);
    for (const state of FEED_STATES) {
      button.classList.toggle(`feed-${state}`, layer.enabled && !uncertain && feedState === state);
    }
    writeProperty(button.dataset, 'feedState', transitioning
      ? layer.lifecycleState
      : (uncertain ? 'uncertain' : feedState));
    writeProperty(button, 'disabled', transitioning);
    writeText(button, transitioning
      ? layer.lifecycleState.toUpperCase()
      : (uncertain ? messages().feedState.uncertain : feedStateLabel(layer.enabled ? feedState : 'off')));
    writeAttribute(button, 'aria-label', `${this._displayName(layer)}: ${button.textContent}`);
  }

  _formatCount(n) {
    if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
    return String(n);
  }

  // Freshness sits on the same line as the layer's own name, and both are now
  // read from a catalog at paint time — `Vols en direct · OpenSky Network ·
  // just now` was the mixed reading that started this. The five-second floor
  // is kept as its own word: `il y a 0 s` is true and reads like a stopwatch.
  _timeAgo(timestamp) {
    const diff = Math.floor((Date.now() - timestamp) / 1000);
    if (diff < 5) return messages().meta.justNow;
    if (diff < 60) return formatAge(diff, 's');
    if (diff < 3600) return formatAge(Math.floor(diff / 60), 'min');
    return formatAge(Math.floor(diff / 3600), 'h');
  }
}
