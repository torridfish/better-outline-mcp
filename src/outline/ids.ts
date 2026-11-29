/** An RFC 4122 UUID, which is the form that the Outline API accepts. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Anything with the 8-4-4-4-12 shape of a UUID, also when it is not valid (for example the nil UUID). */
const UUID_SHAPE = /(^|-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Outline url ids are 10 to 15 characters from [A-Za-z0-9]. */
const URL_ID = /^[A-Za-z0-9]{10,15}$/;
/** A slug followed by a url id, for example "gcg-study-MUGzqqut4E". The slug can contain any character except "/". */
const SLUG_URL_ID = /^[^/]*-([A-Za-z0-9]{10,15})$/u;

export class InvalidReferenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidReferenceError";
  }
}

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

export type ReferenceKind = "document" | "collection" | "template";

const URL_PREFIX: Record<ReferenceKind, string> = { document: "/doc/", collection: "/collection/", template: "/settings/templates/" };

function safeDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * Reads the id from the text that follows "/doc/" or "/collection/" in a URL, or from a bare reference.
 * @returns a UUID (lower case), a url id, or undefined.
 */
function idFromSegment(segment: string): string | undefined {
  if (UUID.test(segment)) {
    return segment.toLowerCase();
  }
  // A string that ends like a UUID is never a slug with a url id: its last group would be read as the url id.
  if (UUID_SHAPE.test(segment)) {
    return undefined;
  }
  if (URL_ID.test(segment)) {
    return segment;
  }
  return SLUG_URL_ID.exec(segment)?.[1];
}

/** The path segment that follows `prefix` at the start of a URL path, percent-decoded. */
function segmentAfter(pathname: string, prefix: string): string | undefined {
  if (!pathname.startsWith(prefix)) {
    return undefined;
  }
  return safeDecode(pathname.slice(prefix.length).split("/")[0] ?? "");
}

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
    const segment = segmentAfter(pathname, prefix);
    if (segment === undefined) {
      throw new InvalidReferenceError(`"${input}" is not a valid URL: its percent-encoding is malformed.`);
    }
    value = segment;
  }

  const id = idFromSegment(value);
  if (id !== undefined) {
    return id;
  }
  throw new InvalidReferenceError(
    `"${input}" is not a ${kind} id. Give the id that a previous tool result shows in [brackets] (10 to 15 letters and digits), a UUID, or the ${kind} URL. Titles and paths are not accepted.`,
  );
}

/**
 * Extracts the url id from an Outline document or collection URL or path.
 * @returns undefined when the URL is not a document or collection URL, or when it contains a UUID and not a url id.
 */
export function urlIdFromUrl(url: string | null | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  let pathname: string;
  try {
    pathname = new URL(url, "http://placeholder.invalid").pathname;
  } catch {
    return undefined;
  }
  for (const prefix of Object.values(URL_PREFIX)) {
    const segment = segmentAfter(pathname, prefix);
    if (segment !== undefined) {
      const id = idFromSegment(segment);
      return id !== undefined && !UUID.test(id) ? id : undefined;
    }
  }
  return undefined;
}
