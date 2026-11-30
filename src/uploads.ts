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
  /** Removes the entry when the time of the ticket is over, so that the access token does not stay in memory. */
  timer: ReturnType<typeof setTimeout>;
}

export interface UploadTicketsOptions {
  /** How long a ticket is valid, in milliseconds. */
  ttlMs?: number;
  /** How many valid tickets one user can have at the same time. */
  maxPerUser?: number;
  /** How many valid tickets all users can have at the same time. */
  maxEntries?: number;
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
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: UploadTicketsOptions = {}) {
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.maxPerUser = options.maxPerUser ?? 20;
    this.maxEntries = options.maxEntries ?? 500;
    this.now = options.now ?? Date.now;
  }

  private static key(ticket: string): string {
    return createHash("sha256").update(ticket).digest("hex");
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (entry) {
      clearTimeout(entry.timer);
      this.entries.delete(key);
    }
  }

  private removeExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.remove(key);
      }
    }
  }

  /** The number of tickets in the store. Expired tickets are removed first. */
  get size(): number {
    this.removeExpired();
    return this.entries.size;
  }

  /** @returns a new ticket, or undefined when the user, or all users together, already have the maximum number of valid tickets. */
  issue(grant: UploadGrant): string | undefined {
    this.removeExpired();
    let ofUser = 0;
    for (const entry of this.entries.values()) {
      if (entry.grant.userId === grant.userId) {
        ofUser++;
      }
    }
    if (ofUser >= this.maxPerUser || this.entries.size >= this.maxEntries) {
      return undefined;
    }
    const ticket = randomBytes(32).toString("base64url");
    const key = UploadTickets.key(ticket);
    // The timer does not keep the process running.
    const timer = setTimeout(() => this.remove(key), this.ttlMs);
    timer.unref();
    this.entries.set(key, { grant, expiresAt: this.now() + this.ttlMs, timer });
    return ticket;
  }

  /** @returns the grant of a valid ticket, or undefined. The ticket stays valid. An expired ticket is removed. */
  peek(ticket: string): UploadGrant | undefined {
    const key = UploadTickets.key(ticket);
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= this.now()) {
      this.remove(key);
      return undefined;
    }
    return entry?.grant;
  }

  /** Uses a ticket: it is not valid after this call. @returns its grant, or undefined when the ticket is not valid. */
  take(ticket: string): UploadGrant | undefined {
    const grant = this.peek(ticket);
    this.remove(UploadTickets.key(ticket));
    return grant;
  }

  /** Removes all tickets and their timers. */
  clear(): void {
    for (const key of [...this.entries.keys()]) {
      this.remove(key);
    }
  }
}
