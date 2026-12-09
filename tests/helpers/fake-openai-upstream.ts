import http from 'node:http';

/**
 * A stand-in OpenAI-compatible Chat Completions upstream. It answers every request with a short
 * non-streaming text reply and records each request body, so a test can read what clodex sent the
 * provider (for example `tool_choice`).
 */
export interface FakeOpenAiUpstream {
  baseURL: string;
  received: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

export async function startFakeOpenAiUpstream(): Promise<FakeOpenAiUpstream> {
  const received: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      received.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 0,
        model: 'translated-model',
        choices: [{ index: 0, message: { role: 'assistant', content: '<summary>ok</summary>' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake upstream did not bind');
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    received,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
