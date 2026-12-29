import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { containsMcpCredential } from "./response.ts";

function image(value: string) {
  return { type: "image", mimeType: "image/png", data: Buffer.from(value).toString("base64") };
}

it("shares credential matches across decoded bytes, metadata keys and structured values in either order", () => {
  const tokens = ["another-fixture", "fixture-✓-credential"];
  const content = [image("✓")];
  const fields = { structuredContent: { caption: "label: fixture-" }, _meta: { "-credential": true } };
  expect(containsMcpCredential({ ...fields, content }, tokens)).toBe(true);
  expect(containsMcpCredential({ content, ...fields }, tokens)).toBe(true);
  expect(containsMcpCredential({ ...fields, content: [image("public")] }, tokens)).toBe(false);
});

it("does not count MCP framing or the base64 copy of a block as an independent fragment", () => {
  const block = image("public");
  expect(containsMcpCredential({ content: [block] }, ["contentpublic", "datapublic", block.data + "public"])).toBe(
    false,
  );
  expect(containsMcpCredential({ content: [block], _meta: { data: "data" } }, ["datapublic"])).toBe(true);
});

it("keeps matches local to one result and one credential", () => {
  const tokens = ["first-secret", "second-private"];
  const content = [image("secret")];
  expect(containsMcpCredential({ content, structuredContent: { prefix: "second-" } }, tokens)).toBe(false);
  expect(containsMcpCredential({ structuredContent: { prefix: "first-" } }, tokens)).toBe(false);
  expect(containsMcpCredential({ content, structuredContent: { prefix: "first-" } }, tokens)).toBe(true);
  expect(containsMcpCredential({ content }, tokens)).toBe(false);
});
