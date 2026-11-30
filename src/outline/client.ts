import type { Config } from "../config.js";

/** Time limit for the upload of a file to the storage. */
const UPLOAD_TIMEOUT_MS = 120_000;
/** Time limit for the removal of an attachment record after a failed upload. */
const CLEANUP_TIMEOUT_MS = 5_000;

export interface Pagination {
  limit: number;
  offset: number;
  total?: number;
  nextPath?: string;
}

/** What the user may do with one object of a response. A value is true, false, or a list of the memberships that grant it. */
export interface Policy {
  id: string;
  abilities: Record<string, boolean | string[]>;
}

export interface OutlineResponse<T> {
  data: T;
  pagination?: Pagination;
  policies?: Policy[];
}

/** An error response from the Outline API. */
export class OutlineApiError extends Error {
  constructor(
    readonly endpoint: string,
    readonly status: number,
    /** The machine-readable error name from Outline, for example "not_found". */
    readonly code: string,
    message: string,
    /** The value of the Retry-After header in seconds, when Outline sent one. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "OutlineApiError";
  }
}

/** A downloaded file has a type that the caller does not accept. */
export class UnsupportedTypeError extends Error {
  constructor(readonly mimeType: string) {
    super(`the file has the type ${mimeType}`);
    this.name = "UnsupportedTypeError";
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface OutlineClientOptions {
  fetch?: FetchLike;
  /** Maximum number of retries after HTTP 429. */
  maxRetries?: number;
  /** Upper limit for one wait after HTTP 429, in milliseconds. */
  maxRetryDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Time limit for one HTTP call, in milliseconds. */
  timeoutMs?: number;
  /** Aborts all calls, for example when the MCP client disconnects. */
  signal?: AbortSignal;
  /** Called when Outline answers 401, so that a cached token check can be removed. */
  onUnauthorized?: () => void;
  now?: () => number;
}

/**
 * Reads a Retry-After header (RFC 9110 section 10.2.3): a number of seconds or an HTTP date.
 * @returns the delay in seconds, or undefined when the header is missing or invalid.
 */
export function retryAfterSeconds(header: string | null, now: number = Date.now()): number | undefined {
  if (header === null || header.trim() === "") {
    return undefined;
  }
  if (/^\s*\d+\s*$/.test(header)) {
    return Number(header);
  }
  // An HTTP date contains the names of the day and the month. Date.parse alone also accepts strings such as "-5".
  const date = /[A-Za-z]{3}/.test(header) ? Date.parse(header) : Number.NaN;
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - now) / 1000));
}

/** Waits, and rejects with the abort reason when the signal aborts during the wait. */
export const abortableSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Calls the Outline RPC API (`POST /api/<endpoint>`) with the bearer token of one user.
 * One instance serves one MCP request, so no state is shared between users.
 */
export class OutlineClient {
  private readonly fetchImpl: FetchLike;
  private readonly maxRetries: number;
  private readonly maxRetryDelayMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly signal?: AbortSignal;
  private readonly onUnauthorized?: () => void;
  private readonly now: () => number;

  constructor(
    private readonly config: Pick<Config, "publicUrl" | "internalUrl">,
    private readonly token: string,
    options: OutlineClientOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.maxRetries = options.maxRetries ?? 2;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 10_000;
    this.sleep = options.sleep ?? abortableSleep;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.signal = options.signal;
    this.onUnauthorized = options.onUnauthorized;
    this.now = options.now ?? Date.now;
  }

  /** Headers that make Outline treat an internal HTTP call as a call to its public HTTPS origin. */
  static forwardingHeaders(config: Pick<Config, "publicUrl" | "internalUrl">): Record<string, string> {
    if (config.internalUrl === config.publicUrl) {
      return {};
    }
    const publicUrl = new URL(config.publicUrl);
    return {
      "x-forwarded-proto": publicUrl.protocol.replace(":", ""),
      "x-forwarded-host": publicUrl.host,
    };
  }

  /** @param signal replaces the signal of this client for this call, for example for a cleanup after the client disconnected. */
  async post<T>(endpoint: string, body: Record<string, unknown> = {}, signal?: AbortSignal): Promise<OutlineResponse<T>> {
    const url = `${this.config.internalUrl}/api/${endpoint}`;
    for (let attempt = 0; ; attempt++) {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
          accept: "application/json",
          ...OutlineClient.forwardingHeaders(this.config),
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: signal ?? this.requestSignal(),
      });

      const retryAfter = retryAfterSeconds(response.headers.get("retry-after"), this.now());
      if (response.status === 429 && attempt < this.maxRetries) {
        const waitMs = retryAfter !== undefined ? retryAfter * 1000 : 1000 * 2 ** attempt;
        if (waitMs <= this.maxRetryDelayMs) {
          await response.body?.cancel();
          await this.sleep(waitMs, signal ?? this.signal);
          continue;
        }
      }

