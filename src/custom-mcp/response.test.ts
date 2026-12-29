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

it.each([
  "https://files.example/report?ref=fixture+uri%2B%2Fkey",
  "https://files.example/report?ref=fixture+&ref=uri%2B%2Fkey",
  "https://files.example/fixture%20/uri%2B%2Fkey",
  "https://files.example/bad%xx/fixture%20uri%2B%2Fkey#%zz",
  "https://files.example/report#fixture%20uri%2B%2Fkey",
  "urn:report:fixture%20uri%2B%2Fkey",
])("checks resource components without changing the URI %s", (uri) => {
  const block = { type: "resource_link", uri, name: "report" };
  expect(containsMcpCredential({ content: [block] }, ["fixture uri+/key"])).toBe(true);
  expect(containsMcpCredential({ content: [block] }, ["different fixture"])).toBe(false);
  expect(block.uri).toBe(uri);
});

it("does not decode a literal plus in a resource path as a space", () => {
  const content = [{ type: "resource", resource: { uri: "https://files.example/fixture+path%2Fkey", text: "ok" } }];
  expect(containsMcpCredential({ content }, ["fixture path/key"])).toBe(false);
  expect(containsMcpCredential({ content }, ["fixture+path/key"])).toBe(true);
});

it("keeps matches local to one result and one credential", () => {
  const tokens = ["first-secret", "second-private"];
  const content = [image("secret")];
  expect(containsMcpCredential({ content, structuredContent: { prefix: "second-" } }, tokens)).toBe(false);
  expect(containsMcpCredential({ structuredContent: { prefix: "first-" } }, tokens)).toBe(false);
  expect(containsMcpCredential({ content, structuredContent: { prefix: "first-" } }, tokens)).toBe(true);
  expect(containsMcpCredential({ content }, tokens)).toBe(false);
});
