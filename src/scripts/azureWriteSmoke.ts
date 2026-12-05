/**
 * Smoke-test the Azure write MCP without calling an eBay write tool.
 *
 * Checks `/health`, a 401 on `/` without a bearer token, then `initialize` and
 * `tools/list`. It never sends `tools/call`.
 *
 * Usage (token from Key Vault secret `ebay-mcp-rw-bearer`; do not commit it):
 *   MCP_URL=https://<fqdn> MCP_AUTH_TOKEN=<bearer> pnpm smoke:azure-write
 */

import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import process from 'node:process';
import { isEntryModule } from '@/utils/entryModule.js';

/** Write tool that must appear in the catalogue. It is listed, not invoked. */
export const SMOKE_WRITE_TOOL = 'ebay_create_offer';

/** Read tool that must appear alongside the write tool. */
export const SMOKE_READ_TOOL = 'ebay_get_orders';

const MAX_TOOL_LIST_PAGES = 20;

export type SmokeRpcMethod = 'initialize' | 'tools/list';

export interface SmokeRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: SmokeRpcMethod;
  params: Record<string, unknown>;
}

/**
 * JSON-RPC `initialize` body for the smoke client.
 *
 * @param id - JSON-RPC id.
 * @returns Request that negotiates the SDK's latest protocol version.
 *
 * @example
 * ```ts
 * initializeRequest(1).method; // 'initialize'
 * ```
 */
export const initializeRequest = (id: number): SmokeRpcRequest => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: {
    protocolVersion: LATEST_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'fls-azure-write-smoke', version: '0' },
  },
});

/**
 * JSON-RPC `tools/list` body. Optional cursor pages the catalogue only.
 *
 * @param id - JSON-RPC id.
 * @param cursor - `nextCursor` from the previous page, when the server sent one.
 * @returns A list request. This is not a tool call.
 *
 * @example
 * ```ts
 * toolsListRequest(2).method; // 'tools/list'
 * ```
 */
export const toolsListRequest = (id: number, cursor?: string): SmokeRpcRequest => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/list',
  params: cursor ? { cursor } : {},
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Parse a streamable-HTTP JSON or SSE body down to one JSON-RPC object.
 *
 * @param contentType - Response `Content-Type`, when the server sent one.
 * @param body - Raw response text.
 * @returns The JSON-RPC message. SSE uses the last `data:` event.
 *
 * @example
 * ```ts
 * parseMcpHttpBody('application/json', '{"jsonrpc":"2.0","id":1,"result":{}}');
 * ```
 */
export const parseMcpHttpBody = (contentType: string | null, body: string): unknown => {
  if ((contentType ?? '').includes('text/event-stream')) {
    const dataLines = body
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .filter((line) => line.length > 0 && line !== '[DONE]');
    const last = dataLines.at(-1);
    if (!last) {
      throw new Error('MCP response SSE body had no data event');
    }
    return JSON.parse(last) as unknown;
  }
  return JSON.parse(body) as unknown;
};

/**
 * Read tool names and the next cursor from a `tools/list` JSON-RPC message.
 *
 * @param message - Parsed JSON-RPC response.
 * @returns Names on this page and `nextCursor` when the server sent one.
 *
 * @example
 * ```ts
 * toolNamesFromListMessage({ result: { tools: [{ name: 'ebay_get_orders' }] } });
 * ```
 */
export const toolNamesFromListMessage = (
  message: unknown,
): { names: string[]; nextCursor?: string } => {
  if (!(isRecord(message) && isRecord(message.result) && Array.isArray(message.result.tools))) {
    throw new Error('tools/list response did not include a result.tools array');
  }
  const names = message.result.tools.map((tool) => {
    if (!isRecord(tool) || typeof tool.name !== 'string') {
      throw new Error('tools/list entry is missing a name');
    }
    return tool.name;
  });
  const nextCursor =
    typeof message.result.nextCursor === 'string' && message.result.nextCursor.length > 0
      ? message.result.nextCursor
      : undefined;
  return { names, nextCursor };
};

export interface AzureWriteSmokeResult {
  toolNames: string[];
}

const endpoint = (baseUrl: string, path: string): string => {
  const trimmed = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  return `${trimmed}${path}`;
};

const mcpHeaders = (token?: string, sessionId?: string): Record<string, string> => {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  if (sessionId) {
    headers['mcp-session-id'] = sessionId;
  }
  return headers;
};

const readText = async (response: Response): Promise<string> => {
  const text = await response.text();
  return text;
};

const assertHealthy = async (fetchImpl: typeof fetch, baseUrl: string): Promise<void> => {
  const health = await fetchImpl(endpoint(baseUrl, '/health'), { method: 'GET' });
  await readText(health);
  if (!health.ok) {
    throw new Error(`GET /health returned ${health.status}`);
  }
};

