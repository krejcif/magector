/**
 * magento_grep — one implementation for the standalone tool and for magento_batch.
 *
 * Sources, in this order: the git ref given in `ref` (git grep), the Rust core (`grep` command of
 * serve / the one-shot request), GNU grep (cold start, or the core did not answer). Each returns the
 * same shape, so the answer always states the real number of matches and says when it shows only a
 * part of them:
 *   { rows: [{ file, line, text, isContext }] | null, files: [path] | null,
 *     total, filesTotal, incomplete }
 */
import { statSync } from 'fs';
import path from 'path';
import { runGrep, incompleteNote } from './grep-run.js';
import { gitRefGrep } from './git-ref.js';

/** What a grep without `include` reads: Magento wiring lives in XML and GraphQL as much as in PHP. */
export const DEFAULT_GREP_INCLUDE = '*.{php,xml,graphqls,phtml}';

/** Directory names `excludeTests` skips, at any depth. */
export const TEST_DIRS = ['Test', 'Tests', 'test', 'tests'];

const MAX_LINE_CHARS = 500;

/**
 * Expand brace patterns in include globs for GNU grep compatibility.
 * GNU grep --include does NOT support brace expansion (that's a shell feature).
 * Transforms "*.{php,xml,graphqls}" → ["*.php", "*.xml", "*.graphqls"]
 * Also handles comma-separated patterns: "*.php, *.xml" → ["*.php", "*.xml"]
 * And mixed: "*.{php,xml}, *.phtml" → ["*.php", "*.xml", "*.phtml"]
 */
export function expandIncludePattern(include) {
  // Split on commas NOT inside braces
  const parts = [];
  let depth = 0, current = '';
  for (const ch of include) {
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  // Expand brace patterns in each part
  const patterns = [];
  const braceRegex = /^(.*?)\{([^}]+)\}(.*)$/;
  for (const part of parts) {
    const m = part.match(braceRegex);
    if (m) {
      for (const alt of m[2].split(',').map(a => a.trim())) {
        patterns.push(m[1] + alt + m[3]);
      }
    } else {
      patterns.push(part);
    }
  }
  return patterns;
}

const isDirectory = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

