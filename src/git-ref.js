/**
 * Reading code at a git ref (`ref` of magento_read / magento_grep): a branch, tag or commit of the
 * repository that holds the path — the project itself, or a module checked out under vendor/.
 * Nothing is fetched and the working tree is not touched.
 *
 * git runs without a shell. File content comes from `git cat-file` (plumbing): a checked-out module
 * is untrusted, and porcelain such as `git show` would run a textconv its config names. In a partial
 * clone git fetches a missing object on demand, with the transport command the repository's config
 * names: every transport is refused (GIT_ALLOW_PROTOCOL), so reading never runs it.
 */
import { execFileSync } from 'child_process';
import { existsSync, realpathSync, statSync } from 'fs';
import path from 'path';
import { isSafeGitRef } from './git-diff.js';
import { expandIncludePattern, needsPerlRegex, TEST_DIRS } from './magento-grep.js';

const MAX_BUFFER = 20 * 1024 * 1024;

function git(dir, args, timeoutMs = 30000) {
  return execFileSync('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...args], {
    env: { ...process.env, GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf-8', maxBuffer: MAX_BUFFER, timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const firstLine = (err) => String(err?.stderr || err?.message || 'git failed').split('\n').map(s => s.trim()).find(Boolean);

/**
 * Where to run git for `relPath`: the deepest directory of it that exists (the path itself may exist
 * only at the ref) and the rest of the path below it. { dir, rest, repo } or { error }.
 */
export function locateInRepo(root, relPath, ref) {
  if (!isSafeGitRef(ref)) return { error: `Invalid git ref: ${ref}` };
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, relPath);
  let dir = abs;
  while (dir !== rootAbs && !(existsSync(dir) && statSync(dir).isDirectory())) dir = path.dirname(dir);
  let top;
  try { top = git(dir, ['rev-parse', '--show-toplevel']).trim(); } catch (err) {
    return { error: `\`${relPath}\` is not in a git repository (${firstLine(err)}).` };
  }
  const repo = path.relative(realpathSync(rootAbs), top) || '.';
  try { git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); } catch {
    return { error: `Ref \`${ref}\` does not exist in the repository \`${repo}\`. Refs are read as they are on disk — fetch first, or use the remote's name (\`origin/<branch>\`).` };
  }
  const rest = path.relative(dir, abs).split(path.sep).join('/');
  try { git(dir, ['cat-file', '-e', `${ref}:./${rest}`]); } catch {
    return { error: `\`${relPath}\` does not exist at \`${ref}\` in the repository \`${repo}\`.`
      + (repo === '.' ? ' If it is an installed package, it is not a git checkout of its own, so only the installed version can be read (without `ref`).' : '') };
  }
  return { dir, rest, repo };
}

/** The content of a file at a ref: { content } or { error }. */
export function readAtRef(root, relPath, ref) {
  const at = locateInRepo(root, relPath, ref);
  if (at.error) return at;
  try {
    return { content: git(at.dir, ['cat-file', 'blob', `${ref}:./${at.rest}`]) };
  } catch (err) {
    return { error: `Cannot read \`${relPath}\` at \`${ref}\`: ${firstLine(err)}` };
  }
}

/**
 * git grep at a ref; same shape as the other sources of magento_grep. Matches come from git grep,
 * context lines from the file at the ref (git grep --null does not tell the two apart).
 */
export function gitRefGrep(q) {
  const at = locateInRepo(q.root, q.path, q.ref);
  if (at.error) return at;
  let isFile = false;
  try { isFile = git(at.dir, ['cat-file', '-t', `${q.ref}:./${at.rest}`]).trim() === 'blob'; } catch { /* a directory */ }
  const lit = at.rest.replace(/[\\*?[\]]/g, '\\$&');
  const below = lit ? `${lit}/` : '';
  const specs = isFile ? [`:(glob)${lit}`] : expandIncludePattern(q.include).map(p => `:(glob)${below}**/${p}`);
  if (q.excludeTests && !isFile) specs.push(...TEST_DIRS.map(d => `:(exclude,glob)${below}**/${d}/**`));
  // -c: settings of the user's git config that change the output parsed below. --text: a `-diff` in
  // .gitattributes marks a file as binary, and it would be skipped.
  const args = ['-c', 'grep.fullName=false', '-c', 'grep.column=false',
    'grep', '--no-color', '--text', needsPerlRegex(q.pattern) ? '-P' : '-E', '--null', q.filesOnly ? '-l' : '-n'];
  if (q.ignoreCase) args.push('-i');
  let out = '';
  try {
    out = git(at.dir, [...args, '-e', q.pattern, q.ref, '--', ...specs], q.timeoutMs);
  } catch (err) {
    if (err.status !== 1) return { error: `git grep failed at \`${q.ref}\`: ${firstLine(err)}` }; // 1 = no match
  }
  const base = path.relative(path.resolve(q.root), at.dir).split(path.sep).join('/');
  const toRoot = (name) => path.posix.join(base, name.slice(q.ref.length + 1)); // "<ref>:<path below dir>"
  if (q.filesOnly) {
    const files = out.split('\0').filter(Boolean).map(toRoot);
    return { rows: null, files, total: null, filesTotal: files.length, incomplete: null };
  }
  const byFile = new Map();
  let total = 0;
  for (const raw of out.split('\n')) {
    const m = /^([^\0]*)\0(\d+)[\0:]([\s\S]*)$/.exec(raw);
    if (!m) continue;
    total++;
    if (total > q.maxResults) { if (!byFile.has(m[1])) byFile.set(m[1], []); continue; } // counted, not listed
    if (!byFile.has(m[1])) byFile.set(m[1], []);
    byFile.get(m[1]).push({ line: Number(m[2]), text: m[3] });
  }
  const rows = [];
  for (const [name, hits] of byFile) {
    if (!hits.length) continue;
    const file = toRoot(name);
    if (!q.context) { rows.push(...hits.map(h => ({ file, line: h.line, text: h.text, isContext: false }))); continue; }
    let lines = null;
    try { lines = git(at.dir, ['cat-file', 'blob', `${q.ref}:./${name.slice(q.ref.length + 1)}`]).split('\n'); } catch { /* matches only */ }
    const matched = new Set(hits.map(h => h.line));
    let next = 1;
    for (const h of hits) {
      if (!lines) { rows.push({ file, line: h.line, text: h.text, isContext: false }); continue; }
      for (let n = Math.max(next, h.line - q.context); n <= Math.min(lines.length, h.line + q.context); n++) {
        rows.push({ file, line: n, text: lines[n - 1], isContext: !matched.has(n) });
        next = n + 1;
      }
    }
  }
  return { rows, files: null, total, filesTotal: byFile.size, incomplete: null };
}
