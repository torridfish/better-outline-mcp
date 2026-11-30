import { createHash, randomBytes } from "node:crypto";

/** What one upload ticket permits: one file, for one document, as one user. */
export interface UploadGrant {
  /** The access token of the user who asked for the ticket. Used for the calls to Outline when the file arrives. */
  token: string;
  userId: string;
  documentId: string;
  /** The document as tool results show it, for example `[cOEBRahSNV] Title`. */
  documentLabel: string;
  name: string;
  contentType: string;
}

interface Entry {
  grant: UploadGrant;
  expiresAt: number;
}

export interface UploadTicketsOptions {
  /** How long a ticket is valid, in milliseconds. */
  ttlMs?: number;
  /** How many valid tickets one user can have at the same time. */
  maxPerUser?: number;
  now?: () => number;
}

/** The request header that carries the ticket. A header is not written to the access log of a reverse proxy. */
export const UPLOAD_TICKET_HEADER = "x-upload-ticket";

/**
 * Upload tickets: each one lets its holder send one file for one document, without the access token.
 *
 * An agent cannot put a large file into a tool call, and it does not have the access token. So a tool call
 * issues a ticket, and the agent sends the file with a plain HTTP request that carries the ticket.
 *
 * A ticket is a random value that works once and for a short time. The store keeps a hash of it, not the
 * ticket. The grants (with the access tokens) are in memory only, and are removed when they are used or expire.
 */
export class UploadTickets {
  private readonly entries = new Map<string, Entry>();
  readonly ttlMs: number;
  private readonly maxPerUser: number;
  private readonly now: () => number;

  constructor(options: UploadTicketsOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.maxPerUser = options.maxPerUser ?? 20;
    this.now = options.now ?? Date.now;
  }

  private static key(ticket: string): string {
    return createHash("sha256").update(ticket).digest("hex");
  }

  private removeExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
      }
    }
  }

  /** @returns a new ticket, or undefined when the user already has the maximum number of valid tickets. */
  issue(grant: UploadGrant): string | undefined {
    this.removeExpired();
    let ofUser = 0;
    for (const entry of this.entries.values()) {
      if (entry.grant.userId === grant.userId) {
        ofUser++;
      }
    }
    if (ofUser >= this.maxPerUser) {
      return undefined;
    }
    const ticket = randomBytes(32).toString("base64url");
    this.entries.set(UploadTickets.key(ticket), { grant, expiresAt: this.now() + this.ttlMs });
    return ticket;
  }

  /** @returns true when the ticket is valid. The ticket stays valid. */
  has(ticket: string): boolean {
    const entry = this.entries.get(UploadTickets.key(ticket));
    return entry !== undefined && entry.expiresAt > this.now();
  }

  /** Uses a ticket: it is not valid after this call. @returns its grant, or undefined when the ticket is not valid. */
  take(ticket: string): UploadGrant | undefined {
    const key = UploadTickets.key(ticket);
    const entry = this.entries.get(key);
    this.entries.delete(key);
    return entry && entry.expiresAt > this.now() ? entry.grant : undefined;
  }
}
