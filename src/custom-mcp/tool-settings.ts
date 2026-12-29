import type { ActionDefinition, ActionOperationType, JsonSchema } from "../core/types.ts";
import type { CustomMcpRecord, McpExecutionOptions } from "./definition.ts";
import type { CustomMcpPaginationRule } from "./pagination.ts";

import { dereference, initialBaseURI } from "@cfworker/json-schema";
import { looseArray, optionalRecord, optionalString } from "../core/cast.ts";
import { jsonSchema as s, readSchemaProperties, readSchemaRequired } from "../core/json-schema.ts";
import { paginationPositionField } from "./pagination.ts";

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

/**
 * Project the remote fields for discovery. Whole-object constraints (including closed
 * branches) apply to the stripped arguments in the executor, never to local controls.
 */
function controlSchema(remote: JsonSchema): JsonSchema {
  const properties = new Map<string, JsonSchema>();
  const required = new Set<string>();
  let references: ReturnType<typeof dereference> | undefined;
  const alternatives = new Set<JsonSchema>();
  function visit(pending: Set<JsonSchema>, conditional: boolean): void {
    for (const schema of pending) {
      // Alternatives reserve names, but only the original schema can decide which
      // branch's types and required fields apply to the remote request.
      for (const [key, field] of Object.entries(readSchemaProperties(schema))) {
        if (!properties.has(key)) properties.set(key, conditional ? {} : field);
      }
      for (const key of readSchemaRequired(schema)) {
        if (!conditional) required.add(key);
        else if (!properties.has(key)) properties.set(key, {});
      }
      for (const branch of looseArray(schema.allOf)) {
        const member = optionalRecord(branch);
        if (member) pending.add(member);
      }
      for (const branch of [
        ...looseArray(schema.anyOf),
        ...looseArray(schema.oneOf),
        schema.if,
        schema.then,
        schema.else,
      ]) {
        const member = optionalRecord(branch);
        if (member) alternatives.add(member);
      }
      if (typeof schema.$ref === "string" && schema.$ref.startsWith("#")) {
        references ??= dereference(remote);
        const base = new URL(optionalString(remote.$id) ?? optionalString(remote.id) ?? "", initialBaseURI);
        const target = optionalRecord(references[new URL(schema.$ref, base).href]);
        if (target) pending.add(target);
      }
    }
  }
  visit(new Set([remote]), false);
  visit(alternatives, true);
  const schema: JsonSchema = { type: "object", properties: Object.fromEntries(properties) };
  if (required.size) schema.required = [...required];
  for (const key of ["$schema", "$id", "$defs", "definitions", "title", "description"]) {
    if (Object.hasOwn(remote, key)) schema[key] = remote[key];
  }
  if (!remote.patternProperties && remote.additionalProperties !== undefined)
    schema.additionalProperties = remote.additionalProperties;
  return schema;
}

function controlName(schema: JsonSchema, name: string): string {
  const properties = readSchemaProperties(schema);
  const required = readSchemaRequired(schema);
  while (Object.hasOwn(properties, name) || required.includes(name)) name = "_" + name;
  return name;
}

interface McpToolSettings {
  operation: ActionOperationType;
  inputSchema: JsonSchema;
  timeout?: number;
  rule?: CustomMcpPaginationRule;
  pagination?: string;
  confirmation?: string;
}

/** The public action and the executor must use the same operation and local control names. */
export function mcpToolSettings(action: ActionDefinition, options?: McpExecutionOptions): McpToolSettings {
  const operation = setting(options?.toolOperationTypes, action.name) ?? action.operationType;
  const rule = setting(options?.paginationRules, action.name);
  const inputSchema = rule || operation !== "read" ? controlSchema(action.inputSchema) : action.inputSchema;
  return {
    operation,
    inputSchema,
    timeout: setting(options?.toolTimeouts, action.name) ?? options?.requestTimeoutMs,
    rule: operation === "read" ? rule : undefined,
    pagination: rule ? controlName(inputSchema, "pagination") : undefined,
    confirmation: operation !== "read" ? controlName(inputSchema, "confirmOperation") : undefined,
  };
}

/** Keep the synced remote schema intact for validation and reversible risk overrides. */
export function publishedMcpRecord(record: CustomMcpRecord): CustomMcpRecord {
  const actions = record.actions.map((action) => {
    const { operation, confirmation, pagination, rule, inputSchema } = mcpToolSettings(action, record.executionOptions);
    if (!confirmation && !pagination)
      return operation === action.operationType ? action : { ...action, operationType: operation };
    const properties = readSchemaProperties(inputSchema);
    if (confirmation) {
      properties[confirmation] = s.literal(operation, {
        description: `Set to "${operation}" only after explicit user intent. OpenConnector consumes this field locally.`,
      });
      inputSchema.required = [...readSchemaRequired(inputSchema), confirmation];
    }
    if (pagination && rule) {
      properties[pagination] = paginationControl;
      // The adapter can supply these fields. The original remote schema still requires
      // them on the generated request, including when a cursor or page size is missing.
      const position = paginationPositionField(rule);
      const required = readSchemaRequired(inputSchema).filter(
        (key) => key !== position && key !== rule.requestLimitField,
      );
      if (required.length) inputSchema.required = required;
      else delete inputSchema.required;
    }
    return { ...action, operationType: operation, inputSchema };
  });
  return { ...record, actions };
}
