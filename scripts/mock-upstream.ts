// Mock upstream for testing - mimics an OpenAI-compatible API
const server = Bun.serve({
  port: 11434,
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
      return Response.json({ object: 'list', data: [] });
    }
    return new Response('not found', { status: 404 });
  },
});

console.log(`Mock upstream running on http://localhost:${server.port}`);
