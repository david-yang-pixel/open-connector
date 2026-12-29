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

it.each(["base64", "base64url"] as const)("checks %s in ordinary text, JSON and metadata", (encoding) => {
  const token = "sample>?-fixture+42";
  const encoded = Buffer.from(token).toString(encoding);
  const text = (value: string) => ({ type: "text", text: value });
  const media = image("public");
  const content = [media, text(encoded)];
  expect(containsMcpCredential({ content, structuredContent: { caption: "ok" } }, [token])).toBe(true);
  expect(containsMcpCredential({ content: [text(JSON.stringify({ value: encoded }))] }, [token])).toBe(true);
  expect(containsMcpCredential({ _meta: { nested: [encoded] } }, [token])).toBe(true);
  expect(containsMcpCredential({ content: [text(encoded.slice(0, 7)), media, text(encoded.slice(7))] }, [token])).toBe(
    true,
  );
  expect(containsMcpCredential({ content: [text("Basic " + encoded)] }, [token])).toBe(true);
  expect(containsMcpCredential({ content }, ["other-fixture"])).toBe(false);
});

it("checks wrapped base64 payloads and independently encoded blocks before forwarding", () => {
  const token = "fixture-encoded-text";
  const encoded = Buffer.from("credential: " + token + "\n").toString("base64");
  const text = (value: string) => ({ type: "text", text: value });
  const wrapped = encoded.slice(0, 12) + "\r\n" + encoded.slice(12);
  expect(containsMcpCredential({ content: [text(wrapped)] }, [token])).toBe(true);
  const pieces = [token.slice(0, 10), token.slice(10)].map((part) => text(Buffer.from(part).toString("base64")));
  expect(containsMcpCredential({ content: pieces }, [token])).toBe(true);
  expect(containsMcpCredential({ content: [pieces[0]], structuredContent: { part: token.slice(10) } }, [token])).toBe(
    true,
  );
  expect(containsMcpCredential({ content: [text("report 42"), image("ok"), text("aGk=")] }, [token])).toBe(false);
});

it.each([123456789, 0, true, false, null])("checks the JSON representation of the scalar %j", (value) => {
  const token = JSON.stringify(value);
  expect(containsMcpCredential({ _meta: { nested: [value] } }, [token])).toBe(true);
  expect(containsMcpCredential({ structuredContent: { value } }, ["unrelated-fixture"])).toBe(false);
});

it("compares scalar values exactly and keeps string fragment checks intact", () => {
  expect(containsMcpCredential({ id: 123456789, count: 0 }, ["3456", "0123456789"])).toBe(false);
  expect(containsMcpCredential({ missing: undefined }, ["undefined"])).toBe(false);
  expect(containsMcpCredential({ items: ["fixture-", 42, false, null, "secret"] }, ["fixture-secret"])).toBe(true);
});

it.each([
  ["text/plain; charset=utf-16le", false, false],
  ['text/csv; header=present; CHARSET="UTF-16BE"', true, false],
  ["application/octet-stream", false, true],
  ["text/plain; charset=utf-16", true, true],
] as const)("checks declared and BOM text in %s without rewriting the attachment", (mimeType, bigEndian, bom) => {
  const token = "fixture-report-✓";
  const bytes = Buffer.from((bom ? "\uFEFF" : "") + "report: " + token + "\n", "utf16le");
  const blob = (bigEndian ? bytes.swap16() : bytes).toString("base64");
  const resource = { uri: "urn:fixture:report", blob, mimeType };
  const content = [{ type: "resource", resource }];
  expect(containsMcpCredential({ content }, [token])).toBe(true);
  expect(containsMcpCredential({ content }, ["other-fixture"])).toBe(false);
  expect(resource.blob).toBe(blob);
});

it("respects the charset of inline data and keeps the byte check for unknown charsets", () => {
  const token = "fixture-attachment-42";
  const blob = Buffer.from(token, "utf16le").toString("base64");
  const link = { type: "resource_link", name: "report", uri: "data:text/plain;charset=utf-16le;base64," + blob };
  expect(containsMcpCredential({ content: [link] }, [token])).toBe(true);
  const attachment = { ...image(token), mimeType: "image/png; charset=unknown-fixture" };
  expect(containsMcpCredential({ content: [attachment] }, [token])).toBe(true);
  expect(containsMcpCredential({ content: [attachment] }, ["other-fixture"])).toBe(false);
});

it("keeps matches local to one result and one credential", () => {
  const tokens = ["first-secret", "second-private"];
  const content = [image("secret")];
  expect(containsMcpCredential({ content, structuredContent: { prefix: "second-" } }, tokens)).toBe(false);
  expect(containsMcpCredential({ structuredContent: { prefix: "first-" } }, tokens)).toBe(false);
  expect(containsMcpCredential({ content, structuredContent: { prefix: "first-" } }, tokens)).toBe(true);
  expect(containsMcpCredential({ content }, tokens)).toBe(false);
});
