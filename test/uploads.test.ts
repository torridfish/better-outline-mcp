import { afterEach, describe, expect, it, vi } from "vitest";
import { UploadTickets, type UploadGrant } from "../src/uploads.js";

const grant = (userId = "u1"): UploadGrant => ({ token: "tok", userId, documentId: "d1", documentLabel: "[d1] Doc", name: "a.png", contentType: "image/png" });

afterEach(() => {
  vi.useRealTimers();
});

describe("UploadTickets", () => {
  it("issues a ticket that works one time", () => {
    const tickets = new UploadTickets();
    const ticket = tickets.issue(grant())!;
    expect(tickets.peek(ticket)).toEqual(grant());
    expect(tickets.take(ticket)).toEqual(grant());
    expect(tickets.take(ticket)).toBeUndefined();
    expect(tickets.peek("other")).toBeUndefined();
  });

  it("removes an expired ticket when it is looked up", () => {
    let now = 0;
    const tickets = new UploadTickets({ ttlMs: 1000, now: () => now });
    const ticket = tickets.issue(grant())!;
    now = 1000;
    expect(tickets.peek(ticket)).toBeUndefined();
    now = 0;
    // The entry is gone, not only hidden.
    expect(tickets.peek(ticket)).toBeUndefined();
  });

  it("removes a ticket that nobody uses when its time is over, without another call", () => {
    vi.useFakeTimers();
    const tickets = new UploadTickets({ ttlMs: 1000, now: () => 0 });
    const ticket = tickets.issue(grant())!;
    vi.advanceTimersByTime(999);
    expect(tickets.peek(ticket)).toBeDefined();
    vi.advanceTimersByTime(1);
    // The clock of the store did not move, so only the timer can have removed the entry.
    expect(tickets.peek(ticket)).toBeUndefined();
  });

  it("limits the tickets of one user and of all users", () => {
    const tickets = new UploadTickets({ maxPerUser: 2, maxEntries: 3 });
    expect(tickets.issue(grant("a"))).toBeDefined();
    const second = tickets.issue(grant("a"))!;
    expect(tickets.issue(grant("a"))).toBeUndefined();
    expect(tickets.issue(grant("b"))).toBeDefined();
    expect(tickets.issue(grant("c"))).toBeUndefined();
    tickets.take(second);
    expect(tickets.issue(grant("c"))).toBeDefined();
  });

  it("removes all tickets on clear", () => {
    const tickets = new UploadTickets();
    const ticket = tickets.issue(grant())!;
    tickets.clear();
    expect(tickets.size).toBe(0);
    expect(tickets.peek(ticket)).toBeUndefined();
  });
});
