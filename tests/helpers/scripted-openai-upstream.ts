import http from 'node:http';

/**
 * A stand-in OpenAI-compatible Chat Completions upstream that answers every request with the same
 * reply, streamed or not as the request asks, and records each request body. Every connection is
 * closed after its response, so nothing stays pooled.
 */
export interface ScriptedOpenAiUpstream {
  baseURL: string;
  received: Array<Record<string, unknown>>;
  /** The prompt size every reply reports. */
  promptTokens: number;
  close: () => Promise<void>;
}

function chunk(delta: Record<string, unknown>, finishReason: string | null = null, extra: Record<string, unknown> = {}): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 0, model: 'translated-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra,
  })}\n\n`;
}

export async function startScriptedOpenAiUpstream(): Promise<ScriptedOpenAiUpstream> {
  const upstream: ScriptedOpenAiUpstream = { baseURL: '', received: [], promptTokens: 1234, close: async () => {} };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', data => { raw += data; });
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      upstream.received.push(body);
      if (!body.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({
          id: 'chatcmpl-1', object: 'chat.completion', created: 0, model: 'translated-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: upstream.promptTokens, completion_tokens: 1, total_tokens: upstream.promptTokens + 1 },
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' });
      res.write(chunk({ role: 'assistant', content: 'partial ' }));
      res.write(chunk({ content: 'answer' }));
      res.write(chunk({}, 'stop', { usage: { prompt_tokens: upstream.promptTokens, completion_tokens: 2, total_tokens: upstream.promptTokens + 2 } }));
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('scripted upstream did not bind');
  upstream.baseURL = `http://127.0.0.1:${address.port}/v1`;
  upstream.close = async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  return upstream;
}
