import type { ActionDefinition, ActionExecutor, ResolvedCredential } from "../core/types.ts";
import type { McpToolOptions, McpToolSummary } from "../providers/mcp-tools.ts";
import type { CustomMcpRecord } from "./definition.ts";

import { Validator } from "@cfworker/json-schema";
import { recordOrEmpty } from "../core/cast.ts";
import { isPrivateNetworkAccessAllowed } from "../core/request.ts";
import { validateActionInput } from "../core/validation.ts";
import { defaultInlineResultMaxBytes, defaultRequestTimeoutMs } from "../providers/custom_mcp/limits.ts";
import { callPaginatedCustomMcpTool, readCustomMcpPaginationControl } from "../providers/custom_mcp/pagination.ts";
import { assertCustomMcpResult } from "../providers/custom_mcp/response.ts";
import { processCustomMcpResult } from "../providers/custom_mcp/result.ts";
import { requireMcpConfirmation } from "../providers/custom_mcp/tool-contract.ts";
import { listMcpTools, normalizeMcpToolResult, requestMcpTool, withMcpToolClient } from "../providers/mcp-tools.ts";
import {
  createProviderFetch,
  providerInputError,
  ProviderRequestError,
  requiredInputString,
  toProviderExecutionError,
} from "../providers/provider-runtime.ts";
import { mcpToolSettings } from "./tool-settings.ts";

/** The snapshot fits in one D1 row as well as the Node SQL stores. */
const customMcpToolBytes: number = 512 * 1024;

function mcpConnectionOptions(
  record: CustomMcpRecord,
  credential?: ResolvedCredential,
  signal?: AbortSignal,
): McpToolOptions {
  const headers = new Headers();
  if (record.auth.type === "headers") {
    if (credential?.authType !== "custom_credential")
      throw new ProviderRequestError(401, "Connect this MCP service first.");
    for (const header of record.auth.headers) {
      headers.set(header.name, header.prefix + requiredInputString(credential.values[header.name], header.name));
    }
  } else if (record.auth.type === "oauth2") {
    if (credential?.authType !== "oauth2")
      throw new ProviderRequestError(401, "Connect this MCP service with OAuth first.");
    headers.set("authorization", `Bearer ${credential.accessToken}`);
  }
  const timeout = record.executionOptions?.requestTimeoutMs ?? defaultRequestTimeoutMs;
  return {
    service: record.service,
    connectTimeoutMs: timeout,
    requestTimeoutMs: timeout,
    toolListTimeoutMs: timeout,
    endpoint: record.endpoint,
    transport: record.transport,
    headers: Object.fromEntries(headers),
    signal,
    redirect: "manual",
    fetcher: createProviderFetch({
      allowPrivateNetwork: isPrivateNetworkAccessAllowed,
      additionalSensitiveHeaders:
        record.auth.type === "headers" ? record.auth.headers.map((header) => header.name) : undefined,
    }),
    toolListMaxBytes: customMcpToolBytes,
    maxResponseBytes: 16 * 1024 * 1024,
  };
}

function mcpToolActions(service: string, tools: McpToolSummary[]): ActionDefinition[] {
  const names = new Set<string>();
  return tools.map((tool) => {
    if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name) || names.has(tool.name)) {
      throw new ProviderRequestError(502, "MCP returned an invalid or duplicate tool name.");
    }
    names.add(tool.name);
    new Validator(tool.inputSchema);
    if (tool.outputSchema) new Validator(tool.outputSchema);
    const annotations = tool.annotations;
    return {
      id: `${service}.${tool.name}`,
      service,
      name: tool.name,
      description: tool.description ?? tool.name,
      operationType:
        annotations?.destructiveHint === true
          ? "destructive"
          : annotations?.readOnlyHint === true
            ? "read"
            : annotations?.destructiveHint === false
              ? "write"
              : "destructive",
      requiredScopes: [],
      providerPermissions: [],
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema ?? {},
    };
  });
}

/** Read and validate the complete snapshot before publishing any tool. */
export async function discoverMcpActions(
  record: CustomMcpRecord,
  credential?: ResolvedCredential,
  signal?: AbortSignal,
): Promise<ActionDefinition[]> {
  const tools = await listMcpTools(mcpConnectionOptions(record, credential, signal), {
    includeAnnotations: true,
    includeOutputSchema: true,
  });
  const actions = mcpToolActions(record.service, tools);
  if (new TextEncoder().encode(JSON.stringify(actions)).byteLength > customMcpToolBytes)
    throw new ProviderRequestError(502, "MCP tool definitions exceed 512 KiB.");
  return actions;
}

export function createMcpActionExecutor(record: CustomMcpRecord, action: ActionDefinition): ActionExecutor {
  const settings = mcpToolSettings(action, record.executionOptions);
  const inlineMaxBytes = record.executionOptions?.inlineResultMaxBytes ?? defaultInlineResultMaxBytes;
  return async (input, context) => {
    try {
      const args = { ...recordOrEmpty(input) };
      if (settings.confirmation) {
        requireMcpConfirmation(action.id, settings.operation, args[settings.confirmation]);
        delete args[settings.confirmation];
      }
      const control = settings.pagination ? readCustomMcpPaginationControl(args[settings.pagination]) : undefined;
      if (control && !settings.rule) throw providerInputError("Pagination requires a read-only tool.");
      if (settings.pagination) delete args[settings.pagination];
      const credential = await context.getCredential(record.service);
      const options = mcpConnectionOptions(record, credential, context.signal);
      const toolName = action.name;
      const result = await withMcpToolClient(options, async (client) => {
        let totalBytes = 0;
        const call = async (remoteArgs: Record<string, unknown>) => {
          if ((settings.confirmation || settings.rule) && !validateActionInput(action, remoteArgs).valid)
            throw providerInputError(`Arguments do not match the remote schema for ${action.id}.`);
          const page = await requestMcpTool(client, {
            toolName,
            arguments: remoteArgs,
            signal: context.signal,
            requestTimeoutMs: settings.timeout ?? options.requestTimeoutMs,
          });
          if (page.isError) normalizeMcpToolResult(record.service, toolName, page);
          assertCustomMcpResult(page, toolName, settings.operation);
          if (settings.rule) {
            totalBytes += new TextEncoder().encode(JSON.stringify(page)).byteLength;
            if (options.maxResponseBytes && totalBytes > options.maxResponseBytes)
              throw new ProviderRequestError(502, "Combined MCP pages exceed the response limit. Request fewer pages.");
          }
          return page;
        };
        return settings.rule
          ? callPaginatedCustomMcpTool({ toolName, arguments: args, rule: settings.rule, control, call })
          : call(args);
      });
      // Ordinary JSON keeps the native action envelope. Only media and large results need MCP content forwarding.
      const forward =
        result.content?.some((block) => block.type !== "text") ||
        new TextEncoder().encode(JSON.stringify(result)).byteLength > inlineMaxBytes;
      const output = forward
        ? await processCustomMcpResult(result, { toolName, inlineMaxBytes, transitFiles: context.transitFiles })
        : normalizeMcpToolResult(record.service, toolName, result);
      return { ok: true, output };
    } catch (error) {
      return toProviderExecutionError(error, `${record.displayName} request failed`);
    }
  };
}
