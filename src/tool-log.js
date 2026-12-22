/** magector.log helpers: rotation, and what the RES line says about an answer. */
import { closeSync, openSync, renameSync, statSync, unlinkSync } from 'fs';

const LOCK_STALE_MS = 60000;

/**
 * Move the log to `<log>.1` (replacing the previous one) once it is larger than `maxBytes`; 0 = never.
 * Several instances start at once: only the one that creates the lock file rotates, and it checks the
 * size again under the lock, so a fresh log never replaces the one just moved. Returns true if moved.
 */
export function rotateLog(logPath, maxBytes) {
  if (!maxBytes) return false;
  const size = () => { try { return statSync(logPath).size; } catch { return 0; } };
  if (size() <= maxBytes) return false;
  const lock = `${logPath}.rotate`;
  try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock); } catch { /* no lock */ }
  let fd;
  try { fd = openSync(lock, 'wx', 0o600); } catch { return false; }
  try {
    if (size() <= maxBytes) return false;
    renameSync(logPath, `${logPath}.1`);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
}

/** " results=N chars=N" of a tool answer for the RES line; results only when the answer states a count. */
export function answerStats(result) {
  const text = (result?.content || []).map(c => (typeof c.text === 'string' ? c.text : '')).join('');
  const m = /Found \*{0,2}(\d+)/.exec(text) || /"count":(\d+)}?\s*$/.exec(text);
  return `${m ? ` results=${m[1]}` : ''} chars=${text.length}${result?.isError ? ' error' : ''}`;
}
