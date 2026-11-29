import type { Config } from "../config.js";

export interface Pagination {
  limit: number;
  offset: number;
  total?: number;
  nextPath?: string;
}

export interface OutlineResponse<T> {
  data: T;
  pagination?: Pagination;
}

/** An error response from the Outline API. */
export class OutlineApiError extends Error {
  constructor(
    readonly endpoint: string,
    readonly status: number,
    /** The machine-readable error name from Outline, for example "not_found". */
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "OutlineApiError";
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface OutlineClientOptions {
  fetch?: FetchLike;
  /** Maximum number of retries after HTTP 429. */
  maxRetries?: number;
  /** Upper limit for one wait after HTTP 429, in milliseconds. */
  maxRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Calls the Outline RPC API (`POST /api/<endpoint>`) with the bearer token of one user.
 * One instance serves one MCP request, so no state is shared between users.
 */
export class OutlineClient {
  private readonly fetchImpl: FetchLike;
  private readonly maxRetries: number;
  private readonly maxRetryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly config: Pick<Config, "publicUrl" | "internalUrl">,
    private readonly token: string,
    options: OutlineClientOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.maxRetries = options.maxRetries ?? 2;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 10_000;
    this.sleep = options.sleep ?? defaultSleep;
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

  async post<T>(endpoint: string, body: Record<string, unknown> = {}): Promise<OutlineResponse<T>> {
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
      });

      if (response.status === 429 && attempt < this.maxRetries) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
        if (waitMs <= this.maxRetryDelayMs) {
          await response.body?.cancel();
          await this.sleep(waitMs);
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
        throw new OutlineApiError(endpoint, response.status, code, message);
      }
      if (json === undefined || typeof json !== "object" || json === null) {
        throw new OutlineApiError(endpoint, response.status, "invalid_response", "Outline returned a response that is not JSON");
      }
      return json as OutlineResponse<T>;
    }
  }

  /** Reads all pages of a list endpoint, up to `max` items. */
  async list<T>(endpoint: string, body: Record<string, unknown> = {}, max = 1000): Promise<T[]> {
    const items: T[] = [];
    const limit = 100;
    for (let offset = 0; items.length < max; offset += limit) {
      const page = await this.post<T[]>(endpoint, { ...body, limit, offset });
      items.push(...page.data);
      if (page.data.length < limit) {
        break;
      }
    }
    return items.slice(0, max);
  }
}
