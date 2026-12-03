/**
 * The relay some permit hosts are read through.
 *
 * WHY. Some hosts of public legal postings drop or refuse every connection from
 * the staging box's address and serve the same pages normally to another
 * network. Their permits are postings the municipality must display, so the
 * sweeps keep reading them, once a night at their usual pace, through a small
 * HTTP relay on that other network (docs/DEPLOY.md, "Hosts read through a
 * relay"; the relay is `deploy/thinkcentre/relais-permis.py`). Two waves:
 *
 * - 2026-11-15: ten small towns' WordPress sites — nine on one host family that
 *   silently dropped the box's address, and Nevoy, which answered it 403. A
 *   city opts in with `source.relay: true` in its registry entry.
 * - 2026-12-03: the box moved to a new server and a new IPv4 address, and its
 *   first night there read 279 of 1 854 Cart@DS municipalities, 1 of 1 986
 *   Sirap ones, 0 of 84 e-permis ones and 66 fewer DematDOC registers. Every
 *   source host was asked for its robots.txt from the box and from the house
 *   that day: 300 of 616 failed from the box only (259 connection timeouts, 38
 *   HTTP 403 — CloudFront's "Request blocked" for Sirap — two 500s, one reset)
 *   and answered the house. They are {@link PERMIT_RELAY_DOMAINS} and
 *   {@link PERMIT_RELAY_HOSTS}, read through the relay whatever source names
 *   them, so a Cart@DS board, a Sirap PU and a town's list alike.
 *
 * When `PERMIT_LIST_RELAY` names the relay (`http://<host>:<port>`), a GET or
 * POST to such a host goes to `<relay>/fetch?url=<the address>` instead, with
 * its body and headers; unset — dev, CI, a self-hosted instance — every
 * request goes direct, as before. The relay follows redirects, passes the
 * status, the body, `Content-Type`, `ETag`, `Last-Modified`, `Retry-After`
 * and every `Set-Cookie` through, and forwards the headers a reader sets
 * (`Cookie`, `Referer`, `Origin`, `Authorization`...), so the readers see the
 * site's own answer. Pacing, the user agent and the robots.txt check stay on
 * this side, keyed on the site's address, not the relay's. A request that
 * asks `redirect: 'manual'` goes direct: the relay always follows.
 *
 * A failure of the RELAY ITSELF — a host it does not serve, a site it could not
 * reach, a body over its ceiling — carries an `X-Relay-Error` header and is
 * thrown here, so the caller treats it like a site that did not answer: tried
 * again the next night, never cached as the site's refusal (a 5xx robots.txt
 * would otherwise read as "refuses all" for a day).
 */

/**
 * Domains every host of which is read through the relay, measured 2026-12-03
 * from the new box: Cart@DS on geosphere.fr (168 of 170 hosts failed, two
 * answered both sides), Sirap (31 PU hosts and `portail-usager`, all failed),
 * DematDOC (62 of 62) and the e-permis API and token hosts on clicmap.fr
 * (connection timeouts, or 11 s connects one time in two).
 */
export const PERMIT_RELAY_DOMAINS = Object.freeze(['geosphere.fr', 'sirap.com', 'dematdoc.eu', 'clicmap.fr']);

/**
 * Single hosts read through the relay, measured the same day: Cart@DS boards
 * on the publishers' own domains, and towns' own sites.
 */
export const PERMIT_RELAY_HOSTS = Object.freeze([
  'actes.beziers.fr',
  'ads.bourgesplus.fr',
  'ads.paysvoironnais.com',
  'affichagelegal.larochelle.fr',
  'citoyen.chalonsenchampagne.fr',
  'demarche-urbanisme.ville-salazie.fr',
  'intrageo.dax.fr',
  'portail-urbanisme.cc-vallee-herault.fr',
  'portail-urbanisme.ville-voiron.fr',
  'portail-usager.saintmande.fr',
  'portail.ville-bourges.fr',
  'portailprourba.grandreims.fr',
  'sig.grand-dole.fr',
  'sig.lsoagglo.fr',
  'urba.marneetgondoire.fr',
  'urbanisme.antibes-juanlespins.com',
  'urbanisme.chateauneuf-les-martigues.fr',
  'urbanisme.choisyleroi.fr',
  'urbanisme.gmvagglo.bzh',
  'urbanisme.haute-bigorre.fr',
  'urbanisme.mairie-orly.fr',
  'urbanisme.saint-etienne-metropole.fr',
  'urbanisme.ville-gardanne.fr',
  'urbanisme.ville-valenton.fr',
  'www.cercoux.fr',
  'www.verines.fr',
]);

/** The header the relay marks its own failures with. */
export const PERMIT_LIST_RELAY_ERROR_HEADER = 'x-relay-error';

/**
 * The relay's base address from `PERMIT_LIST_RELAY`, or null: an http(s) URL,
 * without its query, hash or trailing slash.
 *
 * @param {?string} value
 * @returns {?string}
 */
