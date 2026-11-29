const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Outline url ids are 10 to 15 characters from [A-Za-z0-9]. */
const URL_ID = /^[A-Za-z0-9]{10,15}$/;
/** A slug followed by a url id, for example "gcg-study-MUGzqqut4E". */
const SLUG_URL_ID = /^[\p{L}\p{N}%_.~-]*-([A-Za-z0-9]{10,15})$/u;

export class InvalidReferenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidReferenceError";
  }
}

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

export type ReferenceKind = "document" | "collection";

const URL_PREFIX: Record<ReferenceKind, string> = { document: "/doc/", collection: "/collection/" };

/**
 * Converts a reference that a model wrote into an identifier that the Outline API accepts.
 * Accepted forms: a UUID, a url id ("MUGzqqut4E"), a slug with url id ("gcg-study-MUGzqqut4E"),
 * a path ("/doc/gcg-study-MUGzqqut4E"), or a full URL of the given kind.
 *
 * @returns the UUID or the bare url id.
 * @throws InvalidReferenceError when the value has none of these forms.
 */
export function parseReference(kind: ReferenceKind, input: string): string {
  let value = input.trim();
  if (value === "") {
    throw new InvalidReferenceError(`The ${kind} reference is empty. Give the id that a previous tool result shows in [brackets], or the ${kind} URL.`);
  }
  // Tool output shows ids as "[MUGzqqut4E]"; accept the brackets when a model copies them.
  const bracketed = /^\[(.+)\]$/.exec(value);
  if (bracketed?.[1]) {
    value = bracketed[1];
  }

  if (/^https?:\/\//i.test(value) || value.startsWith("/")) {
    let pathname: string;
    try {
      pathname = new URL(value, "http://placeholder.invalid").pathname;
    } catch {
      throw new InvalidReferenceError(`"${input}" is not a valid URL.`);
    }
    const prefix = URL_PREFIX[kind];
    if (!pathname.startsWith(prefix)) {
      throw new InvalidReferenceError(`"${input}" is not a ${kind} URL. A ${kind} URL has the path ${prefix}<slug>-<id>.`);
    }
    value = decodeURIComponent(pathname.slice(prefix.length).split("/")[0] ?? "");
  }

  if (UUID.test(value)) {
    return value.toLowerCase();
  }
  if (URL_ID.test(value)) {
    return value;
  }
  const slug = SLUG_URL_ID.exec(value);
  if (slug?.[1]) {
    return slug[1];
  }
  throw new InvalidReferenceError(
    `"${input}" is not a ${kind} id. Give the id that a previous tool result shows in [brackets] (10 to 15 letters and digits), a UUID, or the ${kind} URL. Titles and paths are not accepted.`,
  );
}

/** Extracts the url id from an Outline document or collection URL or path, or returns undefined. */
export function urlIdFromUrl(url: string | null | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  const last = url.split(/[?#]/)[0]?.split("/").filter(Boolean).pop() ?? "";
  if (URL_ID.test(last)) {
    return last;
  }
  return SLUG_URL_ID.exec(decodeURIComponent(last))?.[1];
}
