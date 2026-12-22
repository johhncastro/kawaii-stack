// Public domains from services.json. Only id and domain are ever taken from
// the file; the rest of it (env, args, paths) stays out of the UI.

import fs from 'node:fs';

const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const HOST_NAME = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`, 'i');

// Map of service id -> domain. Empty on any problem: links are optional.
export function readDomains(configPath) {
  try {
    const text = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    const domains = new Map();
    for (const { id, domain } of JSON.parse(text).services) {
      if (typeof domain === 'string' && HOST_NAME.test(domain)) domains.set(id, domain);
    }
    return domains;
  } catch {
    return new Map();
  }
}
