#!/usr/bin/env node
/**
 * Prints the relay's allowlist, `/etc/relais-permis/hotes` on the relay machine.
 *
 *   npm run permits:relay-hosts > hotes
 *
 * The hosts come from `scripts/lib/permitListRelay.mjs` (the measured domains
 * and hosts) and from the permit lists flagged `source.relay`. The relay
 * refuses any host missing from the file, so a host added there is installed
 * here too (docs/DEPLOY.md, "Hosts read through a relay").
 */
import { permitRelayAllowlist } from './lib/permitListRelay.mjs';
import { PERMIT_LISTS } from '../src/data/permitListsFeed.js';

process.stdout.write(permitRelayAllowlist(PERMIT_LISTS));