export function resolvePermitListRelay(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.search = '';
  url.hash = '';
  return url.href.replace(/\/+$/, '');
}

/**
 * Every host a city flagged `source.relay` is read from: its page's and, for a
 * WordPress site whose API lives elsewhere, its `wpBase`'s.
 *
 * @param {Iterable<{page: string, source?: {relay?: boolean, wpBase?: string}}>} cities
 * @returns {Set<string>}
 */
export function permitListRelayHosts(cities) {
  const hosts = new Set();
  for (const city of cities) {
    if (city.source?.relay !== true) continue;
    for (const address of [city.page, city.source.wpBase]) {
      if (address) hosts.add(new URL(address).hostname);
    }
  }
  return hosts;
}

/**
 * Whether a hostname is read through the relay: one of `hosts`, or `domains`
 * itself or any host under it.
 *
 * @param {string} hostname
 * @param {{hosts: Set<string>, domains?: Iterable<string>}} route
 * @returns {boolean}
 */
export function isPermitRelayHost(hostname, { hosts, domains = [] }) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  if (hosts.has(host)) return true;
  for (const domain of domains) if (host === domain || host.endsWith(`.${domain}`)) return true;
  return false;
}

/**
 * Where a request is sent: the relay's address for a GET or POST to a relayed
 * host, the address itself otherwise.
 *
 * @param {string} url
 * @param {{method?: string, redirect?: string}} init
 * @param {{relay: ?string, hosts: Set<string>, domains?: Iterable<string>}} options
 * @returns {string}
 */
export function permitListRelayTarget(url, init, { relay, hosts, domains = [] }) {
  if (!relay) return url;
  const method = (init?.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'POST') return url;
  if (init?.redirect === 'manual') return url;
  if (!isPermitRelayHost(new URL(url).hostname, { hosts, domains })) return url;
  return `${relay}/fetch?${new URLSearchParams({ url })}`;
}

/**
 * `send` (a `fetch`), with the relayed hosts' GETs and POSTs sent through the
 * relay. Returns `send` itself when no relay is configured or nothing is
 * relayed.
 *
 * @param {typeof fetch} send
 * @param {{relay?: ?string, cities?: Iterable<object>, hosts?: Iterable<string>, domains?: Iterable<string>}} options
 *   `relay` is the raw `PERMIT_LIST_RELAY`; `cities` adds the hosts of the
 *   cities flagged `source.relay`; `hosts` and `domains` default to the
 *   measured {@link PERMIT_RELAY_HOSTS} and {@link PERMIT_RELAY_DOMAINS}.
 * @returns {typeof fetch}
 */
export function permitListRelayFetch(send, {
  relay, cities = [], hosts = PERMIT_RELAY_HOSTS, domains = PERMIT_RELAY_DOMAINS,
}) {
  const base = resolvePermitListRelay(relay);
  const route = { hosts: new Set([...permitListRelayHosts(cities), ...hosts]), domains: [...domains] };
  if (!base || (!route.hosts.size && !route.domains.length)) return send;
  return async (url, init = {}) => {
    const target = permitListRelayTarget(url, init, { relay: base, ...route });
    if (target === url) return send(url, init);
    const response = await send(target, init);
    const failure = response?.headers?.get?.(PERMIT_LIST_RELAY_ERROR_HEADER);
    if (!failure) return response;
    await response.body?.cancel?.().catch?.(() => {});
    throw new Error(`relay: ${failure} (HTTP ${response.status})`);
  };
}

/**
 * The relay's allowlist (`/etc/relais-permis/hotes` on the relay machine): one
 * host per line, a domain as `.<domain>`. Printed by
 * `npm run permits:relay-hosts`; the relay refuses a host missing from it.
 *
 * @param {Iterable<object>} cities The permit lists; the `relay: true` ones count.
 * @returns {string}
 */
export function permitRelayAllowlist(cities) {
  const lines = [
    '# relais-permis allowlist, written by `npm run permits:relay-hosts` (scripts/lib/permitListRelay.mjs).',
    '# One host per line; `.<domain>` allows the domain and every host under it.',
    '# After an edit: sudo systemctl restart relais-permis',
    ...PERMIT_RELAY_DOMAINS.map((domain) => `.${domain}`),
  ];
  const hosts = new Set([...permitListRelayHosts(cities), ...PERMIT_RELAY_HOSTS]);
  // A town's site answers on its bare name and its `www.` one, and redirects
  // from one to the other; the relay checks every redirect against this list.
  for (const host of [...hosts]) {
    if (host.startsWith('www.')) hosts.add(host.slice(4));
    else if (host.split('.').length === 2) hosts.add(`www.${host}`);
  }
  lines.push(...[...hosts].filter((host) => !isPermitRelayHost(host, { hosts: new Set(), domains: PERMIT_RELAY_DOMAINS })).sort());
  return `${lines.join('\n')}\n`;
}
