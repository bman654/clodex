// A scripted OpenAI-compatible upstream for scripts/packed-gate.sh. It stands in for a clodex
// custom provider, records every request, and never talks to a real model.
//
// usage: node openai-stub.mjs <out-dir> <script.json>
// It listens on a free loopback port and writes that port to <out-dir>/port once it is listening.
//
// Every request is saved as <out-dir>/req-NNN.json: { url, kind, model, answered, body }.
//   kind "agent" — a user or system message carries AGENT_MARK (the agent's own prompt);
//   kind "main"  — any other chat request;
//   kind "other" — anything that is not a chat completion.
//
// script.json:
//   mainTool  { name, input } — sent once as a tool call when the last non-system message is a user turn whose
//             text holds MAIN_MARK and the request offers a tool by that name; `maxToolUses` raises
//             the count.
//   An agent request is answered with the text `AGENT_REPLY model=<wire model>`, every other one
//   with `MAIN_DONE`.

import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

export const MAIN_MARK = 'GATE_MAIN_PROMPT';
export const AGENT_MARK = 'GATE_AGENT_PROMPT';

const [outDir, scriptPath] = process.argv.slice(2);
const script = JSON.parse(readFileSync(scriptPath, 'utf8'));
let requestCount = 0;
let toolUses = 0;

function text(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n');
  return '';
}

function classify(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : null;
  if (messages === null) return 'other';
  const ownText = messages.filter(m => m.role === 'user' || m.role === 'system').map(m => text(m.content)).join('\n');
  return ownText.includes(AGENT_MARK) ? 'agent' : 'main';
}

function offersTool(body, name) {
  return Array.isArray(body?.tools) && body.tools.some(t => t?.function?.name === name);
}

function decide(body, kind) {
  if (kind === 'agent') return { kind: 'text', text: `AGENT_REPLY model=${body.model}` };
  // The translation can put a system reminder after the user's turn; skip those.
  const last = body.messages.findLast(m => m.role !== 'system');
  const tool = script.mainTool;
  if (tool && last?.role === 'user' && text(last.content).includes(MAIN_MARK)
      && offersTool(body, tool.name) && toolUses < (script.maxToolUses ?? 1)) {
    toolUses++;
    return { kind: 'tool', tool };
  }
  return { kind: 'text', text: 'MAIN_DONE' };
}

const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 };

function answerStream(res, model, id, decision) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const chunk = (delta, finish = null, extra = {}) => res.write(`data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: finish }], ...extra,
  })}\n\n`);
  chunk({ role: 'assistant', content: '' });
  if (decision.kind === 'tool') {
    chunk({ tool_calls: [{ index: 0, id: `call_${id}`, type: 'function',
      function: { name: decision.tool.name, arguments: JSON.stringify(decision.tool.input) } }] });
    chunk({}, 'tool_calls', { usage });
  } else {
    chunk({ content: decision.text });
    chunk({}, 'stop', { usage });
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function answerJson(res, model, id, decision) {
  const message = decision.kind === 'tool'
    ? { role: 'assistant', content: null, tool_calls: [{ id: `call_${id}`, type: 'function',
      function: { name: decision.tool.name, arguments: JSON.stringify(decision.tool.input) } }] }
    : { role: 'assistant', content: decision.text };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message, finish_reason: decision.kind === 'tool' ? 'tool_calls' : 'stop' }], usage,
  }));
}

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    const n = ++requestCount;
    const id = `chatcmpl-${n}`;
    const path = (req.url ?? '').split('?')[0];
    let kind = 'other';
    let decision = null;
    if (path.endsWith('/models') && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: (script.models ?? []).map(m => ({ id: m, object: 'model' })) }));
    } else if (path.endsWith('/chat/completions') && body && typeof body === 'object') {
      kind = classify(body);
      decision = decide(body, kind);
      (body.stream ? answerStream : answerJson)(res, body.model ?? 'unknown', id, decision);
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'packed-gate stub: no such route', type: 'not_found' } }));
    }
    writeFileSync(join(outDir, `req-${String(n).padStart(3, '0')}.json`), JSON.stringify({
      url: req.url, kind, model: body?.model ?? null, answered: decision, body,
    }, null, 1));
  });
});

server.listen(0, '127.0.0.1', () => {
  writeFileSync(join(outDir, 'port'), String(server.address().port));
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
