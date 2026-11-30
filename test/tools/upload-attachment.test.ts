import { describe, expect, it } from "vitest";
import { document, ids, workspaceRoutes } from "../fixtures.js";
import { createApp } from "../../src/app.js";
import { authInfo, callTool, fakeOutline, jsonResponse, testConfig, toolDefinition, type Route } from "../helpers.js";

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

function storage(mode: "post" | "put" = "post", uploadUrl = "/api/files.create"): { routes: Record<string, Route>; uploads: Array<{ url: string; headers: Record<string, string>; body: unknown; method: string }> } {
  const uploads: Array<{ url: string; headers: Record<string, string>; body: unknown; method: string }> = [];
  const attachment = { id: "att-1", name: "chart.png", size: 8, contentType: "image/png" };
  const record: Route = (body, call) => {
    uploads.push({ url: call.url, headers: call.headers, body, method: call.method });
    return new Response(null, { status: 204 });
  };
  return {
    uploads,
    routes: {
      "/api/attachments.create": (body: Record<string, any>) =>
        mode === "post"
          ? { mode, uploadUrl, form: { key: "uploads/att-1/chart.png", sig: "signed" }, attachment: { ...attachment, name: body.name, contentType: body.contentType } }
          : { mode, url: "https://bucket.s3.example.com/key?sig=1", headers: { "x-amz-acl": "private" }, attachment: { ...attachment, name: body.name, contentType: body.contentType } },
      "/api/files.create": record,
      "/key": record,
      "/api/attachments.createFromUrl": (body: { url: string }) => ({ id: "att-2", name: body.url.split("/").pop(), size: 1234, contentType: "application/pdf" }),
    },
  };
}

function run(args: Record<string, unknown>, routes: Record<string, Route>) {
  return callTool({ ...workspaceRoutes, "/api/documents.info": () => document(), ...routes }, "upload_attachment", { document: "cOEBRahSNV", ...args });
}

describe("upload_attachment definition", () => {
  it("is a write tool that reaches outside for URLs", async () => {
    const tool = await toolDefinition("upload_attachment");
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(tool.inputSchema.required).toEqual(["document"]);
  });
});

