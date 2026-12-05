import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Implementation } from '@modelcontextprotocol/sdk/types.js';
import { EbaySellerApi } from '@/api/ebaySellerApi.js';
import { getEbayConfig, mcpConfig } from '@/config/environment.js';
import { resolveToolGatingMode } from '@/config/toolFamilies.js';
import { isReadOnlyModeEnabled, isReadOnlyTool } from '@/mcp/readOnlyFilter.js';
import { applyToolListFilter, getToolListConfig } from '@/mcp/toolListFilter.js';
import {
  createToolGatingController,
  DYNAMIC_MODE_INSTRUCTIONS,
  registerMetaTools,
  toolNamesInFamilies,
} from '@/mcp/toolGating.js';
import { buildUiToolResult, createUiBridge, type UiBridge } from '@/mcp/uiBridge.js';
import { getToolEntries, type ToolEntry } from '@/tools/registry.js';
import {
  formatSellerOfferToolFailure,
  sanitizeSellerOfferRequest,
  SELLER_OFFER_TOOL_NAME,
} from '@/utils/communication/sellerOfferFailureDiagnostic.js';
import { getEbayErrorDetails } from '@/utils/errors.js';
import { serverLogger, toolLogger } from '@/utils/logger.js';
import { Effect } from 'effect';

type ToolArgs = Record<string, unknown>;

/**
 * Optional dependencies and metadata for constructing the eBay MCP runtime.
 */
export interface EbayMcpRuntimeOptions {
  /** Optional prebuilt API facade, mainly for tests. */
  api?: EbaySellerApi;
  /** Optional MCP implementation metadata advertised during initialize. */
  serverConfig?: Implementation;
  /** Enables debug/error logs for each tool call when true. */
  logToolExecution?: boolean;
}

/**
 * Initialized MCP server runtime and eBay API facade.
 */
export interface EbayMcpRuntime {
  /** eBay API facade shared by every registered tool handler. */
  api: EbaySellerApi;
  /** MCP server instance with eBay tools registered. */
  server: McpServer;
  /** Initializes credentials/token state before the server accepts real calls. */
  initializeApi(): Promise<void>;
}

function formatToolSuccess(handlerOutput: unknown) {
  // JSON.stringify(undefined) returns undefined (not a string), which produces an
  // invalid MCP content block and triggers client -32602 on empty-body 201/204s.
  const successDocument =
    handlerOutput === undefined || handlerOutput === null ? { status: 'success' } : handlerOutput;

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(successDocument, null, 2),
      },
    ],
  };
}

function formatToolFailure(error: unknown) {
  const { message, status, errors } = getEbayErrorDetails(error);
  const failureDocument: Record<string, unknown> = { error: message };
  if (status !== undefined) {
    failureDocument.status = status;
  }
  if (errors !== undefined) {
    failureDocument.details = errors;
  }

  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(failureDocument, null, 2),
      },
    ],
    isError: true,
  };
}

const loggedToolArgs = (toolName: string, args: ToolArgs): unknown =>
  toolName === SELLER_OFFER_TOOL_NAME ? sanitizeSellerOfferRequest(args) : args;

/**
 * Seller-offer failures keep a sanitized diagnostic. Every other tool keeps the
 * shared message/status/details shape.
 */
const logAndFormatToolFailure = (
  toolName: string,
  error: unknown,
  args: ToolArgs,
  logToolExecution: boolean,
) => {
  if (toolName === SELLER_OFFER_TOOL_NAME) {
    const failure = formatSellerOfferToolFailure(error, args);
    if (logToolExecution) {
      toolLogger.error(`Tool ${toolName} failed`, failure.log);
    }
    return failure.result;
  }

  if (logToolExecution) {
    toolLogger.error(`Tool ${toolName} failed`, {
      error: getEbayErrorDetails(error).message,
    });
  }

  return formatToolFailure(error);
};

function registerTool(
  server: McpServer,
  api: EbaySellerApi,
  entry: ToolEntry,
  logToolExecution: boolean,
  ui: UiBridge,
): RegisteredTool {
  const { definition, handler } = entry;

  // Registered plainly (no UI `_meta`) so every host gets a working text tool by
  // default; the capability gate later flips `_meta.ui` on for UI-capable clients.
  const registered = server.registerTool(
    definition.name,
    {
      description: definition.description,
      inputSchema: definition.inputSchema,
      annotations: definition.annotations,
    },
    async (args: ToolArgs) => {
      if (logToolExecution) {
        toolLogger.debug(`Executing tool: ${definition.name}`, {
          args: loggedToolArgs(definition.name, args),
        });
      }

      return await Effect.runPromise(
        Effect.tryPromise({
          try: async () => handler(api, args),
          catch: (error) => error,
        }).pipe(
          Effect.map((handlerOutput) => {
            if (logToolExecution) {
              toolLogger.debug(`Tool ${definition.name} completed successfully`);
            }

            if (entry.formatResult) {
              return entry.formatResult(handlerOutput, args);
            }

            return ui.shouldRender(entry)
              ? buildUiToolResult(entry.ui, handlerOutput)
              : formatToolSuccess(handlerOutput);
          }),
          Effect.catchAll((error) =>
            Effect.succeed(logAndFormatToolFailure(definition.name, error, args, logToolExecution)),
          ),
        ),
      );
    },
  );

  ui.register(entry, registered);
  return registered;
}

