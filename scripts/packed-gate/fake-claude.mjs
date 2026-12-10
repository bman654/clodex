// A stand-in Claude Code for the gate's structural checks: it answers `--version` as a Claude Code
// at the mod's floor or later would, and otherwise records the arguments and the clodex-related
// environment it was started with to $PACKED_GATE_FAKE_OUT. It never contacts anything.
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('2.1.340 (Claude Code)');
} else {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(CLODEX_|CLAUDE_CODE_PLUGIN_DIRS$|CLAUDE_ENV_FILE$|ANTHROPIC_BASE_URL$|HTTPS?_PROXY$)/i.test(name)));
  writeFileSync(process.env.PACKED_GATE_FAKE_OUT, JSON.stringify({ argv: args, env }, null, 1));
}
