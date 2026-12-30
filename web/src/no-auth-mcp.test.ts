import type { ProviderDefinition, RuntimeTokenSummary } from "./model";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  editTokenPermissions,
  connectionGrantGroups,
  TokenPermissionEditor,
  tokenPermissionState,
  createRecommendedConnectionGrantDraft,
  emptyPolicyRules,
} from "./access-page";
import { mcpToolChoices, noAuthMcpServices, selectMcpTools } from "./no-auth-mcp";
import { createPolicyEditorDraft } from "./policy";

vi.mock("@embra/i18n/react", () => ({
  useTranslate: () => (key: string) => key,
}));

const options = [{ id: "work", name: "default", service: "github", provider: "GitHub" }];
const mcp: ProviderDefinition = {
  service: "watch",
  displayName: "Watch MCP",
  customMcp: true,
  categories: [],
  authTypes: ["no_auth"],
  auth: [],
  actions: ["list", "update", "remove"].map((name) => ({
    id: `watch.${name}`,
    service: "watch",
    name,
    description: "",
    requiredScopes: [],
    operationType: name === "list" ? "read" : name === "update" ? "write" : "destructive",
    execution: {
      locallyExecutable: true,
      catalogOnly: false,
      requiredAuthTypes: ["no_auth"],
      noAuthRunnable: true,
      needsCredential: false,
    },
  })),
};
const providers = [mcp];
const ids = mcp.actions.map((action) => action.id);
const key: RuntimeTokenSummary = {
  id: "local",
  name: "Local",
  createdAt: "",
  allowedActions: ["github.*"],
  blockedActions: [],
  allowedConnections: ["work"],
  connectionPermissions: [
    {
      connectionId: "work",
      access: "read",
      allowProxy: false,
      toolPolicy: { mode: "selected", allowedActionIds: ["github.search"] },
    },
  ],
  allowedProxies: [],
  allowedTriggers: ["github.on_issue"],
};
function open(token = key) {
  return { ...editTokenPermissions(token, options, providers), connectionOptions: options, providers };
}
function select(allowedActions: string[], targets: string[], checked: boolean, blockedActions: string[] = []) {
  const choices = mcpToolChoices(mcp, { ...emptyPolicyRules(), allowedActions, blockedActions }, false);
  return selectMcpTools(allowedActions, mcp, choices, targets, checked);
}

