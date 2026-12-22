// Record the exact requests a client sends, per model, against a local mock API. Isolated config, dummy key, no network.
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

const sse = model => [
  ['message_start', { type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'MOCK_OK' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }],
  ['message_stop', { type: 'message_stop' }],
].map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');

export async function captureRequests(binary, directory, model) {
  await fs.mkdir(directory, { recursive: true });
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
      if (!/^\/v1\/messages(\?|$)/.test(req.url) || !body) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); return; }
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse(body.model));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(directory, 'config'), TEMP: directory, TMP: directory,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'sk-ant-mock',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  // This may run inside a Claude session: drop what that session exported.
  for (const key of Object.keys(env)) if (/^(CLAUDECODE$|CLAUDE_CODE_(?!DISABLE_NONESSENTIAL)|ANTHROPIC_(?!BASE_URL|API_KEY))/.test(key)) delete env[key];
  const result = await new Promise((resolve, reject) => {
    const child = spawn(binary, ['--print', 'Reply with MOCK_OK.', '--model', model, '--output-format', 'json', '--no-session-persistence', '--dangerously-skip-permissions'],
      { cwd: directory, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
  server.close();
  const main = bodies.find(b => Array.isArray(b.tools) && b.tools.length > 0);
  await fs.writeFile(path.join(directory, 'request.json'), JSON.stringify(main ?? null, null, 1));
  if (result.code !== 0 || !result.stdout.includes('MOCK_OK') || !main) throw Error(`Capture for ${model} failed (${result.code}): ${result.stderr || result.stdout}`.slice(0, 2000));
  const system = [].concat(main.system ?? []).map(b => b.text ?? b).join('\n\n');
  const messages = main.messages.flatMap(m => [].concat(m.content).map(b => b.text ?? (typeof b === 'string' ? b : ''))).join('\n\n');
  return { model: main.model, system, tools: main.tools, messages, text: [system, JSON.stringify(main.tools), messages].join('\n\n'), requests: bodies.length };
}
