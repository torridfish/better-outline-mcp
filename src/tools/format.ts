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
  let text = context
    .replace(/<\/?b>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > maxLength) {
    text = `${text.slice(0, maxLength - 1).trimEnd()}…`;
  }
  return text;
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}
