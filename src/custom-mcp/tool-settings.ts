import type { ActionDefinition, ActionOperationType, JsonSchema } from "../core/types.ts";
import type { CustomMcpPaginationRule } from "../providers/custom_mcp/pagination.ts";
import type { CustomMcpRecord, McpExecutionOptions } from "./definition.ts";

import { looseArray, recordOrEmpty } from "../core/cast.ts";
import { jsonSchema as s } from "../core/json-schema.ts";

const paginationControl = s.object(
  {
    mode: {
      type: "string",
      enum: ["single", "all"],
      description: "Fetch one page or collect pages up to the configured limit.",
    },
    cursor: s.string("Resume with the opaque nextCursor returned by OpenConnector."),
    pageSize: s.integer({ minimum: 1, maximum: 1000 }),
    maxPages: s.integer({ minimum: 1, maximum: 1000 }),
  },
  { additionalProperties: false, description: "OpenConnector pagination for this read-only tool." },
);

/** Tool names can coincide with inherited object properties after a database round trip. */
function setting<T>(values: Record<string, T> | undefined, name: string): T | undefined {
  return values && Object.hasOwn(values, name) ? values[name] : undefined;
}

function controlName(schema: JsonSchema, name: string): string {
  const properties = recordOrEmpty(schema.properties);
  while (Object.hasOwn(properties, name) || looseArray(schema.required).includes(name)) name = "_" + name;
  return name;
}

interface McpToolSettings {
  operation: ActionOperationType;
  timeout?: number;
  rule?: CustomMcpPaginationRule;
  pagination?: string;
  confirmation?: string;
}

/** The public action and the executor must use the same operation and local control names. */
export function mcpToolSettings(action: ActionDefinition, options?: McpExecutionOptions): McpToolSettings {
  const operation = setting(options?.toolOperationTypes, action.name) ?? action.operationType;
  const rule = setting(options?.paginationRules, action.name);
  return {
    operation,
    timeout: setting(options?.toolTimeouts, action.name) ?? options?.requestTimeoutMs,
    rule: operation === "read" ? rule : undefined,
    pagination: rule ? controlName(action.inputSchema, "pagination") : undefined,
    confirmation: operation !== "read" ? controlName(action.inputSchema, "confirmOperation") : undefined,
  };
}

/** Keep the synced remote schema intact for validation and reversible risk overrides. */
export function publishedMcpRecord(record: CustomMcpRecord): CustomMcpRecord {
  const actions = record.actions.map((action) => {
    const { operation, confirmation, pagination } = mcpToolSettings(action, record.executionOptions);
    if (!confirmation && !pagination && operation === action.operationType) return action;
    const inputSchema = { ...action.inputSchema };
    const properties = { ...recordOrEmpty(inputSchema.properties) };
    if (confirmation) {
      properties[confirmation] = s.literal(operation, {
        description: `Set to "${operation}" only after explicit user intent. OpenConnector consumes this field locally.`,
      });
      inputSchema.required = [...looseArray(inputSchema.required), confirmation];
    }
    if (pagination && !confirmation) properties[pagination] = paginationControl;
    if ((confirmation || pagination) && typeof inputSchema.maxProperties === "number") inputSchema.maxProperties++;
    if (confirmation || pagination) inputSchema.properties = properties;
    return { ...action, operationType: operation, inputSchema };
  });
  return { ...record, actions };
}
