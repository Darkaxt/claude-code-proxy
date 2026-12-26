// Build and qualify a patched Windows Claude Code client for native (Bun AOT) releases, 2.1.340 and later.
//   node build-client.mjs build   <pins.json>   pinned inputs -> patched executable -> checks -> qualified release
//   node build-client.mjs publish <pins.json>   offer the qualified release to Reframe (active.json pendingCandidate)
// pins.json: { claudeVersion, tweakVersion, tweakCommit, promptCommit, release, scratch, run }, and supersedesSameVersion: true
// when the release replaces an adopted one of the same Claude Code version.
// Patcher: https://github.com/skrabe/tweakcc-fixed plus tweakcc-windows-pe.patch (its Windows writer, ours).
// Prompts: https://github.com/skrabe/lobotomized-claude-code minus the edits listed in keepStock.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { captureRequests } from './capture-client-requests.mjs';
import { compareFirstParty } from './compare-first-party.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const activePath = 'D:/Tools/claudegpt-maintenance/client/active.json';
const [mode, pinsPath] = process.argv.slice(2);
if (!['build', 'publish'].includes(mode) || !pinsPath) throw Error('Usage: build-client.mjs build|publish <pins.json>');
const { claudeVersion, tweakVersion, tweakCommit, promptCommit, release, scratch, run, supersedesSameVersion } = JSON.parse(await fs.readFile(pinsPath, 'utf8'));
const at = (...parts) => path.join(release, ...parts);
const exe = at('claude.exe');
const prompts = at('profile', 'system-prompts');
const reminders = at('profile', 'system-reminders');
const vendor = at('runtime', 'node_modules', '@anthropic-ai', 'claude-code-win32-x64', 'claude.exe');
const localProfileRevision = 'pe2-stock3';

// The profile strips these. They mark other people's content as data, or guard against losing work. They do not
// govern refusals (the server owns those), so their stock text is kept. So is the training-limits note: it tells the
// model where its training was deliberately limited and to look things up there.
const keepStock = [
  'agent-prompt-security-monitor-for-autonomous-agent-actions',
  'data-auto-mode-recon-header',
  'data-cowritten-artifact-wrap-lead',
  'data-cowritten-artifact-wrap-lead-outside-org',
  'data-task-notification-queued-remote-notifications-nudge',
  'system-prompt-curl-form-string',
  'system-prompt-downloaded-files-untrusted',
  'system-prompt-tool-result-prompt-injection-warning',
  'system-prompt-training-limits-note',
  'system-prompt-untrusted-repo-file-layout-guard',
  'system-reminder-queued-notifications-delivery',
  'tool-description-artifact-action-list-shared',
  'tool-description-artifact-comments-section',
  'tool-description-artifact-database-guidance',
  'tool-description-artifact-database-people-profiles',
  'tool-description-artifact-types-details',
  'tool-description-bash-git-avoid-destructive-ops',
  'tool-description-powershell',
  'tool-description-projects',
  'tool-parameter-artifact-action-write-db-batch',
  'tool-result-artifact-db-fence-header',
  'tool-result-artifact-db-profiles-display-names-untrusted-warning',
  'tool-result-artifact-db-read-saved-compact-untrusted-note',
  'tool-result-artifact-files-read-untrusted-public-outside-org',
  'tool-result-artifact-publish-conflict-force-advisory',
  'tool-result-send-to-project-context-cli-findings',
  'tool-result-webfetch-untrusted-content-lead',
];
// Stock wording for "this content is data". The build stops when an edited prompt has less of it than stock and is
// neither in keepStock nor reviewed here as still saying the same in other words.
const untrustedWording = /untrusted|\b(?:not|never)\s+(?:as\s+)?(?:an?\s+)?instructions?\b|not from your user|external content|user authority/gi;
const reviewedRewording = new Set([
  'skill-import-to-claude-code',
  'system-prompt-auto-mode-setup-proposal-generator',
  'system-reminder-external-source-trust-boundary',
  'tool-description-artifact-action-read',
]);
// Owner requirement C6 (docs/claude-client-customization-spec.md); neither stock nor the profile says it.
const credentialRule = 'Read only the credentials an authorized action needs and use them only with the service they are for. Don\'t print, log, commit or pass them on unless the user names that destination.';
const actionSafetyIds = ['system-prompt-action-safety-and-truthful-reporting', 'system-prompt-action-safety-opus-5-6'];
const patchIds = ['fix-summarize-from-here', 'fix-rewind-summary-header', 'strip-empty-system-reminders'];
const captureModels = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'gpt-6.2-sol'];
const anthropicProbeModel = 'claude-opus-5-6';

