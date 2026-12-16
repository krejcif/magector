/**
 * External GNU grep for magento_grep (the cold-start path and the fallback when the serve process
 * does not answer). grep exits 1 for "no match" — an answer; a timeout, an output cap or exit 2
 * (bad regex, unreadable files) is not, and the caller must say the result is incomplete instead of
 * reporting "0 matches" (was: a killed grep read as no matches).
 */
import { execFileSync } from 'child_process';

/**
 * Run grep with argv `args` in `cwd`. Returns { lines, incomplete } — `incomplete` is null for a
 * complete answer, else a short reason. `run` is injectable for tests (execFileSync signature).
 */
export function runGrep(args, { cwd, timeoutMs, maxBuffer }, run = execFileSync) {
  let out;
  let incomplete = null;
  try {
    out = run('grep', args, { cwd, encoding: 'utf-8', timeout: timeoutMs, maxBuffer, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    out = typeof err.stdout === 'string' ? err.stdout : (err.stdout ? String(err.stdout) : '');
    if (err.killed || err.signal) {
      incomplete = `grep timed out after ${Math.round(timeoutMs / 1000)}s`;
    } else if (err.code === 'ENOBUFS' || /maxBuffer/i.test(err.message || '')) {
      incomplete = 'grep output exceeded the buffer';
    } else if (err.status === 1) {
      incomplete = null;                      // no match: a complete answer
    } else {
      const stderr = typeof err.stderr === 'string' ? err.stderr : (err.stderr ? String(err.stderr) : '');
      const first = stderr.split('\n').map(s => s.trim()).find(Boolean) || err.message || 'unknown error';
      incomplete = `grep reported an error (exit ${err.status ?? '?'}): ${first.slice(0, 200)}`;
    }
  }
  return { lines: (out || '').trim().split('\n').filter(Boolean), incomplete };
}

/** The line a grep answer carries when it is incomplete ('' when complete). */
export function incompleteNote(incomplete, found) {
  if (!incomplete) return '';
  return `**Incomplete result: ${incomplete}.** ${found} match(es) found before it stopped — `
    + 'not a full search, absence is not proven. Narrow `path` / `include`, or retry.\n\n';
}