describe("upload_attachment", () => {
  it("uploads base64 data to local storage through the internal URL, without the token, and returns image markdown", async () => {
    const { routes, uploads } = storage();
    const result = await run({ data: png.toString("base64"), name: "chart.png" }, routes);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toBe('Uploaded "chart.png" (8 bytes) to [cOEBRahSNV] 2026-11-28. It is not in the text yet: add this markdown with edit_document:\n![chart.png](/api/attachments.redirect?id=att-1)');
    const create = result.calls.find((call) => call.url.endsWith("/api/attachments.create"))!;
    expect(create.body).toEqual({ name: "chart.png", contentType: "image/png", size: 8, preset: "documentAttachment", documentId: ids.day });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.url).toBe("http://outline:3000/api/files.create");
    expect(uploads[0]!.method).toBe("POST");
    expect(uploads[0]!.headers).not.toHaveProperty("authorization");
  });

  it("uploads with a signed PUT to a storage service", async () => {
    const { routes, uploads } = storage("put");
    const result = await run({ data: png.toString("base64"), name: "notes.pdf" }, routes);
    expect(result.text).toContain("[notes.pdf 8](/api/attachments.redirect?id=att-1)");
    expect(uploads[0]).toMatchObject({ url: "https://bucket.s3.example.com/key?sig=1", method: "PUT" });
    expect(uploads[0]!.headers["x-amz-acl"]).toBe("private");
    expect(uploads[0]!.headers["content-type"]).toBe("application/pdf");
    expect(uploads[0]!.headers).not.toHaveProperty("authorization");
  });

  it("refuses an upload URL that is not HTTPS on another host", async () => {
    const { routes } = storage("post", "http://169.254.169.254/upload");
    const result = await run({ data: png.toString("base64"), name: "a.png" }, routes);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/not HTTPS/);
  });

  it("asks Outline to fetch a URL", async () => {
    const { routes } = storage();
    const result = await run({ url: "https://example.com/report.pdf" }, routes);
    expect(result.text).toContain("[report.pdf 1234](/api/attachments.redirect?id=att-2)");
    expect(result.calls.find((call) => call.url.endsWith("createFromUrl"))!.body).toEqual({ url: "https://example.com/report.pdf", documentId: ids.day });
  });

  it("explains a failed upload", async () => {
    const { routes } = storage();
    const result = await run({ data: png.toString("base64"), name: "a.png" }, { ...routes, "/api/files.create": () => jsonResponse(400, { error: "validation_error", message: "The uploaded file exceeds the declared size" }) });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("The uploaded file exceeds the declared size");
    // The record that attachments.create saved is removed.
    expect(result.calls.find((call) => call.url.endsWith("/api/attachments.delete"))?.body).toEqual({ id: "att-1" });
  });

  it("reports a URL that Outline could not download, and removes the empty attachment", async () => {
    const { routes } = storage();
    const result = await run(
      { url: "https://example.com/missing.pdf" },
      { ...routes, "/api/attachments.createFromUrl": () => ({ id: "att-3", name: "missing.pdf", size: "0", contentType: "application/octet-stream" }), "/api/attachments.delete": () => ({ success: true }) },
    );
    expect(result.isError).toBe(true);
    expect(result.text).toBe('Outline got 0 bytes from "https://example.com/missing.pdf": it could not download it, or the file is empty. Check that the URL is public and points at the file itself, not at a page. Or give the file as data.');
    expect(result.calls.find((call) => call.url.endsWith("/api/attachments.delete"))?.body).toEqual({ id: "att-3" });
  });

  it("keeps brackets and line breaks of the name out of the link text", async () => {
    const { routes } = storage();
    const result = await run({ data: png.toString("base64"), name: "a]b [x]\nc.pdf" }, routes);
    expect(result.text).toContain("[a)b (x) c.pdf 8](/api/attachments.redirect?id=att-1)");
  });

  it.each([
    [{}, "Give name (for a file on your disk), url, or data with name."],
    [{ content_type: "image/png" }, "Give name (for a file on your disk), url, or data with name."],
    [{ url: "https://x.example/a", data: "AAAA" }, "Give url or data, not the two."],
    [{ name: "../a.png" }, 'name "../a.png" must be a file name without a path and without control characters.'],
    [{ name: "a\nb.png" }, 'name "a b.png" must be a file name without a path and without control characters.'],
    [{ url: "ftp://x.example/a" }, 'url "ftp://x.example/a" is not an http or https URL.'],
    [{ url: "https://x.example/a", name: "a.png" }, "name and content_type do not apply to url. Outline takes them from the URL."],
    [{ data: "AAAA" }, 'data needs name, the file name with extension (for example "chart.png").'],
    [{ data: "data:image/png;base64,AAAA", name: "a.png" }, "data is not base64. Give the file content encoded as base64, without a data: prefix."],
  ])("explains %j", async (args, message) => {
    const { routes } = storage();
    const result = await run(args, routes);
    expect(result.isError).toBe(true);
    expect(result.text).toBe(message);
    expect(result.calls.filter((call) => /attachments|files/.test(call.url))).toHaveLength(0);
  });

  it("refuses a file over the size limit before any upload", async () => {
    const { routes, uploads } = storage();
    // The test app reads at most 1 MB; this call needs the request size of the real server.
    const outline = fakeOutline({ "/api/auth.info": () => authInfo, ...workspaceRoutes, "/api/documents.info": () => document(), ...routes });
    const app = createApp({ ...testConfig, maxBodyBytes: 32 * 1024 * 1024 }, { fetch: outline.fetch });
    const result = await callTool({}, "upload_attachment", { document: "cOEBRahSNV", data: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64"), name: "big.bin" }, { app });
    expect(result.text).toMatch(/the limit for data is 10 MB\. For a larger file on your disk, give name without data\./);
    expect(uploads).toHaveLength(0);
  });

  it("refuses an archived document", async () => {
    const { routes } = storage();
    const result = await run({ data: png.toString("base64"), name: "a.png" }, { ...routes, "/api/documents.info": () => document({ archivedAt: "2026-11-01T00:00:00Z" }) });
    expect(result.text).toBe("[cOEBRahSNV] 2026-11-28 is archived. Restore it first.");
  });
});