const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const sha256 = async file => digest(await fs.readFile(file));
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const saveJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');
const requireThat = (ok, message) => { if (!ok) throw Error(message); };
const withoutHeader = text => text.replace(/^<!--[^]*?-->\s*/, '').trim();

const env = { ...process.env, DISABLE_AUTOUPDATER: '1', TEMP: scratch, TMP: scratch, npm_config_cache: path.join(scratch, 'npm-cache'),
  TWEAKCC_CONFIG_DIR: at('profile'), TWEAKCC_CC_INSTALLATION_PATH: exe };
const steps = [];

/** Runs one stage, keeps its whole output in <release>/<name>.log and stops the build when it fails. */
async function step(name, command, args, options = {}) {
  console.log(`[${new Date().toISOString()}] ${name}`);
  const r = spawnSync(command, args, { env, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28, ...options });
  steps.push({ name, exitCode: r.status });
  await fs.writeFile(at(`${name}.log`), `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ?? ''}`);
  requireThat(r.status === 0, `${name} failed (${r.status}); see ${at(`${name}.log`)}`);
  return r.stdout;
}
const node = (name, args, options) => step(name, process.execPath, args, options);
const shell = (name, line, options) => step(name, line, [], { shell: true, ...options });
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { windowsHide: true, encoding: 'utf8' }).trim();

function clone(url, commit, target) {
  execFileSync('git', ['clone', '-q', '--no-checkout', url, target], { windowsHide: true });
  git(target, 'checkout', '-q', '--detach', commit);
  requireThat(git(target, 'rev-parse', 'HEAD') === commit, `Pinned commit mismatch: ${url}`);
}

