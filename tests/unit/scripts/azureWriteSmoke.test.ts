import { describe, expect, it } from 'vitest';
import {
  initializeRequest,
  parseMcpHttpBody,
  runAzureWriteSmoke,
  SMOKE_READ_TOOL,
  SMOKE_WRITE_TOOL,
  toolNamesFromListMessage,
  toolsListRequest,
} from '@/scripts/azureWriteSmoke.js';

const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('Azure write smoke requests', () => {
  it('only builds initialize and tools/list calls', () => {
    expect(initializeRequest(1).method).toBe('initialize');
    expect(toolsListRequest(2).method).toBe('tools/list');
    expect(toolsListRequest(3, 'page-2').params).toEqual({ cursor: 'page-2' });
    expect(JSON.stringify(initializeRequest(1))).not.toContain('tools/call');
    expect(JSON.stringify(toolsListRequest(2))).not.toContain('tools/call');
  });

  it('reads tool names from JSON and from the last SSE data event', () => {
    expect(
      toolNamesFromListMessage({
        result: { tools: [{ name: SMOKE_WRITE_TOOL }], nextCursor: 'next' },
      }),
    ).toEqual({ names: [SMOKE_WRITE_TOOL], nextCursor: 'next' });

    const parsed = parseMcpHttpBody(
      'text/event-stream',
      [
        'event: message',
        'data: {"jsonrpc":"2.0","id":1,"result":{"ignored":true}}',
        '',
        'data: {"result":{"tools":[{"name":"ebay_get_orders"}]}}',
        '',
      ].join('\n'),
    );
    expect(toolNamesFromListMessage(parsed).names).toEqual(['ebay_get_orders']);
  });
});

describe('runAzureWriteSmoke', () => {
  const token = 'smoke-token';

  const scriptedFetch = (
    pages: Array<{ names: string[]; nextCursor?: string }>,
  ): {
    fetchImpl: typeof fetch;
    calls: Array<{ url: string; method: string; body?: string; authorization?: string }>;
  } => {
    const calls: Array<{ url: string; method: string; body?: string; authorization?: string }> = [];
    let listPage = 0;
    const fetchImpl: typeof fetch = (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({
        url,
        method,
        body,
        authorization: headers.get('authorization') ?? undefined,
      });

      if (url.endsWith('/health')) {
        return Promise.resolve(jsonResponse(200, { status: 'healthy' }));
      }
      if (!headers.get('authorization')) {
        return Promise.resolve(jsonResponse(401, { error: 'unauthorized' }));
      }
      const request = body ? (JSON.parse(body) as { method?: string }) : {};
      if (request.method === 'initialize') {
        return Promise.resolve(
          jsonResponse(
            200,
            { result: { protocolVersion: '2025-11-25' } },
            {
              'mcp-session-id': 'session-1',
            },
          ),
        );
      }
      if (request.method === 'tools/list') {
        const page = pages[listPage] ?? pages.at(-1);
        listPage += 1;
        return Promise.resolve(
          jsonResponse(200, {
            result: {
              tools: page?.names.map((name) => ({ name })) ?? [],
              nextCursor: page?.nextCursor,
            },
          }),
        );
      }
      return Promise.resolve(
        jsonResponse(500, { error: `unexpected method ${request.method ?? ''}` }),
      );
    };
    return { fetchImpl, calls };
  };

  it('lists tools, requires a bearer, and does not call a tool', async () => {
    const script = scriptedFetch([
      { names: [SMOKE_READ_TOOL], nextCursor: 'page-2' },
      { names: [SMOKE_WRITE_TOOL] },
    ]);

    const result = await runAzureWriteSmoke({
      baseUrl: 'https://fls-ebay-mcp-rw.example.test/',
      token,
      fetchImpl: script.fetchImpl,
    });

    expect(result.toolNames).toEqual([SMOKE_READ_TOOL, SMOKE_WRITE_TOOL]);
    const methods = script.calls.flatMap((call) => {
      if (!call.body) {
        return [];
      }
      return [(JSON.parse(call.body) as { method: string }).method];
    });
    expect(methods).toEqual(['initialize', 'initialize', 'tools/list', 'tools/list']);
    expect(methods).not.toContain('tools/call');
    expect(script.calls[0]?.authorization).toBeUndefined();
    expect(script.calls[1]?.authorization).toBeUndefined();
    expect(script.calls[2]?.authorization).toBe(`Bearer ${token}`);
    expect(script.calls[2]?.url).toBe('https://fls-ebay-mcp-rw.example.test/');
  });

  it('stops when the write tool is absent and does not send tools/call', async () => {
    const script = scriptedFetch([{ names: [SMOKE_READ_TOOL] }]);

    await expect(
      runAzureWriteSmoke({
        baseUrl: 'https://fls-ebay-mcp-rw.example.test',
        token,
        fetchImpl: script.fetchImpl,
      }),
    ).rejects.toThrow('No eBay write was sent');

    const methods = script.calls.flatMap((call) =>
      call.body ? [(JSON.parse(call.body) as { method: string }).method] : [],
    );
    expect(methods).not.toContain('tools/call');
  });

  it('rejects a catalogue endpoint that answers unauthenticated initialize with 200', async () => {
    const fetchImpl: typeof fetch = (input) => {
      if (String(input).endsWith('/health')) {
        return Promise.resolve(jsonResponse(200, { status: 'healthy' }));
      }
      return Promise.resolve(jsonResponse(200, { result: {} }));
    };

    await expect(
      runAzureWriteSmoke({
        baseUrl: 'https://fls-ebay-mcp-rw.example.test',
        token,
        fetchImpl,
      }),
    ).rejects.toThrow('expected 401');
  });
});
