/**
 * MAGECTOR_EXTRA_ROOTS: other Magento trees magento_read and magento_grep may read, by name —
 * e.g. the same shop for another country. Only these names are accepted from a tool call; a path
 * is not, so a call cannot leave the roots the user configured.
 *
 *   MAGECTOR_EXTRA_ROOTS="de=/srv/shop-de;fr=/srv/shop-fr"
 */
import path from 'path';

export function parseExtraRoots(value) {
  const roots = new Map();
  for (const part of (value || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    const dir = part.slice(eq + 1).trim();
    if (/^[\w-]+$/.test(name) && path.isAbsolute(dir)) roots.set(name, path.resolve(dir));
  }
  return roots;
}

/** The root a call asks for: { root } or { error }. No name = the indexed MAGENTO_ROOT. */
export function pickRoot(name, mainRoot, extra) {
  if (name === undefined || name === null || name === '') return { root: mainRoot };
  const root = extra.get(String(name));
  if (root) return { root };
  return { error: extra.size
    ? `Unknown root "${name}". Configured in MAGECTOR_EXTRA_ROOTS: ${[...extra.keys()].join(', ')}.`
    : `Unknown root "${name}": no other roots are configured (MAGECTOR_EXTRA_ROOTS).` };
}