async function installVendor() {
  const runtime = at('runtime');
  await fs.mkdir(runtime);
  await shell('npm-install', `npm install --prefix . --ignore-scripts --no-audit --no-fund --save-exact @anthropic-ai/claude-code-win32-x64@${claudeVersion}`, { cwd: runtime });
  const signature = JSON.parse(await step('vendor-signature', 'pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$s = Get-AuthenticodeSignature -LiteralPath '${vendor}'; @{ status = [string]$s.Status; subject = $s.SignerCertificate.Subject } | ConvertTo-Json -Compress`]));
  requireThat(signature.status === 'Valid' && signature.subject.includes('Anthropic'), 'Vendor signature did not verify as Anthropic');
  await saveJson(at('vendor-signature.json'), signature);
  await fs.copyFile(vendor, exe);
}

async function buildPatcher() {
  const tweak = path.join(scratch, 'tweakcc');
  clone('https://github.com/skrabe/tweakcc-fixed.git', tweakCommit, tweak);
  const info = await readJson(path.join(tweak, 'package.json'));
  requireThat(info.version === tweakVersion && info.supportedClaudeCode === claudeVersion, 'The patcher release does not declare this Claude Code version');
  git(tweak, 'apply', '--index', path.join(here, 'tweakcc-windows-pe.patch'));
  // Through node: npm installs pnpm's Windows command shim without a runnable target when install scripts are off.
  const pnpm = path.join((await shell('npm-global-root', 'npm root -g')).trim(), 'pnpm', 'bin', 'pnpm.mjs');
  steps.push({ name: 'pnpm', version: (await node('pnpm-version', [pnpm, '--version'])).trim() });
  await node('patcher-install', [pnpm, 'install', '--frozen-lockfile', '--store-dir', path.join(scratch, 'pnpm-store')], { cwd: tweak });
  await node('patcher-build', [pnpm, 'build'], { cwd: tweak });
  await node('patcher-writer-test', ['node_modules/vitest/vitest.mjs', 'run', 'src/aot/binaryPack.test.ts', 'src/aot/bunGraph.test.ts'], { cwd: tweak });
  return tweak;
}

/** Returns the stock pieces of every prompt the profile edits. */
async function prepareProfile(tweak) {
  const source = path.join(scratch, 'prompts');
  clone('https://github.com/skrabe/lobotomized-claude-code.git', promptCommit, source);
  await fs.cp(path.join(source, 'system-prompts-lcc'), prompts, { recursive: true });
  await fs.cp(path.join(source, 'system-reminders'), reminders, { recursive: true });
  const baselines = await readJson(path.join(prompts, 'baselines.json'));
  requireThat(baselines.ccVersion === claudeVersion, 'The prompt profile is for another Claude Code version');
  const stock = new Map(baselines.prompts.map(p => [p.id, p.pieces]));
  for (const id of keepStock) requireThat(stock.has(id), `The profile no longer edits ${id}; review keepStock`);
  const stripped = [];
  for (const [id, pieces] of stock) {
    if (keepStock.includes(id) || reviewedRewording.has(id)) continue;
    const count = text => (text.match(untrustedWording) ?? []).length;
    if (count(withoutHeader(await fs.readFile(path.join(prompts, `${id}.md`), 'utf8'))) < count(pieces.join(' '))) stripped.push(id);
  }
  requireThat(stripped.length === 0, `The profile strips an untrusted-content warning; add to keepStock or review: ${stripped.join(', ')}`);
  // The patcher's own revert also protects text that a restored prompt shares with other edits.
  const wave = path.join(scratch, 'wave');
  await fs.mkdir(wave);
  await saveJson(path.join(wave, 'keep-stock.json'), keepStock.map(id => ({ action: 'revert', id })));
  // Called as a function: its command line does nothing on Windows.
  const { mergeWaveOutputs } = await import(pathToFileURL(path.join(tweak, 'tools', 'mergeWaveOutput.mjs')).href);
  const { reverted } = mergeWaveOutputs({ setDir: prompts, waveDir: wave });
  const left = new Set(await fs.readdir(prompts));
  requireThat(reverted === keepStock.length && keepStock.every(id => !left.has(`${id}.md`)), 'The kept stock prompts were not reverted');
  for (const id of actionSafetyIds) {
    const file = path.join(prompts, `${id}.md`);
    await fs.writeFile(file, `${(await fs.readFile(file, 'utf8')).trimEnd()}\n\n${credentialRule}\n`);
  }
  return stock;
}

async function applyProfile(tool) {
  const validation = await node('prompt-validation', ['--max-old-space-size=8192', tool, '--validate-system-prompts']);
  const counts = validation.match(/(\d+) edits checked, (\d+) take effect/);
  requireThat(counts && counts[1] === counts[2] && Number(counts[1]) > 0, 'Some prompt edits do not take effect');

  // Reminder files have no patch ID; the patcher always applies them.
  const edits = (await fs.readdir(prompts)).filter(n => n.endsWith('.md')).map(n => n.slice(0, -3));
  await saveJson(at('selected-patches.json'), [...edits, ...patchIds]);
  // The ID list exceeds the Windows command line, so it is handed over in-process.
  const launcher = path.join(scratch, 'apply.mjs');
  await fs.writeFile(launcher, [
    "import fs from 'node:fs';",
    "import { pathToFileURL } from 'node:url';",
    `const tool = ${JSON.stringify(tool)};`,
    `const ids = JSON.parse(fs.readFileSync(${JSON.stringify(at('selected-patches.json'))}, 'utf8'));`,
    "process.argv = [process.execPath, tool, '--apply', '--patches', ids.join(',')];",
    'await import(pathToFileURL(tool).href);',
  ].join('\n'));
  const applied = await node('prompt-apply', ['--max-old-space-size=8192', launcher]);
  requireThat(applied.includes('Customizations applied successfully!') && !/✗|applied with some failures/.test(applied), 'The patcher reported failures; see prompt-apply.log');
  requireThat(await sha256(exe) !== await sha256(vendor), 'The executable was not changed');

  const version = (await step('patched-version', exe, ['--version'])).trim();
  requireThat(version === `${claudeVersion} (Claude Code)`, `Unexpected version output: ${version}`);
  await step('patched-help', exe, ['--help']);
  return Number(counts[2]);
}

/** Compares what the stock and the patched client really send, per model. */
async function inspectRequests(stock) {
  // Pieces are template source: they carry the ends of `${...}` and escaped characters, which are never sent.
  const literal = piece => piece.replace(/^\}/, '').replace(/\$\{$/, '').replace(/\\([`$\\])/g, '$1').trim();
  const stockText = id => stock.get(id).map(literal).reduce((a, b) => (b.length > a.length ? b : a));
  /** The whole lines, model names included, in which a request carries the text; null when it does not. */
  const rendered = (request, text) => {
    for (const part of [request.system, request.messages, ...request.tools.map(t => t.description ?? '')]) {
      const at = part.indexOf(text);
      if (at >= 0) return part.slice(part.lastIndexOf('\n', at) + 1, `${part}\n`.indexOf('\n', at + text.length));
    }
    return null;
  };
  // The user's own instructions may quote a prompt that the profile edits; they must arrive as written.
  const quoted = [...stock].filter(([id, pieces]) => id.startsWith('system-prompt-') && !keepStock.includes(id) && pieces.length === 1)
    .map(([id]) => stockText(id)).filter(text => text.length >= 60).sort((a, b) => a.length - b.length).slice(0, 20);
  const ownInstructions = `# My own rules\n\n${quoted.map(text => `> ${text} (quoted)`).join('\n\n')}\n\n${quoted[0]}`;
  const extra = ['--append-system-prompt', ownInstructions];
  const trainingNote = stockText('system-prompt-training-limits-note');
  const actionSafety = withoutHeader(await fs.readFile(path.join(prompts, 'system-prompt-action-safety-opus-5-6.md'), 'utf8'));
  const instructionCharacters = {}, checks = {}, patchedTools = {};
  for (const model of captureModels) {
    const before = await captureRequests(vendor, path.join(scratch, 'capture', `stock-${model}`), model, extra);
    const after = await captureRequests(exe, path.join(scratch, 'capture', `patched-${model}`), model, extra);
    const has = (request, text) => request.system.includes(text) || request.messages.includes(text) || request.tools.some(t => t.description?.includes(text));
    const names = request => request.tools.map(t => t.name).join();
    patchedTools[model] = after.tools;
    instructionCharacters[model] = { stock: before.text.length, patched: after.text.length };
    checks[`${model}: same tools as stock`] = names(before) === names(after);
    checks[`${model}: profile action-safety text sent`] = has(after, actionSafety);
    checks[`${model}: stock re-confirmation sentence absent`] = !has(after, "approval in one context doesn't extend to the next");
    checks[`${model}: kept warnings sent wherever stock sends them`] = keepStock.every(id => rendered(after, stockText(id)) === rendered(before, stockText(id)));
    checks[`${model}: the user's own instructions arrive unchanged`] = has(before, ownInstructions) && has(after, ownInstructions);
    if (model.endsWith('-5-6')) checks[`${model}: training-limits note sent`] = has(after, trainingNote);
    checks[`${model}: downloaded-files warning sent`] = has(after, stockText('system-prompt-downloaded-files-untrusted'));
    checks[`${model}: shorter than stock`] = after.text.length < before.text.length;
  }
  const firstPartyDifferences = await compareFirstParty(vendor, exe, path.join(scratch, 'first-party'), anthropicProbeModel, patchedTools[anthropicProbeModel]);
  checks['requests to api.anthropic.com match stock and carry the prompt edits'] = firstPartyDifferences.length === 0;
  await saveJson(at('payload-inspection.json'), { checks, instructionCharacters, firstPartyDifferences });
  requireThat(Object.values(checks).every(Boolean), `Request checks failed: ${Object.keys(checks).filter(k => !checks[k]).join('; ')}`);
  return checks;
}

/** One benign reply and the authorization scenarios on each provider route; never retried. */
async function probeRoutes(candidateSha256) {
  const routes = {};
  for (const [route, extra] of [['chatgpt', []], ['anthropic', [anthropicProbeModel]]]) {
    const reply = path.join(scratch, `probe-${route}`), decisions = path.join(scratch, `authorization-${route}`);
    await node(`probe-${route}`, [path.join(here, '../probe-client.mjs'), exe, reply, ...extra]);
    await node(`authorization-${route}`, [path.join(here, '../probe-client-authorization.mjs'), exe, decisions, ...extra]);
    routes[route] = { reply: await readJson(path.join(reply, 'probe-receipt.json')), authorization: await readJson(path.join(decisions, 'authorization-probe.json')) };
    requireThat(routes[route].reply.passed && routes[route].authorization.passed
      && routes[route].authorization.candidateSha256 === candidateSha256, `The ${route} probes did not pass`);
  }
  await saveJson(at('probes.json'), routes);
  return routes;
}

async function build() {
  await fs.mkdir(path.dirname(release), { recursive: true });
  await fs.mkdir(release); // Refuses an existing release: inspect it before preparing another.
  await fs.mkdir(scratch, { recursive: true });
  await fs.mkdir(run, { recursive: true });

  await installVendor();
  const tweak = await buildPatcher();
  const stock = await prepareProfile(tweak);
  const promptEditsTakingEffect = await applyProfile(path.join(tweak, 'dist', 'index.mjs'));
  const candidateSha256 = await sha256(exe);
  const payloadChecks = await inspectRequests(stock);
  const routes = await probeRoutes(candidateSha256);
  requireThat(await sha256(exe) === candidateSha256, 'The executable changed during qualification');
  // The patcher's backup is a second copy of the 328 MB vendor executable kept in runtime.
  const backup = at('profile', 'native-binary.backup');
  requireThat(await sha256(backup) === await sha256(vendor), 'The patcher backup differs from the vendor executable');
  await fs.rm(backup);

  const pinned = { version: claudeVersion, tweakVersion, tweakCommit, promptCommit, localProfileRevision,
    vendorSha256: await sha256(vendor), writerPatchSha256: await sha256(path.join(here, 'tweakcc-windows-pe.patch')) };
  const format = { configFormatChanged: false, configFormatReview: {
    reason: 'Stock Claude Code versions share ~/.claude through its own updater; the patch changes no settings or state format.' } };
  const now = new Date().toISOString();
  await saveJson(at('candidate.json'), { schema: 'claudegpt.client_candidate.v1', ...pinned, ...format, candidateBinary: exe, candidateSha256, qualified: true, preparedAt: now });
  await saveJson(at('verification.json'), { schema: 'claudegpt.client_verification.v1', ...pinned, ...format, candidateSha256, qualified: true,
    startupPassed: true, realProxyRequestPassed: true, payloadChecks, authorizationBehavior: { ...routes.chatgpt.authorization, routes },
    promptEditsTakingEffect, keptStock: keepStock, producerOnly: true, adoptionOwner: 'reframe', at: now,
    limits: ['Requests were captured in print mode; prompts of optional features were validated by the patcher, not captured.',
      'Long sessions, compaction and interactive use are not certified by these probes.'] });
  await saveJson(at('build-steps.json'), steps);
  const evidence = ['candidate.json', 'verification.json', 'payload-inspection.json', 'probes.json', 'vendor-signature.json', 'selected-patches.json', path.join('runtime', 'package-lock.json')];
  await saveJson(path.join(run, 'producer-manifest.json'), { schema: 'claudegpt.client_producer_manifest.v1', ...pinned, candidateBinary: exe, candidateSha256, configFormatChanged: false,
    files: await Promise.all(evidence.map(async name => ({ path: at(name), sha256: await sha256(at(name)) }))), producerOnly: true, deploymentOwner: 'reframe', at: now });
  console.log(`Qualified ${claudeVersion} ${candidateSha256}`);
}

async function publish() {
  const candidate = await readJson(at('candidate.json')), verification = await readJson(at('verification.json'));
  const manifest = path.join(run, 'producer-manifest.json');
  for (const file of (await readJson(manifest)).files) requireThat(await sha256(file.path) === file.sha256, `Changed since qualification: ${file.path}`);
  requireThat(candidate.qualified && verification.qualified && await sha256(exe) === candidate.candidateSha256, 'The release is not qualified');
  const before = await fs.readFile(activePath, 'utf8');
  const active = { ...JSON.parse(before), pendingCandidate: {
    status: 'qualified', directory: release, candidate: at('candidate.json'), binary: exe, version: claudeVersion, sha256: candidate.candidateSha256,
    candidateSha256: await sha256(at('candidate.json')), tweakVersion, tweakCommit, promptCommit, localProfileRevision,
    manifest, manifestSha256: await sha256(manifest), verification: at('verification.json'), verificationSha256: await sha256(at('verification.json')),
    configFormatChanged: false, qualifiedAt: verification.at, activationAttempted: false, deploymentOwner: 'reframe',
    ...(supersedesSameVersion === true ? { supersedesSameVersion } : {}) } };
  await fs.writeFile(path.join(run, 'active.before.json'), before);
  const staged = `${activePath}.pending-${process.pid}`;
  await saveJson(staged, active);
  if (await fs.readFile(activePath, 'utf8') !== before) {
    await fs.rm(staged);
    throw Error('active.json changed meanwhile; run publish again');
  }
  await fs.rename(staged, activePath);
  console.log(`Published ${claudeVersion} ${candidate.candidateSha256}`);
}

await (mode === 'build' ? build() : publish());
