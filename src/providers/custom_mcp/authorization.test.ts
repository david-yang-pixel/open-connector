import type { ExecutionContext } from "../../core/types.ts";

import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeCredentialValues } from "../../core/credential-fields.ts";
import { crossOriginSafeHeaders } from "../../core/guarded-fetch.ts";
import { provider } from "./definition.ts";
import { credentialValidators, executors } from "./executors.ts";
import { createCustomMcpContext } from "./runtime.ts";

const serverUrl = "https://mcp.example.com/mcp";
const authorizationToken = "fixture-api-key-042";
const signoz = { serverUrl, authorizationToken, authorizationHeaderName: "SIGNOZ-API-KEY" };
const profile = { accountId: "fixture", displayName: "Fixture", grantedScopes: [] };

function mockMcpServer() {
  return vi.fn<typeof fetch>(async (_url, init) => {
    if (!init?.body) return new Response(null, { status: 405 });
    const request = JSON.parse(String(init.body));
    if (request.id === undefined) return new Response(null, { status: 202 });
    let result;
    if (request.method === "initialize") {
      result = {
        protocolVersion: request.params.protocolVersion,
        serverInfo: { name: "fixture", version: "1" },
        capabilities: { tools: {} },
      };
    } else if (request.method === "tools/list") {
      result = { tools: [{ name: "query", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
    } else if (request.method === "tools/call") {
      result = { content: [{ type: "text", text: "ok" }] };
    } else throw new Error(`Unexpected method ${request.method}`);
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });
}

describe("custom MCP authorization headers", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the saved token alone on every SigNoz validation, discovery and tool request", async () => {
    const auth = provider.auth.find((entry) => entry.type === "custom_credential")!;
    expect(auth.fields.filter((field) => field.secret).map((field) => field.key)).toEqual(["authorizationToken"]);
    const values = normalizeCredentialValues({
      fields: auth.fields,
      values: { ...signoz, authorizationHeaderPrefix: "" },
      createError: (message) => new Error(message),
      preserveSecrets: true,
    });
    const fetcher = mockMcpServer();
    vi.stubGlobal("fetch", fetcher);
    const validation = await credentialValidators.customCredential!({ values }, { fetcher });
    expect(validation).toMatchObject({ metadata: { discoveredToolCount: 1 } });
    const context: ExecutionContext = {
      getCredential: async () => ({ authType: "custom_credential", values, profile, metadata: {} }),
      authorizeAction: () => ({ allowed: true }),
    };
    const result = await executors["custom_mcp.call_tool"]!({ toolName: "query" }, context);
    expect(result).toMatchObject({ ok: true, output: { content: [{ type: "text", text: "ok" }] } });
    expect(JSON.stringify([validation, result])).not.toContain(authorizationToken);
    for (const [, init] of fetcher.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("signoz-api-key")).toBe(authorizationToken);
      expect(headers.has("authorization")).toBe(false);
      expect(init?.redirect).toBe("manual");
    }
  });

  it.each([
    [{}, "authorization", `Bearer ${authorizationToken}`],
    [{ authorizationToken: `Bearer ${authorizationToken}` }, "authorization", `Bearer ${authorizationToken}`],
    [{ authorizationHeaderName: "AUTHORIZATION" }, "authorization", `Bearer ${authorizationToken}`],
    [{ authorizationHeaderPrefix: "Token" }, "authorization", `Token ${authorizationToken}`],
    [{ authorizationHeaderPrefix: "none" }, "authorization", authorizationToken],
    [
      { authorizationHeaderName: "X-Key", authorizationHeaderPrefix: "ApiKey" },
      "x-key",
      `ApiKey ${authorizationToken}`,
    ],
    [{ authorizationToken: "" }, "authorization", null],
    [{ authorizationToken: "", authorizationHeaderName: "X-Key" }, "x-key", null],
  ] as const)("applies the configured scheme for %j", async (settings, name, expected) => {
    const fetcher = mockMcpServer();
    await credentialValidators.customCredential!(
      { values: { serverUrl, authorizationToken, ...settings } },
      { fetcher },
    );
    expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get(name)).toBe(expected);
  });

  it("keeps OAuth on Bearer even if client metadata contains custom settings", async () => {
    const fetcher = mockMcpServer();
    await credentialValidators.oauth2!(
      {
        authType: "oauth2",
        accessToken: authorizationToken,
        tokenType: "Bearer",
        profile,
        metadata: { oauthClientConfig: { clientId: "fixture", extra: signoz } },
      },
      { fetcher },
    );
    const headers = new Headers(fetcher.mock.calls[0]![1]?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${authorizationToken}`);
    expect(headers.has("signoz-api-key")).toBe(false);
  });

  it("rejects transport, redirect-safe, routing and invalid names before sending the secret", () => {
    for (const name of [
      ...crossOriginSafeHeaders,
      "X-Request-ID",
      "X_Request_Id",
      "Host",
      "Connection",
      "transfer-encoding",
      "Cookie",
      "Proxy-Authorization",
      "Forwarded",
      "X-Forwarded-Host",
      "Origin",
      "Mcp-Session-Id",
      "mcp-protocol-version",
      "last-event-id",
      "__proto__",
      "X Bad",
      "X:Key",
      "X-Key\r\nOther",
    ]) {
      expect(() => createCustomMcpContext({ ...signoz, authorizationHeaderName: name }, fetch), name).toThrow(
        "authorizationHeaderName",
      );
    }
  });

  it.each<Record<string, string>>([
    { authorizationHeaderPrefix: "Token\r\nX-Injected" },
    { authorizationHeaderPrefix: "two words" },
    { authorizationToken: `${authorizationToken}\r\nInjected: value` },
    { authorizationToken: `\x00${authorizationToken}` },
  ])("rejects unsafe header values without echoing them", async (settings) => {
    const fetcher = mockMcpServer();
    await expect(
      credentialValidators.customCredential!({ values: { ...signoz, ...settings } }, { fetcher }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.not.stringContaining(authorizationToken),
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("guards SDK follow-up requests independently of the SDK redirect policy", async () => {
    const fetcher = mockMcpServer();
    const context = createCustomMcpContext(signoz, fetcher);
    await expect(context.fetcher(new Request("https://mcp.example.com:8443/messages"))).rejects.toThrow("same-origin");
    expect(fetcher).not.toHaveBeenCalled();
    await context.fetcher(serverUrl, { redirect: "follow" });
    expect(fetcher.mock.calls[0]![1]?.redirect).toBe("manual");
  });

  it("follows relative same-origin redirects with the original MCP POST and credential", async () => {
    const fetcher = mockMcpServer();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: "/mcp/" } }));
    await credentialValidators.customCredential!({ values: signoz }, { fetcher });
    const [url, init] = fetcher.mock.calls[1]!;
    expect(String(url)).toBe(serverUrl + "/");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(fetcher.mock.calls[0]![1]?.body);
    expect(new Headers(init?.headers).get("signoz-api-key")).toBe(authorizationToken);
  });

  it("checks the origin again after a same-origin redirect and bounds redirect loops", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.redirect(serverUrl, 307));
    fetcher.mockResolvedValueOnce(Response.redirect(serverUrl + "/", 308));
    fetcher.mockResolvedValueOnce(Response.redirect("https://other.example.com/mcp", 307));
    const context = createCustomMcpContext(signoz, fetcher);
    await expect(context.fetcher(serverUrl)).rejects.toThrow("same-origin");
    expect(fetcher).toHaveBeenCalledTimes(2);
    await expect(context.fetcher(serverUrl)).rejects.toThrow("too many times");
    expect(fetcher.mock.calls.every(([url]) => new URL(String(url)).origin === new URL(serverUrl).origin)).toBe(true);
  });

  it("never follows a credential-bearing redirect to another origin on HTTP or SSE", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.redirect("https://other.example.com/mcp", 307));
    await expect(credentialValidators.customCredential!({ values: signoz }, { fetcher })).rejects.toThrow();
    expect(fetcher.mock.calls.map(([url, init]) => [String(url), init?.method ?? "GET"])).toEqual([
      [serverUrl, "POST"],
      [serverUrl, "GET"],
    ]);
  });

  it("restricts custom headers and prefixes to same-origin fallbacks without changing legacy fallback behavior", async () => {
    const fallbackServerUrls = '["https://fallback.example.com/mcp"]';
    const fetcher = mockMcpServer();
    for (const settings of [signoz, { serverUrl, authorizationToken, authorizationHeaderPrefix: "Token" }]) {
      expect(() => createCustomMcpContext({ ...settings, fallbackServerUrls }, fetcher)).toThrow("fallbackServerUrls");
    }
    expect(() => createCustomMcpContext({ serverUrl, authorizationToken, fallbackServerUrls }, fetcher)).not.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    fetcher
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await credentialValidators.customCredential!(
      { values: { ...signoz, fallbackServerUrls: '["https://mcp.example.com/backup"]' } },
      { fetcher },
    );
    expect(String(fetcher.mock.calls[2]![0])).toBe("https://mcp.example.com/backup");
    for (const [, init] of fetcher.mock.calls)
      expect(new Headers(init?.headers).get("signoz-api-key")).toBe(authorizationToken);
  });
});
