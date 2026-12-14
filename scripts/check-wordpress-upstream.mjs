/** Read upstream version metadata. A scheduled observation never updates a pin. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { compatibilityLanes } from './proof-gutenberg-compat.mjs';

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

function compare(label, expected, observed) {
  console.log(label, { expected, observed });
  if (expected !== observed) process.exitCode = 1;
}

const [previous, current, plugin] = compatibilityLanes;
const versions = await (await get('https://api.wordpress.org/core/stable-check/1.0/')).json();
const releases = Object.keys(versions).filter(key => /^\d+\.\d+(?:\.\d+)?$/.test(key))
  .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
const family = previous.core.split('.').slice(0, 2).join('.');
compare('Maintained core', previous.core, releases.find(v => v === family || v.startsWith(family + '.')));
compare('Current core', current.core, releases[0]);
const gutenberg = await (await get('https://api.wordpress.org/plugins/info/1.2/?action=plugin_information&request%5Bslug%5D=gutenberg')).json();
compare('Gutenberg', plugin.gutenberg, gutenberg.version);
for (const [directory, kind] of [['theme', 'theme'], ['authoring', 'block']]) {
  const provenance = JSON.parse(await readFile(new URL(`../src/${directory}/vendor/wordpress-${kind}.schema.7.2.provenance.json`, import.meta.url)));
  const bytes = await (await get(provenance.schemaUrl)).arrayBuffer();
  compare(kind + ' schema', provenance.sha256, createHash('sha256').update(new Uint8Array(bytes)).digest('hex'));
}
