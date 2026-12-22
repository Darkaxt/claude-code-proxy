// Provider selection for the client probes. The user settings route to the ChatGPT proxy; the Anthropic route clears
// that for one child process, the way D:/Tools/claude-anthropic/start-claude.ps1 does.
const routing = /^(ANTHROPIC_|CLAUDE_CODE_(USE_(BEDROCK|VERTEX|FOUNDRY)|SUBAGENT_MODEL|SESSION_|CHILD_|MESSAGING_|ENTRYPOINT|EXECPATH)|CLAUDECODE$|CLAUDE_(PID|EFFORT)$)/;
const cleared = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_CUSTOM_MODEL_OPTION', 'ANTHROPIC_CUSTOM_MODEL_OPTION_NAME'];

/** Drops what a surrounding Claude session exported, so a probe sees only the chosen route. */
export function routeFor(anthropicModel) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !routing.test(name)));
  if (!anthropicModel) return { env, settings: {}, args: [] };
  const url = 'https://api.anthropic.com';
  return {
    env: { ...env, ANTHROPIC_BASE_URL: url },
    settings: { apiKeyHelper: '', env: { ...Object.fromEntries(cleared.map(name => [name, ''])), ANTHROPIC_BASE_URL: url } },
    args: ['--model', anthropicModel],
  };
}