// "./vendor/x" (path ".") and "vendor/x/./y" (path "vendor/x/.") → the plain relative path
const stripDot = (file) => file.replace(/\/\.\//g, '/').replace(/^\.\//, '');

/**
 * Syntax the Rust core accepts and POSIX ERE does not (\d, (?:…), (?i)…): with -E it would silently
 * match nothing or fail, so those patterns run with -P.
 */
export function needsPerlRegex(pattern) {
  return /\\[dDpPhHvVxAzQE]|\(\?|[*+?}][?+]/.test(pattern);
}

/**
 * Rows of `grep -rnH --null`: "file\0line:text" for a match, "file\0line-text" for context
 * (the NUL keeps a file name or a text with ":12:" in it from being read as the separator).
 */
export function parseGrepRows(lines) {
  const rows = [];
  for (const raw of lines) {
    const nul = raw.indexOf('\0');
    if (nul < 0) continue; // "--" between groups, "Binary file … matches"
    const m = /^(\d+)([:-])/.exec(raw.slice(nul + 1));
    if (!m) continue;
    rows.push({
      file: stripDot(raw.slice(0, nul)), line: Number(m[1]),
      text: raw.slice(nul + 1 + m[0].length), isContext: m[2] === '-',
    });
  }
  return rows;
}

/** Search with GNU grep. */
export function externalGrep(q, run = runGrep) {
  // -a: a matching line that is not valid UTF-8 would otherwise turn into "binary file matches"
  const args = q.filesOnly ? ['-rl'] : ['-rnH', '-a', '--null'];
  args.push(needsPerlRegex(q.pattern) ? '-P' : '-E');
  if (q.ignoreCase) args.push('-i');
  if (!q.filesOnly && q.context > 0) args.push('-C', String(q.context));
  for (const pat of expandIncludePattern(q.include)) args.push('--include=' + pat);
  if (q.excludeTests) for (const dir of TEST_DIRS) args.push('--exclude-dir=' + dir);
  // GNU grep applies --exclude-dir to the searched directory itself too; "<dir>/." does not match it
  const target = q.excludeTests && isDirectory(path.join(q.root, q.path)) ? `${q.path}/.` : q.path;
  args.push('--', q.pattern, target);
  const { lines, incomplete } = run(args, { cwd: q.root, timeoutMs: q.timeoutMs, maxBuffer: 10 * 1024 * 1024 });
  if (q.filesOnly) {
    return { rows: null, files: lines.map(stripDot), total: null, filesTotal: lines.length, incomplete };
  }
  const rows = parseGrepRows(lines);
  const matches = rows.filter(r => !r.isContext);
  return { rows, files: null, total: matches.length, filesTotal: new Set(matches.map(r => r.file)).size, incomplete };
}

/** Search with the Rust core through `queryFn` (serve, its socket, or a one-shot request). */
async function coreGrep(q, queryFn) {
  const resp = await queryFn('grep', {
    pattern: q.pattern, magento_root: q.root, path: q.path, include: q.include, context: q.context,
    max_results: q.maxResults, files_only: q.filesOnly, ignore_case: q.ignoreCase, exclude_tests: q.excludeTests,
  }, q.timeoutMs);
  if (!resp?.ok || !resp.data) return null; // e.g. a regex only GNU grep accepts
  const d = resp.data;
  // A core before 2.25 (a client may join an older primary) counts only what it lists and ignores
  // exclude_tests: not used, the external grep answers
  if (q.filesOnly ? d.truncated === undefined : d.files_total === undefined) return null;
  if (q.filesOnly) {
    const files = d.files || [];
    return { rows: null, files, total: null, filesTotal: d.total ?? files.length, incomplete: null };
  }
  const rows = (d.matches || []).map(m => ({ file: m.file, line: m.line, text: m.text, isContext: !!m.is_context }));
  const shown = rows.filter(r => !r.isContext).length;
  return { rows, files: null, total: Math.max(d.total ?? 0, shown), filesTotal: d.files_total ?? null, incomplete: null };
}

/** The answer text. `maxChars` bounds the listed lines; the header counts what is really listed. */
export function formatGrepAnswer(q, res, maxChars) {
  const where = q.ref ? ` at \`${q.ref}\`` : '';
  const more = 'narrow `path` / `include`, use `filesOnly` or `context: 0`';
  if (q.filesOnly) {
    const files = res.files.slice(0, q.maxResults);
    let text = `## grep (files only): \`${q.pattern}\`${where}\nFound **${res.filesTotal}** file(s)`;
    text += res.filesTotal > files.length ? ` — **showing the first ${files.length}**; raise \`maxResults\` (max ${q.maxCap}) or narrow \`path\`` : '';
    text += '. Use magento_read with methodName to read specific methods.\n\n';
    text += incompleteNote(res.incomplete, res.filesTotal) + nothingNote(q, res.filesTotal);
    return text + files.map(f => f + '\n').join('');
  }
  // The matches are chosen first (at least one), context gets the space they leave: a match is never
  // left out because of the context around it.
  const lineOf = (r) => {
    const sep = r.isContext ? '-' : ':';
    const content = r.text.length > MAX_LINE_CHARS ? `${r.text.slice(0, MAX_LINE_CHARS)}… (${r.text.length} characters)` : r.text;
    return `${r.file}${sep}${r.line}${sep}${content}\n`;
  };
  let left = maxChars;
  let shown = 0;
  for (const r of res.rows) {
    if (r.isContext) continue;
    const size = lineOf(r).length;
    if (shown >= q.maxResults || (shown && size > left)) break;
    left -= size;
    shown++;
  }
  let body = '';
  let printed = 0;
  let contextCut = false;
  for (const r of res.rows) {
    const line = lineOf(r);
    if (!r.isContext) {
      if (printed === shown) break;
      body += line;
      printed++;
    } else if (!contextCut && line.length <= left) {
      body += line;
      left -= line.length;
    } else {
      contextCut = true;
    }
  }
  let text = `## grep: \`${q.pattern}\`${where}\nFound **${res.total}** matches`;
  if (res.filesTotal) text += ` in **${res.filesTotal}** file(s)`;
  if (shown < res.total) text += ` — **showing the first ${shown}**; ${shown < q.maxResults ? '' : `raise \`maxResults\` (max ${q.maxCap}) or `}${more}`;
  if (contextCut) text += ' _(some context lines left out: size limit)_';
  text += '\n\n' + incompleteNote(res.incomplete, res.total) + nothingNote(q, res.total);
  return text + body;
}

/** "0 matches" proves absence only in the files that were read: name them. */
function nothingNote(q, found) {
  if (found) return '';
  return `_Searched: \`${q.include}\` in \`${q.path}\`${q.excludeTests ? ', without test directories' : ''}. Other file types were not read._\n`;
}

/**
 * Answer a magento_grep call.
 * @param args   tool arguments
 * @param ctx    { root, path (relative, already confined to root), queryFn, timeoutMs, defaultMax, maxCap, maxChars, log }
 */
export async function grepAnswer(args, ctx) {
  const max = Math.floor(Number(args.maxResults)) || ctx.defaultMax;
  const q = {
    root: ctx.root,
    path: ctx.path,
    pattern: args.pattern,
    include: args.include || DEFAULT_GREP_INCLUDE,
    context: Math.min(Math.max(Math.floor(Number(args.context ?? 4)) || 0, 0), 50),
    maxResults: Math.min(Math.max(max, 1), ctx.maxCap),
    maxCap: ctx.maxCap,
    filesOnly: !!args.filesOnly,
    ignoreCase: !!args.ignoreCase,
    excludeTests: !!args.excludeTests,
    ref: args.ref || null,
    timeoutMs: ctx.timeoutMs,
  };
  if (typeof q.pattern !== 'string' || q.pattern === '') return { text: 'Missing `pattern`.', isError: true };
  const t0 = Date.now();
  let res = null;
  if (q.ref) {
    res = gitRefGrep(q);
    if (res.error) return { text: res.error, isError: true };
  } else if (ctx.queryFn) {
    try {
      res = await coreGrep(q, ctx.queryFn);
    } catch (err) {
      ctx.log('WARN', `grep: serve query failed, falling back to external grep: ${err.message}`);
    }
  }
  if (!res) res = externalGrep(q);
  if (res.incomplete) ctx.log('WARN', `grep: incomplete result for pattern "${q.pattern}": ${res.incomplete}`);
  const ms = Date.now() - t0;
  if (ms > 5000) ctx.log('WARN', `grep: slow query "${q.pattern}" — ${res.total ?? res.filesTotal} matches in ${ms}ms`);
  return { text: formatGrepAnswer(q, res, ctx.maxChars), isError: false };
}
