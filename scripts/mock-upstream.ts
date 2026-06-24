// Mock upstream for testing - mimics an OpenAI-compatible API
// Usage: PORT=11434 bun run scripts/mock-upstream.ts
//      PORT=11435 bun run scripts/mock-upstream.ts  (for second instance)
const PORT = parseInt(process.env.PORT || '11434');
const INSTANCE_NAME = process.env.INSTANCE_NAME || 'mock';

const MODELS = [
  { id: 'qwen2.5-7b', object: 'model', created: 1700000000, owned_by: INSTANCE_NAME },
  { id: 'qwen2.5-72b', object: 'model', created: 1700000001, owned_by: INSTANCE_NAME },
];

const server = Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/v1/chat/completions') {
      const body = (await req.json()) as { stream?: boolean; model?: string };
      if (body.stream) {
        return new Response(
          new ReadableStream({
            async start(controller) {
              for (const word of ['One', 'Two', 'Three', 'Four', 'Five']) {
                controller.enqueue(`data: {"choices":[{"delta":{"content":"${word} "}}]}\n\n`);
                await new Promise((r) => setTimeout(r, 50));
              }
              controller.enqueue('data: [DONE]\n\n');
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return Response.json({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        model: body.model ?? 'test',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Hello from mock!' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    }
    if (url.pathname === '/v1/embeddings') {
      return Response.json({
        object: 'list',
        data: [{ object: 'embedding', embedding: Array(1536).fill(0.1), index: 0 }],
        model: 'text-embedding-ada-002',
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
    }
    if (url.pathname === '/v1/models') {
      return Response.json({ object: 'list', data: MODELS });
    }
    return new Response('not found', { status: 404 });
  },
});

console.log(`Mock upstream [${INSTANCE_NAME}] running on http://localhost:${server.port}`);
