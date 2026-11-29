import type { OutlineDocument } from "../outline/types.js";

/** "2026-11-29" from an ISO timestamp. Returns "?" for a missing or invalid value. */
export function isoDate(timestamp: string | null | undefined): string {
  if (!timestamp) {
    return "?";
  }
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? "?" : date.toISOString().slice(0, 10);
}

export type DocumentStatus = "published" | "draft" | "archived" | "deleted";

export function documentStatus(document: Pick<OutlineDocument, "publishedAt" | "archivedAt" | "deletedAt">): DocumentStatus {
  if (document.deletedAt) {
    return "deleted";
  }
  if (document.archivedAt) {
    return "archived";
  }
  return document.publishedAt ? "published" : "draft";
}

/** A title that is safe on one line. Outline permits an empty title. */
export function displayTitle(title: string | null | undefined): string {
  const clean = (title ?? "").replace(/\s+/g, " ").trim();
  return clean === "" ? "(untitled)" : clean;
}

/** Converts a search snippet from Outline into one line of plain text. */
export function cleanSnippet(context: string | null | undefined, maxLength = 240): string {
  if (!context) {
    return "";
  }
  const text = context
    .replace(/<\/?b>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return truncate(text, maxLength);
}

/** Shortens text to at most `maxLength` characters and marks the cut with "…". Does not split a surrogate pair. */
export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  let cut = text.slice(0, maxLength - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return `${cut.trimEnd()}…`;
}

/**
 * Upper limit for the text of one result, in cost units: 40,000 units are about 10,000 tokens,
 * for English and for Chinese or Japanese text alike.
 */
export const OUTPUT_UNITS = 40_000;

/** The cost of one code point: 1 for ASCII, 2 for other characters below U+2E80, 4 for CJK and later characters. */
export function unitCost(codePoint: number): number {
  return codePoint < 0x80 ? 1 : codePoint < 0x2e80 ? 2 : 4;
}

/** The cost of a text in the units of OUTPUT_UNITS. */
export function textCost(text: string): number {
  let cost = 0;
  for (const char of text) {
    cost += unitCost(char.codePointAt(0)!);
  }
  return cost;
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}