      const text = await response.text();
      let json: unknown;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }

      if (!response.ok) {
        const payload = (json ?? {}) as { error?: unknown; message?: unknown };
        const code = typeof payload.error === "string" ? payload.error : `http_${response.status}`;
        const message = typeof payload.message === "string" ? payload.message : `Outline returned HTTP ${response.status}`;
        if (response.status === 401) {
          this.onUnauthorized?.();
        }
        throw new OutlineApiError(endpoint, response.status, code, message, retryAfter);
      }
      if (json === undefined || typeof json !== "object" || json === null) {
        throw new OutlineApiError(endpoint, response.status, "invalid_response", "Outline returned a response that is not JSON");
      }
      return json as OutlineResponse<T>;
    }
  }

  private requestSignal(timeoutMs = this.timeoutMs): AbortSignal {
    return this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  }

  /**
   * Downloads an attachment that is stored in Outline.
   *
   * Outline answers `attachments.redirect` with a redirect to a signed URL: on its own origin for local
   * storage, or on the storage service. The access token is sent to `attachments.redirect` only, never
   * to a redirect target. A target on the Outline origin is fetched through the internal URL only while the
   * chain has not left Outline: a storage service cannot send this server to the internal network.
   *
   * @param allowedTypes when given, a file of another type is refused before its body is read.
   * @throws OutlineApiError when Outline or the storage refuses, UnsupportedTypeError for a refused type,
   *   and Error when the file is larger than `maxBytes`.
   */
  async download(attachmentId: string, maxBytes: number, allowedTypes?: ReadonlySet<string>): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const endpoint = "attachments.redirect";
    let current = new URL(`/api/${endpoint}`, this.config.publicUrl);
    let onOutline = true;
    let response = await this.fetchImpl(`${this.config.internalUrl}/api/${endpoint}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        ...OutlineClient.forwardingHeaders(this.config),
      },
      body: JSON.stringify({ id: attachmentId }),
      redirect: "manual",
      signal: this.requestSignal(),
    });
    // Only this first response carries the result of the token check.
    if (response.status === 401) {
      this.onUnauthorized?.();
    }

    for (let hop = 0; hop < 3 && REDIRECT_STATUSES.has(response.status); hop++) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      let target: URL;
      try {
        target = new URL(location ?? "", current);
      } catch {
        throw new OutlineApiError(endpoint, response.status, "invalid_response", "The attachment download sent a malformed redirect");
      }
      if (!location) {
        throw new OutlineApiError(endpoint, response.status, "invalid_response", "The attachment download sent a redirect without a location");
      }
      if (onOutline && target.origin === this.config.publicUrl) {
        // Local storage. Use the internal URL, as for all calls to Outline.
        response = await this.fetchImpl(`${this.config.internalUrl}${target.pathname}${target.search}`, {
          method: "GET",
          headers: OutlineClient.forwardingHeaders(this.config),
          redirect: "manual",
          signal: this.requestSignal(),
        });
      } else if (target.protocol === "https:") {
        onOutline = false;
        response = await this.fetchImpl(target.href, { method: "GET", redirect: "manual", signal: this.requestSignal() });
      } else {
        throw new OutlineApiError(endpoint, response.status, "invalid_response", "The attachment download sent a redirect to a URL that is not HTTPS");
      }
      current = target;
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new OutlineApiError(endpoint, response.status, `http_${response.status}`, `The attachment download answered HTTP ${response.status}`);
    }
    const mimeType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
    if (allowedTypes && !allowedTypes.has(mimeType)) {
      await response.body?.cancel();
      throw new UnsupportedTypeError(mimeType);
    }
    const tooLarge = () => new Error(`the file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB`);
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw tooLarge();
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw tooLarge();
        }
        chunks.push(value);
      }
    }
    const bytes = new Uint8Array(size);
    let position = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, position);
      position += chunk.byteLength;
    }
    return { bytes, mimeType };
  }

  /**
   * Calls one tool of the MCP server that is built into Outline (`/mcp`), with the same token.
   * Used where that server has something that the REST API lacks, such as Outline's own markdown of a template.
   *
   * @returns the text blocks of the result, and whether the tool reported an error.
   * @throws OutlineApiError when the endpoint is not available or does not answer with a tool result.
   */
  async callBuiltinTool(name: string, args: Record<string, unknown>): Promise<{ texts: string[]; isError: boolean }> {
    const endpoint = `mcp:${name}`;
    const response = await this.fetchImpl(`${this.config.internalUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...OutlineClient.forwardingHeaders(this.config),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      redirect: "manual",
      signal: this.requestSignal(),
    });
    const body = await response.text();
    if (!response.ok) {
      throw new OutlineApiError(endpoint, response.status, `http_${response.status}`, `The built-in MCP server answered HTTP ${response.status}`);
    }
    // The answer is JSON, or a server-sent event stream whose last data line is the JSON message.
    const json = (response.headers.get("content-type") ?? "").includes("text/event-stream")
      ? body
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .filter(Boolean)
          .at(-1)
      : body;
    let message: { result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean }; error?: { message?: string } };
    try {
      message = JSON.parse(json ?? "");
    } catch {
      throw new OutlineApiError(endpoint, response.status, "invalid_response", "The built-in MCP server answered with something that is not JSON");
    }
    if (!message.result) {
      throw new OutlineApiError(endpoint, response.status, "invalid_response", message.error?.message ?? "The built-in MCP server answered without a result");
    }
    const texts = (message.result.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "");
    return { texts, isError: message.result.isError === true };
  }

  /**
   * Uploads a file as an attachment of a document: `attachments.create`, then the upload that it describes.
   *
   * Outline answers with a signed upload: a multipart POST (to its own `/api/files.create` for local storage,
   * or to the storage service), or a PUT to a signed URL. The signature authorizes the upload, so the access
   * token is sent to `attachments.create` only. An upload to the Outline origin goes through the internal URL.
   *
   * @throws OutlineApiError when Outline or the storage refuses.
   */
  async uploadAttachment(file: { name: string; contentType: string; bytes: Uint8Array; documentId?: string }): Promise<{ id: string; name: string; size: number; contentType: string }> {
    const endpoint = "attachments.create";
    type Upload =
      | { mode: "post"; uploadUrl: string; form: Record<string, string>; attachment: { id: string; name: string; size: number; contentType: string } }
      | { mode: "put"; url: string; headers?: Record<string, string>; attachment: { id: string; name: string; size: number; contentType: string } };
    const upload = (
      await this.post<Upload>(endpoint, {
        name: file.name,
        contentType: file.contentType,
        size: file.bytes.byteLength,
        preset: "documentAttachment",
        ...(file.documentId ? { documentId: file.documentId } : {}),
      })
    ).data;

    const target = new URL(upload.mode === "post" ? upload.uploadUrl : upload.url, this.config.publicUrl);
    const onOutline = target.origin === this.config.publicUrl;
    if (!onOutline && target.protocol !== "https:") {
      throw new OutlineApiError(endpoint, 200, "invalid_response", "Outline named an upload URL that is not HTTPS");
    }
    const address = onOutline ? `${this.config.internalUrl}${target.pathname}${target.search}` : target.href;
    const headers = onOutline ? OutlineClient.forwardingHeaders(this.config) : {};
    const bytes = new Uint8Array(file.bytes);
    // A large file on a slow link can take longer than an API call.
    const signal = this.requestSignal(Math.max(this.timeoutMs, UPLOAD_TIMEOUT_MS));

    try {
      let response: Response;
      if (upload.mode === "post") {
        const form = new FormData();
        for (const [key, value] of Object.entries(upload.form)) {
          form.append(key, value);
        }
        // The file is the last field: S3 ignores fields after it.
        form.append("file", new Blob([bytes], { type: file.contentType }), file.name);
        response = await this.fetchImpl(address, { method: "POST", headers, body: form, redirect: "manual", signal });
      } else {
        response = await this.fetchImpl(address, {
          method: "PUT",
          headers: { ...headers, ...(upload.headers ?? {}), "content-type": file.contentType },
          body: bytes,
          redirect: "manual",
          signal,
        });
      }
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        let message = `The upload answered HTTP ${response.status}`;
        try {
          message = (JSON.parse(text) as { message?: string }).message ?? message;
        } catch {
          // Not JSON, for example an XML error of the storage service.
        }
        throw new OutlineApiError("upload", response.status, `http_${response.status}`, message);
      }
      await response.body?.cancel();
    } catch (error) {
      // attachments.create already saved the attachment record. Remove it, so that no unused record stays.
      // The signal of this client is not used: it is already aborted when the cause is a client that disconnected.
      await this.post("attachments.delete", { id: upload.attachment.id }, AbortSignal.timeout(CLEANUP_TIMEOUT_MS)).catch(() => undefined);
      throw error;
    }
    return { ...upload.attachment, size: file.bytes.byteLength };
  }

  /** Reads all pages of a list endpoint, up to `max` items. */
  async list<T>(endpoint: string, body: Record<string, unknown> = {}, max = 1000): Promise<T[]> {
    const items: T[] = [];
    while (items.length < max) {
      const limit = Math.min(100, max - items.length);
      const offset = items.length;
      const page = await this.post<T[]>(endpoint, { ...body, limit, offset });
      items.push(...page.data);
      const total = page.pagination?.total;
      if (page.data.length < limit || (total !== undefined && items.length >= total)) {
        break;
      }
    }
    return items.slice(0, max);
  }
}
