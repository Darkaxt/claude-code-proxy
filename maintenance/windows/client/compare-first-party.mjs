// Does the patched client still treat https://api.anthropic.com as Anthropic? Claude Code leaves out request headers and
// features when it believes it talks to a custom gateway, and the patcher relays requests through a local address.
// Both clients run with a dummy key and an isolated config; a local TLS endpoint plays api.anthropic.com and every other
// host is refused, so nothing leaves the machine.
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mockReply, runPrint, withoutSession } from './capture-client-requests.mjs';

const host = 'api.anthropic.com';
// Different on every request, or changed on purpose by the prompt edits.
const expectedHeaderChanges = new Set(['x-claude-code-session-id', 'x-claude-code-prompt-id', 'x-client-request-id', 'content-length']);
const promptKeys = new Set(['text', 'description', 'input_schema', 'user_id']);
const shape = value => Array.isArray(value) ? value.map(shape)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, promptKeys.has(k) ? '' : shape(v)])) : value;
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function certificates(directory) {
  const gitRoot = path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../..');
  const openssl = (...args) => execFileSync(path.join(gitRoot, 'usr/bin/openssl.exe'), args, { cwd: directory, stdio: 'pipe', windowsHide: true });
  await fs.writeFile(path.join(directory, 'san'), `subjectAltName=DNS:${host}`);
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=local-test-ca', '-keyout', 'ca.key', '-out', 'ca.pem');
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${host}`, '-keyout', 'server.key', '-out', 'server.csr');
  openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1', '-extfile', 'san', '-out', 'server.pem');
  return { key: await fs.readFile(path.join(directory, 'server.key')), cert: await fs.readFile(path.join(directory, 'server.pem')) };
}

/**
 * Returns the differences between what both executables send to api.anthropic.com, prompt text aside, and between the
 * tools the patched one sends there and to a gateway (`gatewayTools`): that text must be edited on both. An empty list
 * means parity.
 */
export async function compareFirstParty(stock, patched, directory, model, gatewayTools) {
  await fs.mkdir(path.join(directory, 'work'), { recursive: true });
  let seen = [];
  const endpoint = https.createServer(await certificates(directory), (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const messages = /^\/v1\/messages(\?|$)/.test(req.url);
      const body = messages ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      seen.push({ path: req.url, headers: req.headers, body });
      if (messages) return mockReply(res, body.model);
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  const endpointPort = await listen(endpoint);
  const proxy = http.createServer((req, res) => { res.writeHead(403); res.end(); });
  proxy.on('connect', (req, socket, head) => {
    socket.on('error', () => {});
    if (req.url !== `${host}:443`) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    const upstream = net.connect(endpointPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
  });
  const proxyPort = await listen(proxy);
  const send = async (binary, name) => {
    seen = [];
    const env = { ...withoutSession(process.env), CLAUDE_CONFIG_DIR: path.join(directory, name), ANTHROPIC_API_KEY: 'sk-ant-mock',
      ANTHROPIC_BASE_URL: `https://${host}`, HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: '127.0.0.1,localhost',
      NODE_EXTRA_CA_CERTS: path.join(directory, 'ca.pem'), DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    // Like our launchers: the user settings point at the ChatGPT proxy and --settings overrides that.
    await fs.mkdir(env.CLAUDE_CONFIG_DIR);
    await fs.writeFile(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } }));
    const route = JSON.stringify({ env: { ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL } });
    const result = await runPrint(binary, model, path.join(directory, 'work'), env, ['--settings', route]);
    const main = seen.find(r => r.body?.tools?.length);
    if (result.code !== 0 || !main) throw Error(`First-party request of the ${name} client failed (${result.code}): ${result.stderr || result.stdout}`.slice(0, 2000));
    await fs.writeFile(path.join(directory, `${name}-request.json`), JSON.stringify(main.body, null, 1));
    return { paths: [...new Set(seen.map(r => r.path))].sort(), ...main };
  };
  try {
    const [a, b] = [await send(stock, 'stock'), await send(patched, 'patched')];
    const differences = [];
    const compare = (what, x, y) => { if (JSON.stringify(x) !== JSON.stringify(y)) differences.push({ what, stock: x ?? null, patched: y ?? null }); };
    compare('endpoints', a.paths, b.paths);
    for (const name of new Set([...Object.keys(a.headers), ...Object.keys(b.headers)])) if (!expectedHeaderChanges.has(name)) compare(`header ${name}`, a.headers[name], b.headers[name]);
    // Prompt edits may change how many text blocks there are, so blocks are compared for their cache settings only.
    for (const key of new Set([...Object.keys(a.body), ...Object.keys(b.body)])) if (!['tools', 'messages'].includes(key)) compare(`body ${key}`, shape(a.body[key]), shape(b.body[key]));
    const describe = tools => Object.fromEntries(tools.map(t => [t.name, t.description]));
    const [here, gateway] = [describe(b.body.tools), describe(gatewayTools)];
    for (const name of new Set([...Object.keys(here), ...Object.keys(gateway)])) if (here[name] !== gateway[name]) differences.push({ what: `edited tool ${name}`, gateway: gateway[name] ?? null, patched: here[name] ?? null });
    return differences;
  } finally {
    endpoint.close();
    proxy.close();
  }
}
