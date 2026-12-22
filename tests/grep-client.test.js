/**
 * magento_grep / magento_read on real files and git refs, the socket queue of a secondary instance,
 * MAGECTOR_ROLE=client, the RES log line, log rotation and `magector call`.
 *
 * The MCP server runs for real; the Rust core is a small Node script (skipped on Windows).
 *
 * Usage: node tests/grep-client.test.js
 */
import { spawn, spawnSync, execFileSync } from 'child_process';
import { createInterface } from 'readline';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { grepAnswer, formatGrepAnswer, parseGrepRows, DEFAULT_GREP_INCLUDE } from '../src/magento-grep.js';
import { readAtRef } from '../src/git-ref.js';
import { parseExtraRoots, pickRoot } from '../src/extra-roots.js';
import { rotateLog, answerStats } from '../src/tool-log.js';
import { PROCESS_SCOPE } from '../src/process-scope.js';

if (process.platform === 'win32') {
  console.log('  ○ grep / client role — skipped (needs a shebang fake core)');
  process.exit(0);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(here, '..', 'src');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'magector-grep-client-'));
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); } else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${String(detail).slice(0, 400)}` : ''}`); }
};
const write = (root, rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (cond, ms) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await sleep(50); return cond(); };

const fakeCore = path.join(tmp, 'fake-core.mjs');
writeFileSync(fakeCore, `#!/usr/bin/env node
import { createInterface } from 'readline';
const [cmd] = process.argv.slice(2);
if (cmd === 'stats') { console.log('Total vectors: 10'); process.exit(0); }
if (cmd === 'search') { console.log('[]'); process.exit(0); }
if (cmd !== 'serve' && cmd !== 'request') process.exit(0);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (cmd === 'serve') out({ ok: true, ready: true });
createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line);
  const id = req.id === undefined ? {} : { id: req.id };
  const data = req.command === 'grep' ? { matches: [{ file: 'core.php', line: 1, text: req.pattern, is_context: false }], total: 533, files_total: 333, truncated: true } : null;
  setTimeout(() => out({ ok: true, data, ...id }), 20);
});
`);
chmodSync(fakeCore, 0o755);