describe("No-auth MCP grants", () => {
  it("searches credential groups and no-auth services by name and service ID in the same list", () => {
    const watch = { ...mcp, displayName: "Helm Watchdog", service: "helm_watchdog" };
    const connections = [
      ...options,
      { ...options[0], id: "personal", name: "personal" },
      { id: "legacy", service: "custom_mcp", provider: "Custom Remote MCP", name: "helm-watchdog" },
    ];
    const find = (query: string) => connectionGrantGroups(connections, [watch], query);
    expect(find("").map((group) => group.service)).toEqual(["custom_mcp", "github", "helm_watchdog"]);
    expect(find(" HELM ")).toEqual([expect.objectContaining({ service: "custom_mcp" }), watch]);
    expect(find("Helm Watchdog")).toEqual([watch]);
    expect(find("helm_watchdog")).toEqual([watch]);
    expect(find("helm-watchdog")).toContain(watch);
    expect(find("custom-mcp")).toEqual([expect.objectContaining({ service: "custom_mcp" })]);
    expect(find("PERSONAL")).toEqual([expect.objectContaining({ service: "github", options: [connections[1]] })]);
    expect(find("github")).toEqual([expect.objectContaining({ options: connections.slice(0, 2) })]);
    expect(find("unknown")).toEqual([]);
  });

  it("shows registered, synced no-auth services without offering other virtual providers", () => {
    const services = [mcp, { ...mcp, customMcp: false }, { ...mcp, authTypes: ["oauth2"] }, { ...mcp, actions: [] }];
    expect(noAuthMcpServices(services)).toEqual([mcp]);
    const input = open({ ...key, allowedActions: ["github.*", "watch.*"] });
    const markup = renderToStaticMarkup(
      createElement(TokenPermissionEditor, { ...input, onDraftChange: vi.fn(), onConnectionsChange: vi.fn() }),
    );
    expect(markup).toContain('aria-label="Watch MCP"');
    const list = markup.slice(markup.indexOf("connection-grant-groups"), markup.indexOf("token-permission-advanced"));
    expect(list).toContain("GitHub");
    expect(list).toContain("Watch MCP");
    expect(list).toContain("customMcp.noAuthService");
    expect(markup.match(/type="search"/g)).toHaveLength(1);
    expect(markup).not.toContain("<h3>access.policy.tools.noAuthMcp</h3>");
    expect(markup).toContain("access.policy.tools.noAuthMcpWildcard");
    expect(markup).toContain("<code>watch.*</code>");
  });

  it("keeps a searchable tool list for legacy keys without fabricating credential grants", () => {
    const input = open({ ...key, allowedConnections: [], connectionPermissions: [], allowedActions: ["watch.list"] });
    const markup = renderToStaticMarkup(
      createElement(TokenPermissionEditor, { ...input, onDraftChange: vi.fn(), onConnectionsChange: vi.fn() }),
    );
    expect(markup).toContain("access.policy.tools.legacyUnrestricted");
    expect(markup).toContain('type="search"');
    expect(markup).toContain("Watch MCP");
    expect(markup).not.toContain('value="work"');
    expect(tokenPermissionState(input).body.allowedConnections).toEqual([]);
  });

  it("adds current tools to generated rules, reopens and revokes without altering credential grants", () => {
    const input = open();
    expect(tokenPermissionState(input).body.allowedActions).toEqual(["github.*"]);
    input.draft.generatedMcpActions = select([], ids, true);
    const { body, invalid } = tokenPermissionState(input, key);
    expect(invalid).toBe(false);
    expect(body).toEqual({
      allowedActions: ["github.*", ...ids],
      blockedActions: [],
      allowedConnections: ["work"],
      connectionPermissions: key.connectionPermissions,
      allowedTriggers: key.allowedTriggers,
      allowedProxies: [],
    });
    const reopened = open({ ...key, ...body });
    expect(reopened.draft.generatedMcpActions).toEqual(ids);
    reopened.draft.generatedMcpActions = select(ids, ["watch.update"], false);
    expect(tokenPermissionState(reopened).body.allowedActions).toEqual(["github.*", "watch.list", "watch.remove"]);
    reopened.draft.generatedMcpActions = select(ids, ids, false);
    expect(tokenPermissionState(reopened).body.allowedActions).toEqual(key.allowedActions);
  });

  it("pins an edited wildcard and preserves custom rules, stale IDs, blocks and legacy proxy grants", () => {
    const token = {
      ...key,
      allowedActions: ["github.search", "watch.*", "other.*", "watch.retired"],
      blockedActions: ["watch.remove"],
      allowedProxies: ["github"],
      connectionPermissions: [],
    };
    const input = open(token);
    expect(tokenPermissionState(input, token).body).toMatchObject({
      allowedActions: token.allowedActions,
      allowedProxies: ["github"],
      connectionPermissions: [],
    });
    input.draft.rules.allowedActions = select(token.allowedActions, ["watch.update"], false, token.blockedActions);
    expect(tokenPermissionState(input, token).body).toMatchObject({
      allowedActions: ["github.search", "other.*", "watch.retired", "watch.list"],
      blockedActions: ["watch.remove"],
      allowedProxies: ["github"],
      connectionPermissions: [],
    });
    expect(select([], ids, true, ["@operation:destructive"])).toEqual(["watch.list", "watch.update"]);
  });

  it("respects global allow and block rules without silently changing unrelated permissions", () => {
    const draft = open({
      ...key,
      allowedActions: ["@operation:read", "watch.update"],
      blockedActions: ["watch.remove"],
    }).draft;
    expect(mcpToolChoices(mcp, draft.rules, false).map(({ checked, locked }) => [checked, locked])).toEqual([
      [true, true],
      [true, false],
      [false, true],
    ]);
    for (const allowedActions of [[], ["*"]]) {
      const token = { ...key, allowedActions };
      const input = open(token);
      expect(mcpToolChoices(mcp, input.draft.rules, false).every((choice) => choice.checked && choice.locked)).toBe(
        true,
      );
      expect(tokenPermissionState(input, token).body.allowedActions).toEqual(allowedActions);
    }
  });

  it("restricts a tools-only key to no credential connections and refuses to save an empty selection", () => {
    const input = {
      draft: { ...createPolicyEditorDraft(emptyPolicyRules()), generatedMcpActions: ["watch.list"] },
      connections: createRecommendedConnectionGrantDraft([]),
      connectionOptions: options,
      providers,
    };
    const { body, invalid } = tokenPermissionState(input);
    expect(invalid).toBe(false);
    expect(body).toMatchObject({
      allowedActions: ["watch.list"],
      allowedConnections: ["@none"],
      connectionPermissions: [],
      allowedProxies: [],
    });
    const reopened = open({ ...key, ...body });
    expect(reopened.connections).toMatchObject({ mode: "restricted", ids: [] });
    expect(tokenPermissionState(reopened).body).toEqual(body);
    reopened.draft.generatedMcpActions = [];
    expect(tokenPermissionState(reopened).invalid).toBe(true);
    reopened.draft.generatedMcpActions = ["watch.list"];
    reopened.connections = createRecommendedConnectionGrantDraft(options);
    expect(tokenPermissionState(reopened).body).toMatchObject({
      allowedActions: ["github.*", "watch.list"],
      allowedConnections: ["work"],
    });
  });

  it("does not serialize an unrestricted action list after the last visible grant disappears", () => {
    const input = open();
    input.connectionOptions = [];
    expect(tokenPermissionState(input)).toMatchObject({ generatedIssue: "required", invalid: true });
  });

  it("counts generated connection rules towards the action limit", () => {
    const input = open();
    input.draft.generatedMcpActions = Array.from({ length: 127 }, (_, index) => `watch.tool_${index}`);
    expect(tokenPermissionState(input).invalid).toBe(false);
    input.draft.generatedMcpActions.push("watch.extra");
    expect(tokenPermissionState(input)).toMatchObject({ generatedIssue: "too_many", invalid: true });
  });
});
