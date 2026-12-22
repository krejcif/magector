/**
 * `magector call <tool> '<json arguments>'` — one MCP tool from the shell, so its answer can be piped.
 * Runs the MCP server as a client of the running primary instance (MAGECTOR_ROLE=client): it answers
 * from the loaded index when there is one and never starts an index or a serve process of its own.
 *
 * Exit code: 0 answered, 1 the tool returned an error, 2 wrong usage.
 */
import path from 'path';
import { fileURLToPath } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-server.js');

export async function callTool(argv, version) {
  const [tool, json = '{}', ...rest] = argv;
  if (!tool || rest.length) {
    console.error("Usage: magector call <tool> ['<json arguments>']\nExample: magector call magento_grep '{\"pattern\":\"getSku\",\"path\":\"vendor/acme\",\"filesOnly\":true}'");
    return 2;
  }
  let args;
  try { args = JSON.parse(json); } catch (err) {
    console.error(`Arguments are not valid JSON: ${err.message}`);
    return 2;
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    console.error('Arguments must be a JSON object.');
    return 2;
  }
  const name = tool.startsWith('magento_') ? tool : `magento_${tool}`;
  process.stdout.on('error', (err) => process.exit(err.code === 'EPIPE' ? 0 : 1)); // `… | head`
  const client = new Client({ name: 'magector-call', version });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [SERVER], stderr: 'ignore',
    env: { ...process.env, MAGECTOR_ROLE: 'client' },
  }));
  try {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180000 });
    const text = (result.content || []).map(c => c.text ?? '').join('\n');
    await new Promise((done) => process.stdout.write(text.endsWith('\n') ? text : text + '\n', done));
    return result.isError ? 1 : 0;
  } finally {
    await client.close();
  }
}