describe("upload_attachment with an upload ticket", () => {
  const minute = 60_000;

  /** One app and one fake Outline, so that a ticket from a tool call is valid for the upload that follows. */
  function setup(extra: Record<string, Route> = {}, config = testConfig) {
    const { routes, uploads } = storage();
    const clock = { now: 1_000_000 };
    const outline = fakeOutline({ "/api/auth.info": () => authInfo, ...workspaceRoutes, "/api/documents.info": () => document(), ...routes, ...extra });
    const app = createApp(config, { fetch: outline.fetch, now: () => clock.now });
    const ask = (args: Record<string, unknown> = { name: "demo.mp4" }, token = "tok") => callTool({}, "upload_attachment", { document: "cOEBRahSNV", ...args }, { app, token });
    const ticketOf = (text: string) => /x-upload-ticket: ([A-Za-z0-9_-]+)"/.exec(text)![1]!;
    const put = (ticket: string | undefined, body: BodyInit | null = png, headers: Record<string, string> = {}) =>
      app.fetch(
        new Request("https://outline.example.com/mcp", {
          method: "PUT",
          headers: { ...(ticket === undefined ? {} : { "x-upload-ticket": ticket }), ...(body === null ? {} : { "content-length": String((body as Buffer).length) }), ...headers },
          body,
          ...(body === null ? {} : { duplex: "half" }),
        } as RequestInit),
      );
    return { app, outline, uploads, clock, ask, ticketOf, put };
  }

  it("returns a curl command with a ticket, and uploads nothing", async () => {
    const { ask, ticketOf, outline, uploads } = setup();
    const result = await ask();
    expect(result.isError, result.text).toBe(false);
    const ticket = ticketOf(result.text);
    expect(ticket).toHaveLength(43);
    expect(result.text).toBe(
      [
        'Nothing is uploaded yet. To upload "demo.mp4" (video/mp4) to [cOEBRahSNV] 2026-11-28, run this command in a shell, with the path of the file on your disk:',
        `curl -sS -T <path-of-the-file> -H "x-upload-ticket: ${ticket}" "https://outline.example.com/mcp"`,
        "The command prints the markdown to add with edit_document. The ticket works one time, for 10 minutes, for a file of at most 1 MB.",
      ].join("\n"),
    );
    expect(uploads).toHaveLength(0);
    expect(outline.calls.filter((call) => /attachments|files/.test(call.url))).toHaveLength(0);
  });

  it("stores the file that arrives with the ticket, as the user of the ticket, and answers with the markdown", async () => {
    const { ask, ticketOf, put, outline, uploads } = setup();
    const ticket = ticketOf((await ask({ name: "chart.png" }, "user-token")).text);
    const response = await put(ticket);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe('Uploaded "chart.png" (8 bytes) to [cOEBRahSNV] 2026-11-28. It is not in the text yet: add this markdown with edit_document:\n![chart.png](/api/attachments.redirect?id=att-1)\n');
    const create = outline.calls.find((call) => call.url.endsWith("/api/attachments.create"))!;
    expect(create.headers.authorization).toBe("Bearer user-token");
    expect(create.body).toEqual({ name: "chart.png", contentType: "image/png", size: 8, preset: "documentAttachment", documentId: ids.day });
    expect(uploads).toHaveLength(1);
  });

  it("uses the given content type", async () => {
    const { ask, ticketOf, put, outline } = setup();
    const ticket = ticketOf((await ask({ name: "clip.bin", content_type: "video/webm" })).text);
    expect((await put(ticket)).status).toBe(200);
    expect((outline.calls.find((call) => call.url.endsWith("/api/attachments.create"))!.body as { contentType: string }).contentType).toBe("video/webm");
  });

  it("accepts a ticket one time only", async () => {
    const { ask, ticketOf, put, uploads } = setup();
    const ticket = ticketOf((await ask()).text);
    expect((await put(ticket)).status).toBe(200);
    const second = await put(ticket);
    expect(second.status).toBe(401);
    expect(await second.text()).toBe("Upload refused: the upload ticket is missing, not valid, already used, or expired. Call upload_attachment again to get a new command.\n");
    expect(uploads).toHaveLength(1);
  });

  it("refuses a ticket after 10 minutes", async () => {
    const { ask, ticketOf, put, clock, uploads } = setup();
    const ticket = ticketOf((await ask()).text);
    clock.now += 10 * minute;
    expect((await put(ticket)).status).toBe(401);
    expect(uploads).toHaveLength(0);
  });

  it.each([undefined, "", "not-a-ticket"])("refuses the ticket %j without a call to Outline", async (ticket) => {
    const { put, outline } = setup();
    expect((await put(ticket)).status).toBe(401);
    expect(outline.calls).toHaveLength(0);
  });

  it("does not accept the access token in place of a ticket", async () => {
    const { put, outline } = setup();
    expect((await put(undefined, png, { authorization: "Bearer tok" })).status).toBe(401);
    expect(outline.calls).toHaveLength(0);
  });

  it("refuses a file over the limit before it reads the file, and keeps the ticket", async () => {
    const { ask, ticketOf, put, uploads } = setup({}, { ...testConfig, maxUploadBytes: 4 });
    const ticket = ticketOf((await ask()).text);
    const refused = await put(ticket);
    expect(refused.status).toBe(413);
    expect(await refused.text()).toContain("the limit is 0 MB");
    expect(uploads).toHaveLength(0);
    expect((await put(ticket, png.subarray(0, 4))).status).toBe(200);
  });

  it("refuses an empty file and a request without a length, and keeps the ticket", async () => {
    const { ask, ticketOf, put } = setup();
    const ticket = ticketOf((await ask()).text);
    expect((await put(ticket, null, { "content-length": "0" })).status).toBe(400);
    expect((await put(ticket, null)).status).toBe(411);
    expect((await put(ticket)).status).toBe(200);
  });

  it("refuses a file that is shorter than its declared length", async () => {
    const { ask, ticketOf, put, uploads } = setup();
    const ticket = ticketOf((await ask()).text);
    const response = await put(ticket, png, { "content-length": "100" });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Upload failed: the file did not arrive completely. Call upload_attachment again to get a new command.\n");
    expect(uploads).toHaveLength(0);
  });

  it("reports an error of Outline, and removes the attachment record", async () => {
    const { ask, ticketOf, put, outline } = setup({
      "/api/files.create": () => jsonResponse(400, { error: "validation_error", message: "The uploaded file exceeds the declared size" }),
      "/api/attachments.delete": () => ({ success: true }),
    });
    const response = await put(ticketOf((await ask()).text));
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Upload failed: Outline API error on upload (HTTP 400, http_400): The uploaded file exceeds the declared size Call upload_attachment again");
    expect(outline.calls.find((call) => call.url.endsWith("/api/attachments.delete"))?.body).toEqual({ id: "att-1" });
  });

  it("reports an access token that expired after the ticket was issued", async () => {
    const { ask, ticketOf, put } = setup({ "/api/attachments.create": () => jsonResponse(401, { error: "authentication_required", message: "expired" }) });
    const response = await put(ticketOf((await ask()).text));
    expect(response.status).toBe(401);
    expect(await response.text()).toContain("Outline rejected the access token.");
  });

  it("refuses a browser request from another origin", async () => {
    const { ask, ticketOf, put, uploads } = setup();
    const ticket = ticketOf((await ask()).text);
    expect((await put(ticket, png, { origin: "https://evil.example" })).status).toBe(403);
    expect(uploads).toHaveLength(0);
  });

  it("limits the tickets of one user that are not used", async () => {
    const { ask, clock } = setup();
    for (let i = 0; i < 20; i++) {
      expect((await ask()).isError).toBe(false);
    }
    const refused = await ask();
    expect(refused.isError).toBe(true);
    expect(refused.text).toBe("You have too many upload tickets that are not used. Use them, or wait until they expire.");
    clock.now += 10 * minute;
    expect((await ask()).isError).toBe(false);
  });

  it("refuses an archived document before it issues a ticket", async () => {
    const { ask } = setup({ "/api/documents.info": () => document({ deletedAt: "2026-11-01T00:00:00Z" }) });
    expect((await ask()).text).toBe("[cOEBRahSNV] 2026-11-28 is in the trash. Restore it first.");
  });
});