function startServer(root, env = {}) {
  const child = spawn(process.execPath, [path.join(SRC, 'mcp-server.js')], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, MAGENTO_ROOT: root, MAGECTOR_DB: '', MAGECTOR_BIN: fakeCore, MAGECTOR_NO_UPDATE: '1', MAGECTOR_AUTO_INDEX: '0', ...env },
  });
  const pending = new Map(); let id = 0;
  createInterface({ input: child.stdout }).on('line', l => { try { const m = JSON.parse(l); pending.get(m.id)?.(m); } catch { /* not JSON-RPC */ } });
  const req = (method, params) => new Promise(r => { const n = ++id; pending.set(n, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
  const ready = req('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'grep-client-test', version: '1' } });
  return {
    tools: async () => { await ready; return (await req('tools/list', {})).result.tools; },
    call: async (name, args) => { await ready; const r = await req('tools/call', { name, arguments: args }); return { text: (r.result?.content || []).map(c => c.text).join(''), isError: !!r.result?.isError }; },
    stop: () => new Promise(res => { child.once('exit', res); child.kill(); }),
  };
}

/** A project with a module that is its own git repository: tag v1, then a changed working tree. */
function makeProject(name) {
  const root = path.join(tmp, name);
  const mod = 'vendor/acme/module-cart';
  write(root, '.magector/index.db', Buffer.alloc(4096, 1));
  write(root, `${mod}/Model/Cart.php`, `<?php\nclass Cart\n{\n    public function addItem($sku)\n    {\n        return 'old-code:12:' . $sku;\n    }\n}\n`);
  write(root, `${mod}/Model/Removed.php`, '<?php\n// needle only in v1\n');
  write(root, `${mod}/Test/Unit/CartTest.php`, '<?php\n// needle addItem\n');
  write(root, `${mod}/etc/di.xml`, '<config><!-- needle addItem --></config>\n');
  write(root, `${mod}/notes.txt`, 'needle\n');
  const git = (...a) => execFileSync('git', ['-C', path.join(root, mod), '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], { stdio: 'pipe' });
  git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'one'); git('tag', 'v1');
  rmSync(path.join(root, mod, 'Model/Removed.php'));
  write(root, `${mod}/Model/Cart.php`, `<?php\nclass Cart\n{\n    public function addItem($sku)\n    {\n        return 'new-code';\n    }\n}\n`);
  return { root, mod };
}

async function main() {
  console.log('\ngrep, git refs, client role\n');
  const servers = [];
  try {
    const { root, mod } = makeProject('shop');
    const base = { root, path: '.', queryFn: null, timeoutMs: 10000, defaultMax: 50, maxCap: 200, maxChars: 24000, log: () => {} };

    // ── GNU grep source and the answer text
    let a = await grepAnswer({ pattern: 'needle', filesOnly: true }, base);
    ok('grep without include reads XML too', a.text.includes(`${mod}/etc/di.xml`) && !a.text.includes('notes.txt'), a.text);
    a = await grepAnswer({ pattern: 'needle', filesOnly: true, excludeTests: true }, base);
    ok('excludeTests skips Test/', a.text.includes('di.xml') && !a.text.includes('CartTest.php'), a.text);
    a = await grepAnswer({ pattern: 'addItem', maxResults: 1, context: 3 }, base);
    ok('a partial answer says so, with the real total', /Found \*\*3\*\* matches in \*\*3\*\* file\(s\) — \*\*showing the first 1\*\*/.test(a.text), a.text);
    a = await grepAnswer({ pattern: 'addItem', maxResults: 3, context: 0 }, base);
    ok('a complete answer does not claim to be partial', /Found \*\*3\*\* matches/.test(a.text) && !a.text.includes('showing'), a.text);
    a = await grepAnswer({ pattern: 'addItem', filesOnly: true, maxResults: 2 }, base);
    ok('filesOnly: total files and what is shown', /Found \*\*3\*\* file\(s\) — \*\*showing the first 2\*\*/.test(a.text), a.text);
    a = await grepAnswer({ pattern: 'nothing-like-this' }, base);
    ok('no match names the file types searched', a.text.includes('Found **0** matches') && a.text.includes(DEFAULT_GREP_INCLUDE), a.text);
    a = await grepAnswer({ pattern: 'addItem', context: 0 }, { ...base, maxChars: 60 });
    ok('the output limit lowers the number shown, not the total', /Found \*\*3\*\*.*showing the first 1\*\*/.test(a.text), a.text);
    a = await grepAnswer({ pattern: 'addItem', context: 3 }, { ...base, maxChars: 320 });
    ok('context gives way to matches at the output limit', (a.text.match(/:\d+:/g) || []).length === 3 && a.text.includes('context lines left out'), a.text);
    // in every file order: the file with the context first and last
    const row = (file, line, isContext) => ({ file, line, text: 'x'.repeat(20), isContext });
    const block = [row('c.php', 1, true), row('c.php', 2, false), row('c.php', 3, true)];
    const single = [row('a.php', 1, false), row('b.php', 1, false)];
    for (const rows of [[...block, ...single], [...single, ...block]]) {
      const t = formatGrepAnswer({ pattern: 'x', maxResults: 50, maxCap: 200 }, { rows, total: 3, filesTotal: 3, incomplete: null }, 100);
      ok('… all three matches are listed, whatever the file order', (t.match(/:\d+:/g) || []).length === 3 && !t.includes('showing'), t);
    }
    a = await grepAnswer({ pattern: 'needle', filesOnly: true, excludeTests: true }, { ...base, path: `${mod}/Test` });
    ok('a test directory asked for by path is searched', a.text.includes(`${mod}/Test/Unit/CartTest.php`), a.text);
    write(root, 'app/latin1.php', Buffer.from('<?php // p\u0159: latin-probe \xe9\n', 'latin1'));
    a = await grepAnswer({ pattern: 'latin-probe', path: 'app' }, { ...base, path: 'app' });
    ok('a line that is not UTF-8 is found', a.text.includes('Found **1**') && a.text.includes('app/latin1.php:1:'), a.text);
    if (/GNU/.test(spawnSync('grep', ['--version'], { encoding: 'utf-8' }).stdout)) {
      a = await grepAnswer({ pattern: 'function (?:add|del)Item|^ {8}return .new-\\D+', context: 0 }, base);
      ok('Perl syntax the core accepts works without the core', a.text.includes('Found **2**'), a.text);
    }
    const oldCore = async () => ({ ok: true, data: { matches: [{ file: 'old.php', line: 1, text: 'x', is_context: false }], total: 50, truncated: true } });
    a = await grepAnswer({ pattern: 'addItem', context: 0 }, { ...base, queryFn: oldCore });
    ok('the counts of a core before 2.25 are not used', a.text.includes('Found **3** matches') && !a.text.includes('old.php'), a.text);
    const rows = parseGrepRows(['a:1-b.php\x0012:x-3-y', 'a:1-b.php\x0013-z:14:w', '--']);
    ok('file names and text with separators are parsed', JSON.stringify(rows) === JSON.stringify([
      { file: 'a:1-b.php', line: 12, text: 'x-3-y', isContext: false }, { file: 'a:1-b.php', line: 13, text: 'z:14:w', isContext: true }]), JSON.stringify(rows));

    // ── git ref
    a = await grepAnswer({ pattern: 'needle', filesOnly: true, ref: 'v1' }, { ...base, path: mod });
    ok('grep at a ref finds a file the working tree no longer has', a.text.includes(`${mod}/Model/Removed.php`), a.text);
    a = await grepAnswer({ pattern: 'needle', filesOnly: true, ref: 'v1', excludeTests: true }, { ...base, path: mod });
    ok('… and respects excludeTests', a.text.includes('Removed.php') && !a.text.includes('CartTest'), a.text);
    a = await grepAnswer({ pattern: 'return', ref: 'v1', context: 1 }, { ...base, path: `${mod}/Model/Cart.php` });
    ok('… with context lines from the ref', a.text.includes(`Cart.php:6:        return 'old-code:12:'`) && a.text.includes('Cart.php-5-') && a.text.includes('Cart.php-7-'), a.text);
    a = await grepAnswer({ pattern: 'addItem', ref: 'v1', maxResults: 1, context: 0 }, { ...base, path: mod });
    ok('… and the real total', /Found \*\*3\*\* matches in \*\*3\*\*.*showing the first 1/.test(a.text), a.text);
    a = await grepAnswer({ pattern: 'x', ref: 'nope' }, { ...base, path: mod });
    ok('an unknown ref is an error, not 0 matches', a.isError && a.text.includes('does not exist in the repository'), a.text);
    a = await grepAnswer({ pattern: 'x', ref: '--output=/tmp/x' }, { ...base, path: mod });
    ok('an option as ref is refused', a.isError && a.text.includes('Invalid git ref'), a.text);
    a = await grepAnswer({ pattern: 'code:\\d+', ref: 'v1', context: 0 }, { ...base, path: mod });
    ok('… Perl syntax works at a ref', a.isError ? /PCRE|Perl/i.test(a.text) : a.text.includes('Found **1**'), a.text);
    const gitMod = (...x) => execFileSync('git', ['-C', path.join(root, mod), ...x], { stdio: 'pipe', encoding: 'utf-8' });
    gitMod('config', 'grep.fullName', 'true'); gitMod('config', 'grep.column', 'true');
    write(root, `${mod}/.git/info/attributes`, '*.xml -diff\n');
    a = await grepAnswer({ pattern: 'needle', ref: 'v1', context: 0 }, { ...base, path: `${mod}/etc` });
    ok('… whatever the git config and attributes say', a.text.includes(`${mod}/etc/di.xml:1:<config>`), a.text);
    // a partial clone whose config names a transport command: a missing blob must not run it
    const evil = makeProject('evil');
    const evilDir = path.join(evil.root, evil.mod);
    const gitEvil = (...x) => execFileSync('git', ['-C', evilDir, ...x], { stdio: 'pipe', encoding: 'utf-8' });
    const marker = path.join(tmp, 'executed');
    const blob = gitEvil('rev-parse', 'v1:./Model/Cart.php').trim();
    rmSync(path.join(evilDir, '.git/objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    for (const [k, v] of [['core.repositoryFormatVersion', '1'], ['extensions.partialClone', 'origin'], ['remote.origin.url', 'ssh://example.invalid/x'],
      ['remote.origin.promisor', 'true'], ['core.sshCommand', `touch ${marker};`]]) gitEvil('config', k, v);
    const evilRead = readAtRef(evil.root, `${evil.mod}/Model/Cart.php`, 'v1');
    const evilGrep = await grepAnswer({ pattern: 'addItem', ref: 'v1' }, { ...base, root: evil.root, path: evil.mod });
    ok('a missing object is an error', !!evilRead.error, JSON.stringify(evilRead));
    ok('… and never runs a command from the repository config', !existsSync(marker), evilGrep.text);
    execFileSync('git', ['-C', root, 'init', '-q']);
    write(root, 'composer.json', '{}');
    execFileSync('git', ['-C', root, 'add', 'composer.json']);
    execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'root']);
    a = await grepAnswer({ pattern: 'needle', ref: 'HEAD' }, { ...base, path: 'vendor/acme' });
    ok('a directory the repository does not track is an error, not 0 matches', a.isError && a.text.includes('does not exist at'), a.text);
    ok('readAtRef reads a removed file', readAtRef(root, `${mod}/Model/Removed.php`, 'v1').content?.includes('needle only in v1'));

    // ── extra roots
    const extra = parseExtraRoots(`de=${root};bad name=/x;rel=./x; fr = /srv/fr `);
    ok('MAGECTOR_EXTRA_ROOTS: names with absolute paths only', [...extra.keys()].join() === 'de,fr' && extra.get('fr') === '/srv/fr', [...extra].join(' '));
    ok('a path is not accepted as root', !!pickRoot('/etc', root, extra).error && pickRoot(undefined, root, extra).root === root);

    // ── log helpers
    const log = path.join(tmp, 'x.log');
    writeFileSync(log, 'x'.repeat(2000));
    ok('a small log is not rotated', !rotateLog(log, 5000) && !rotateLog(log, 0));
    ok('a large log moves to .1', rotateLog(log, 1000) && !existsSync(log) && statSync(`${log}.1`).size === 2000 && !existsSync(`${log}.rotate`));
    ok('answerStats reads the count', answerStats({ content: [{ text: '## x\nFound **533** matches' }] }) === ' results=533 chars=26', answerStats({ content: [{ text: '## x\nFound **533** matches' }] }));

    // ── the server: client role before a primary exists
    const other = makeProject('other').root;
    write(other, 'vendor/acme/only.php', '<?php // only-in-other\n');
    const client = startServer(root, { MAGECTOR_ROLE: 'client', MAGECTOR_EXTRA_ROOTS: `de=${other}` });
    servers.push(client);
    let r = await client.call('magento_grep', { pattern: 'needle', filesOnly: true });
    ok('client role answers without a primary', r.text.includes('di.xml'), r.text);
    ok('client role takes no primary lock', !existsSync(path.join(root, '.magector/primary.lock')));
    r = await client.call('magento_search', { query: 'anything' });
    ok('client role: a semantic search waits for the warmup instead of asking to retry', !r.text.includes('warming up'), r.text);
    r = await client.call('magento_grep', { pattern: 'only-in-other', root: 'de' });
    ok('grep in another configured root', r.text.includes('vendor/acme/only.php:1:'), r.text);
    r = await client.call('magento_read', { path: 'vendor/acme/only.php', root: 'de' });
    ok('read in another configured root', r.text.includes('only-in-other'), r.text);
    r = await client.call('magento_read', { path: '../shop/composer.json', root: 'de' });
    ok('… confined to that root', r.isError && r.text.includes('escapes'), r.text);
    r = await client.call('magento_read', { path: `${mod}/Model/Cart.php`, methodName: 'addItem', ref: 'v1' });
    ok('read a method at a ref', r.text.includes('old-code') && r.text.includes('@ v1'), r.text);
    r = await client.call('magento_batch', { queries: [{ tool: 'magento_read', args: { path: `${mod}/Model/Cart.php`, ref: 'v1' } }, { tool: 'magento_grep', args: { pattern: 'new-code' } }] });
    ok('batch: read at a ref, grep of the working tree', r.text.includes('old-code') && r.text.includes("return 'new-code'"), r.text);
    let schema = (await client.tools()).find(t => t.name === 'magento_grep').inputSchema.properties;
    ok('root is offered with the configured names', schema.root?.enum?.join() === 'de' && !!schema.ref);

    // ── a primary, and a secondary that sends several queries at once
    const primary = startServer(root);
    servers.push(primary);
    const sock = path.join(root, '.magector/serve.sock');
    ok('the primary opens its socket', await waitFor(() => existsSync(sock), 15000));
    schema = (await primary.tools()).find(t => t.name === 'magento_grep').inputSchema.properties;
    ok('no root argument when none is configured', !schema.root);
    const logText = () => readFileSync(path.join(root, '.magector/magector.log'), 'utf-8');
    const second = startServer(root);
    servers.push(second);
    await second.tools();
    await waitFor(() => /Joined existing serve process/.test(logText()), 10000);
    const t0 = Date.now();
    const answers = await Promise.all(['q1', 'q2', 'q3', 'q4'].map(q => second.call('magento_grep', { pattern: q })));
    ok('parallel queries of a secondary are all answered by the core', answers.every((x, i) => x.text.includes(`core.php:1:q${i + 1}`)), answers.map(x => x.text).join('|'));
    ok('… at once, not after the 30 s timeout', Date.now() - t0 < 10000 && !/Socket query timeout/.test(logText()), `${Date.now() - t0} ms`);
    ok('the total of the core is reported', answers[0].text.includes('Found **533** matches in **333** file(s) — **showing the first 1**'), answers[0].text);
    ok('RES says results, size and client', / \[RES\] magento_grep completed \(\d+ms\) results=533 chars=\d+ client=grep-client-test pid=\d+/.test(logText()), logText().split('\n').filter(l => l.includes('[RES]')).pop());

    ok('the client joins the primary that appeared later', await waitFor(() => (logText().match(/Connected to existing serve process via socket proxy/g) || []).length >= 2, 15000));

    // ── a client leaves a serve process of another version running
    const pidRoot = path.join(tmp, 'versions');
    write(pidRoot, '.magector/index.db', Buffer.alloc(4096, 1));
    const old = spawn('sleep', ['60'], { stdio: 'ignore' });
    write(pidRoot, '.magector/serve.pid', `${old.pid}\n0.0.1\n${PROCESS_SCOPE}`);
    const newer = startServer(pidRoot, { MAGECTOR_ROLE: 'client' });
    servers.push(newer);
    await newer.tools();
    ok('client role does not kill a serve of another version',
      await waitFor(() => /using it as it is/.test(readFileSync(path.join(pidRoot, '.magector/magector.log'), 'utf-8')), 10000) && old.exitCode === null && old.signalCode === null);
    write(pidRoot, '.magector/reindex.pid', String(old.pid));
    await servers.pop().stop();
    ok('an instance leaves the PID files of other processes in place when it exits',
      existsSync(path.join(pidRoot, '.magector/serve.pid')) && existsSync(path.join(pidRoot, '.magector/reindex.pid')));
    old.kill();

    // ── magector call
    const cli = (...a) => spawnSync(process.execPath, [path.join(SRC, 'cli.js'), 'call', ...a], { encoding: 'utf-8', timeout: 30000, env: { ...process.env, MAGENTO_ROOT: root, MAGECTOR_DB: '', MAGECTOR_BIN: fakeCore, MAGECTOR_AUTO_INDEX: '0' } });
    let c = cli('magento_read', JSON.stringify({ path: 'composer.json' }));
    ok('magector call prints the answer', c.status === 0 && c.stdout.includes('## composer.json'), c.stdout + c.stderr);
    c = cli('read', JSON.stringify({ path: 'missing.php' }));
    ok('… exits 1 on a tool error (short tool name)', c.status === 1 && c.stdout.includes('File not found'), `${c.status} ${c.stdout}${c.stderr}`);
    c = cli('magento_read', '{broken');
    ok('… exits 2 on invalid JSON', c.status === 2 && c.stderr.includes('not valid JSON'), `${c.status} ${c.stderr}`);
  } finally {
    for (const s of servers.reverse()) await s.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

main().catch(e => { console.error(e); rmSync(tmp, { recursive: true, force: true }); process.exit(1); });
