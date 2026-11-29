import { createHash } from "node:crypto";
import type { Config } from "./config.js";
import { OutlineApiError, OutlineClient, type FetchLike } from "./outline/client.js";

export interface AuthUser {
  id: string;
  name: string;
  role?: string;
  teamId?: string;
  teamName?: string;
  /** False when a workspace admin turned off external MCP clients (team preference "mcp"). */
  mcpAllowed: boolean;
  /** The workspace guidance for MCP clients that the admins wrote, if any. */
  guidance?: string;
}

interface AuthInfoResponse {
  user: { id: string; name: string; role?: string };
  team?: { id: string; name: string; preferences?: Record<string, unknown> | null; guidanceMCP?: string | null };
}

interface CacheEntry {
  user: AuthUser;
  expiresAt: number;
}

export interface AuthenticatorOptions {
  fetch?: FetchLike;
  /** How long a successful check is reused, in milliseconds. */
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/** Reads the token from an `Authorization: Bearer <token>` header. */
export function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  const match = header ? /^Bearer +([^\s]+)\s*$/i.exec(header) : null;
  return match?.[1];
}

/** The 401 challenge that tells an MCP client where the OAuth metadata is (RFC 9728 section 5.1). */
export function bearerChallenge(config: Pick<Config, "publicUrl">, path: string, error?: "invalid_token"): string {
  const base = `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource${path}", scope="read write"`;
  // RFC 6750 section 3.1: name the error only when the request carried a token.
  return error ? `${base}, error="${error}"` : base;
}

/**
 * Checks a bearer token with Outline (`auth.info`). Outline is the only authority:
 * this server stores no credentials and accepts exactly the tokens that Outline accepts.
 * A successful check is cached for a short time, keyed by a hash of the token.
 */
export class Authenticator {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(
    private readonly config: Pick<Config, "publicUrl" | "internalUrl">,
    private readonly options: AuthenticatorOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.maxEntries = options.maxEntries ?? 500;
    this.now = options.now ?? Date.now;
  }

  /**
   * @returns the user, or undefined when Outline rejects the token.
   * @throws OutlineApiError when Outline cannot answer (for example HTTP 5xx or 429).
   */
  /** Removes the cached check of a token, for example after Outline answered 401 to a call with it. */
  invalidate(token: string): void {
    this.cache.delete(Authenticator.key(token));
  }

  private static key(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  async authenticate(token: string, signal?: AbortSignal): Promise<AuthUser | undefined> {
    const key = Authenticator.key(token);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) {
      return cached.user;
    }
    this.cache.delete(key);

    const client = new OutlineClient(this.config, token, { fetch: this.options.fetch, maxRetries: 0, signal });
    let info: AuthInfoResponse;
    try {
      info = (await client.post<AuthInfoResponse>("auth.info")).data;
    } catch (error) {
      if (error instanceof OutlineApiError && (error.status === 401 || error.status === 403)) {
        return undefined;
      }
      throw error;
    }
    if (typeof info?.user?.id !== "string" || typeof info.user.name !== "string") {
      throw new OutlineApiError("auth.info", 200, "invalid_response", "Outline returned no user for the access token");
    }
    const user: AuthUser = {
      id: info.user.id,
      name: info.user.name,
      role: info.user.role,
      teamId: info.team?.id,
      teamName: info.team?.name,
      // The same check as Outline: a missing preference is on, and any false value is off.
      mcpAllowed: Boolean(info.team?.preferences?.mcp ?? true),
      guidance: typeof info.team?.guidanceMCP === "string" && info.team.guidanceMCP.trim() !== "" ? info.team.guidanceMCP.trim() : undefined,
    };
    if (!this.cache.has(key) && this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      }
    }
    this.cache.set(key, { user, expiresAt: this.now() + this.ttlMs });
    return user;
  }
}
