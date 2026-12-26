// Record the exact requests a client sends, per model, against a local mock API. Isolated config, dummy key, no network.
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** Answers a /v1/messages request with one streamed text reply. */
export function mockReply(res, model) {
  const events = [
    ['message_start', { message: { id: 'msg_mock', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
    ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'MOCK_OK' } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }],
    ['message_stop', {}],
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(events.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`).join(''));
}

/** The environment without anything a surrounding Claude session or provider choice exported. */
export const withoutSession = env => Object.fromEntries(Object.entries(env).filter(([name]) => !/^(CLAUDE|ANTHROPIC_)/.test(name)));

/** One print-mode turn; PowerShell is on because that is this machine's primary shell. */
export function runPrint(binary, model, cwd, env, extra = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['--print', 'Reply with MOCK_OK.', '--model', model, '--output-format', 'json', '--no-session-persistence', '--dangerously-skip-permissions', ...extra],
      { cwd, windowsHide: true, env: { ...env, CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => stdout += b);
    child.stderr.on('data', b => stderr += b);
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

export async function captureRequests(binary, directory, model, extra = []) {
  await fs.mkdir(directory, { recursive: true });
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (!/^\/v1\/messages(\?|$)/.test(req.url)) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{}');
      }
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      mockReply(res, bodies.at(-1).model);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { ...withoutSession(process.env), CLAUDE_CONFIG_DIR: path.join(directory, 'config'), TEMP: directory, TMP: directory,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'sk-ant-mock',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  const result = await runPrint(binary, model, directory, env, extra);
  server.close();
  const main = bodies.find(b => Array.isArray(b.tools) && b.tools.length > 0);
  await fs.writeFile(path.join(directory, 'request.json'), JSON.stringify(main ?? null, null, 1));
  if (result.code !== 0 || !result.stdout.includes('MOCK_OK') || !main) throw Error(`Capture for ${model} failed (${result.code}): ${result.stderr || result.stdout}`.slice(0, 2000));
  const system = [].concat(main.system ?? []).map(b => b.text ?? b).join('\n\n');
  const messages = main.messages.flatMap(m => [].concat(m.content).map(b => b.text ?? (typeof b === 'string' ? b : ''))).join('\n\n');
  return { model: main.model, system, tools: main.tools, messages, text: [system, JSON.stringify(main.tools), messages].join('\n\n') };
}