const assertUnauthorizedWithoutBearer = async (
  fetchImpl: typeof fetch,
  baseUrl: string,
): Promise<void> => {
  const response = await fetchImpl(endpoint(baseUrl, '/'), {
    method: 'POST',
    headers: mcpHeaders(),
    body: JSON.stringify(initializeRequest(1)),
  });
  await readText(response);
  if (response.status !== 401) {
    throw new Error(`POST / without a bearer token returned ${response.status}, expected 401`);
  }
};

const openSession = async (
  fetchImpl: typeof fetch,
  baseUrl: string,
  token: string,
): Promise<string> => {
  const response = await fetchImpl(endpoint(baseUrl, '/'), {
    method: 'POST',
    headers: mcpHeaders(token),
    body: JSON.stringify(initializeRequest(1)),
  });
  await readText(response);
  if (!response.ok) {
    throw new Error(`initialize returned ${response.status}`);
  }
  const sessionId = response.headers.get('mcp-session-id');
  if (!sessionId) {
    throw new Error('initialize did not return an mcp-session-id header');
  }
  return sessionId;
};

interface ToolListPage {
  fetchImpl: typeof fetch;
  baseUrl: string;
  token: string;
  sessionId: string;
  cursor?: string;
  id: number;
  page: number;
}

const listToolPage = async (request: ToolListPage): Promise<string[]> => {
  if (request.page >= MAX_TOOL_LIST_PAGES) {
    throw new Error(`tools/list did not finish within ${MAX_TOOL_LIST_PAGES} pages`);
  }

  const response = await request.fetchImpl(endpoint(request.baseUrl, '/'), {
    method: 'POST',
    headers: mcpHeaders(request.token, request.sessionId),
    body: JSON.stringify(toolsListRequest(request.id, request.cursor)),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`tools/list returned ${response.status}`);
  }
  const pageResult = toolNamesFromListMessage(
    parseMcpHttpBody(response.headers.get('content-type'), body),
  );
  if (!pageResult.nextCursor || pageResult.nextCursor === request.cursor) {
    return pageResult.names;
  }
  const rest = await listToolPage({
    ...request,
    cursor: pageResult.nextCursor,
    id: request.id + 1,
    page: request.page + 1,
  });
  return [...pageResult.names, ...rest];
};

const listToolNames = (
  fetchImpl: typeof fetch,
  baseUrl: string,
  token: string,
  sessionId: string,
): Promise<string[]> => listToolPage({ fetchImpl, baseUrl, token, sessionId, id: 2, page: 0 });

/**
 * Hit health, confirm bearer auth, and list tools. Does not call any tool.
 *
 * @param options - Base URL, bearer token, and optional fetch implementation.
 * @returns Tool names returned by `tools/list`.
 *
 * @example
 * ```ts
 * await runAzureWriteSmoke({ baseUrl: 'https://example.test', token: 'token', fetchImpl: fetch });
 * ```
 */
export const runAzureWriteSmoke = async (options: {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}): Promise<AzureWriteSmokeResult> => {
  const baseUrl = options.baseUrl.trim();
  const token = options.token.trim();
  if (!baseUrl) {
    throw new Error('MCP base URL is required');
  }
  if (!token) {
    throw new Error('MCP_AUTH_TOKEN is required for the smoke test');
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  await assertHealthy(fetchImpl, baseUrl);
  await assertUnauthorizedWithoutBearer(fetchImpl, baseUrl);
  const sessionId = await openSession(fetchImpl, baseUrl, token);
  const toolNames = await listToolNames(fetchImpl, baseUrl, token, sessionId);

  if (!toolNames.includes(SMOKE_WRITE_TOOL)) {
    throw new Error(
      `Catalogue is missing ${SMOKE_WRITE_TOOL}. EBAY_READ_ONLY may still be true. No eBay write was sent.`,
    );
  }
  if (!toolNames.includes(SMOKE_READ_TOOL)) {
    throw new Error(`Catalogue is missing ${SMOKE_READ_TOOL}. No eBay write was sent.`);
  }

  return { toolNames };
};

const main = async (): Promise<void> => {
  const baseUrl = process.env.MCP_URL ?? '';
  const token = process.env.MCP_AUTH_TOKEN ?? '';
  try {
    const result = await runAzureWriteSmoke({ baseUrl, token });
    process.stdout.write(
      `smoke ok: ${result.toolNames.length} tools, including ${SMOKE_WRITE_TOOL} (listed only, not called)\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`smoke failed: ${message}\n`);
    process.exitCode = 1;
  }
};

if (isEntryModule(import.meta.url)) {
  await main();
}
