// Builds corpus-projection.json from captured Claude Code requests. Kept so the projection can be
// re-made from the captures: `node project.mjs <runs-dir> > corpus-projection.json`.
//
// Each request keeps what the backstop reads and what labelling needs, nothing else:
//   - whether it carried `x-claude-code-agent-id`, and its wire `model`;
//   - `messages` reduced to roles and block types, the first 200 characters of each text block,
//     the ids that pair a `tool_result` with its `tool_use`, and the input of each Agent call;
//   - `markers`: the MARK_ tokens found in its user text, in order, which select its label in
//     table.json. They are read from the full text, before it is cut to 200 characters.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const runs = process.argv[2];
const TEXT_LIMIT = 200;

function projectBlock(block) {
  if (block.type === 'text') return { type: 'text', text: String(block.text ?? '').slice(0, TEXT_LIMIT) };
  if (block.type === 'tool_use') {
    return block.name === 'Agent'
      ? { type: 'tool_use', id: block.id, name: block.name, input: block.input }
      : { type: 'tool_use', id: block.id, name: block.name };
  }
  if (block.type === 'tool_result') return { type: 'tool_result', tool_use_id: block.tool_use_id };
  return { type: block.type };
}

function projectMessage(message) {
  const content = typeof message.content === 'string'
    ? message.content.slice(0, TEXT_LIMIT)
    : (message.content ?? []).map(projectBlock);
  return { role: message.role, content };
}

function userTexts(message) {
  if (message.role !== 'user') return [];
  if (typeof message.content === 'string') return [message.content];
  return (message.content ?? []).filter(b => b.type === 'text').map(b => String(b.text ?? ''));
}

const out = [];
for (const run of readdirSync(runs).sort()) {
  const match = /^(2\.1\.\d+)-(absent|present|inert)-(.+)$/.exec(run);
  if (!match) continue;
  const [, version, modState, scenario] = match;
  for (const file of readdirSync(join(runs, run)).filter(f => /^req-\d+\.json$/.test(f)).sort()) {
    let request;
    try { request = JSON.parse(readFileSync(join(runs, run, file), 'utf8')); } catch { continue; }
    const url = String(request.url ?? '');
    if (!url.startsWith('/v1/messages') || url.includes('count_tokens')) continue;
    const body = request.body ?? {};
    const messages = body.messages ?? [];
    const markers = [];
    for (const m of messages) {
      for (const text of userTexts(m)) {
        for (const token of text.match(/MARK_[a-z0-9]+/g) ?? []) if (!markers.includes(token)) markers.push(token);
      }
    }
    out.push({
      version, modState, scenario, request: file,
      agent: 'x-claude-code-agent-id' in (request.headers ?? {}),
      model: body.model,
      markers,
      messages: messages.map(projectMessage),
    });
  }
}
process.stdout.write(`[\n${out.map(r => JSON.stringify(r)).join(",\n")}\n]\n`);
