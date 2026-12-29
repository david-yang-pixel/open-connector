import type { CustomMcpRecord, McpExecutionOptions } from "../../src/custom-mcp/definition";

/** Build a reviewable draft for a matching endpoint. Never copy credentials or grant access. */
export function bridgeExecutionOptions(
  record: CustomMcpRecord,
  values: Record<string, string>,
): McpExecutionOptions | undefined {
  if (!values.serverUrl || new URL(values.serverUrl).href !== record.endpoint) return undefined;
  const names = new Set(record.actions.map((action) => action.name));
  const options: McpExecutionOptions = {};
  for (const key of ["requestTimeoutMs", "inlineResultMaxBytes"] as const) {
    if (values[key]) options[key] = Number(values[key]);
  }
  for (const key of ["toolTimeouts", "toolOperationTypes", "paginationRules"] as const) {
    if (!values[key]) continue;
    const map = JSON.parse(values[key]);
    const entries = Object.entries(map).filter(([name]) => names.has(name));
    if (entries.length) Object.assign(options, { [key]: Object.fromEntries(entries) });
  }
  return options;
}
