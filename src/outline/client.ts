import type { Config } from "../config.js";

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
        signal: this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(this.timeoutMs)]) : AbortSignal.timeout(this.timeoutMs),
      });

      const retryAfter = retryAfterSeconds(response.headers.get("retry-after"), this.now());
      if (response.status === 429 && attempt < this.maxRetries) {
        const waitMs = retryAfter !== undefined ? retryAfter * 1000 : 1000 * 2 ** attempt;
        if (waitMs <= this.maxRetryDelayMs) {
          await response.body?.cancel();
          await this.sleep(waitMs, this.signal);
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