/**
 * Create an MCP server runtime and register all eBay tool handlers.
 *
 * @param options - Optional runtime dependencies and metadata overrides.
 * @returns Initialized runtime wrapper containing the MCP server and API facade.
 *
 * @example
 * ```ts
 * const runtime = createEbayMcpRuntime({ logToolExecution: true });
 * await runtime.initializeApi();
 * ```
 */
export const createEbayMcpRuntime = (options: EbayMcpRuntimeOptions = {}): EbayMcpRuntime => {
  const api = options.api ?? new EbaySellerApi(getEbayConfig());
  const serverInfo = options.serverConfig ?? mcpConfig;
  const mode = resolveToolGatingMode();

  // Instructions are set only in dynamic mode so the agent knows the catalogue is
  // hidden behind the discovery tools; default/static modes keep the handshake
  // byte-for-byte unchanged (a bare single-arg construction).
  const server =
    mode.kind === 'dynamic'
      ? new McpServer(serverInfo, { instructions: DYNAMIC_MODE_INSTRUCTIONS })
      : new McpServer(serverInfo);

  const ui = createUiBridge(server, import.meta.url);

  // Static mode registers only the named families; all and dynamic register the
  // full catalogue (dynamic then disables it below, before the transport connects).
  const allEntries = getToolEntries();
  let entries =
    mode.kind === 'static'
      ? (() => {
          const names = toolNamesInFamilies(mode.families);
          return allEntries.filter((entry) => names.has(entry.definition.name));
        })()
      : allEntries;

  // Optional second gate: drop any non-read-only tools after family selection so
  // EBAY_READ_ONLY composes with all / static / dynamic modes.
  if (isReadOnlyModeEnabled()) {
    entries = entries.filter((entry) => isReadOnlyTool(entry.definition));
    serverLogger.info(`EBAY_READ_ONLY: filtered to ${entries.length} read-only tools`);
  }

  // Third gate: name-level allowlist/denylist, plus a hard refusal to start when
  // EBAY_FORBID_TOKEN_TOOLS is set and any token-management tool would load.
  // Unset config is a no-op, so default boot stays byte-for-byte unchanged.
  {
    const listConfig = getToolListConfig();
    const before = entries.length;
    const result = applyToolListFilter(entries, listConfig);
    ({ entries } = result);
    if (listConfig.allow || listConfig.deny.size > 0) {
      serverLogger.info(
        `EBAY_MCP_TOOL_ALLOWLIST/DENYLIST: ${entries.length} of ${before} tools kept (allowlist ${listConfig.allow ? listConfig.allow.size : 'unset'}, denylist ${listConfig.deny.size})`,
      );
    }
    const catalogNames = new Set(allEntries.map((entry) => entry.definition.name));
    const typoAllowed = result.unknownAllowed.filter((name) => !catalogNames.has(name));
    const excludedByPriorGate = result.unknownAllowed.filter((name) => catalogNames.has(name));
    if (typoAllowed.length > 0) {
      throw new Error(
        `EBAY_MCP_TOOL_ALLOWLIST contains unknown tool names: ${typoAllowed.join(', ')}.`,
      );
    }
    if (excludedByPriorGate.length > 0) {
      serverLogger.warn(
        `EBAY_MCP_TOOL_ALLOWLIST names excluded by EBAY_MCP_TOOLS or EBAY_READ_ONLY: ${excludedByPriorGate.join(', ')}`,
      );
    }
    if (result.unknownDenied.length > 0) {
      const typoDenied = result.unknownDenied.filter((name) => !catalogNames.has(name));
      const excludedDenied = result.unknownDenied.filter((name) => catalogNames.has(name));
      if (typoDenied.length > 0) {
        serverLogger.warn(`EBAY_MCP_TOOL_DENYLIST names no catalog tool: ${typoDenied.join(', ')}`);
      }
      if (excludedDenied.length > 0) {
        serverLogger.warn(
          `EBAY_MCP_TOOL_DENYLIST names excluded by a prior gate: ${excludedDenied.join(', ')}`,
        );
      }
    }
    if (listConfig.forbidTokenTools) {
      serverLogger.info('EBAY_FORBID_TOKEN_TOOLS: verified no token-management tools are loaded');
    }
  }

  const handles = new Map<string, RegisteredTool>();
  for (const entry of entries) {
    handles.set(
      entry.definition.name,
      registerTool(server, api, entry, options.logToolExecution ?? false, ui),
    );
  }

  if (mode.kind === 'dynamic') {
    // Disable before `connect`: the SDK only emits `tools/listChanged` once the
    // transport is connected, so these flips are silent. The agent re-enables the
    // tools it needs via the meta-tools, which fire `listChanged` post-connect.
    for (const handle of handles.values()) {
      handle.disable();
    }
    registerMetaTools(server, createToolGatingController(handles));
    serverLogger.info(
      `Dynamic tool mode: ${handles.size} eBay tools hidden behind 3 discovery tools`,
    );
  } else if (mode.kind === 'static') {
    serverLogger.info(
      `Static tool mode: registered ${handles.size} tools from families: ${mode.families.join(', ')}`,
    );
  } else {
    serverLogger.info(`Registering ${handles.size} tools`);
  }

  // Install after registration so every UI-eligible tool is captured before the
  // gate can flip their metadata on a UI-capable client's `initialize`.
  ui.installCapabilityGate();

  return {
    api,
    server,
    async initializeApi() {
      await Effect.runPromise(api.initialize());
    },
  };
};
