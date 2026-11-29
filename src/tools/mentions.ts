import { codeLines, splitLines } from "../outline/markdown.js";
import { ToolInputError } from "./result.js";
import type { ToolContext } from "./types.js";

interface UserHit {
  id: string;
  name: string;
}

/** Remembers user lookups for the time of one tool call. */
export type MentionCache = Map<string, Promise<UserHit[]>>;

/** "@[Name]" after a start of line or a character that is not a word character or a backslash, and not followed by "(". */
const SHORT_MENTION = /(^|[^\w\\])@\[([^\]\n]*)\](?!\()/g;

const normalizeName = (name: string) => name.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Replaces inline code spans (CommonMark: a run of backticks closed by a run of the same length) with spaces,
 * so that text in them is not read as a mention. The length of the line does not change.
 */
export function blankCodeSpans(line: string): string {
  let out = "";
  let index = 0;
  while (index < line.length) {
    if (line[index] !== "`") {
      out += line[index];
      index++;
      continue;
    }
    let run = 0;
    while (line[index + run] === "`") {
      run++;
    }
    const fence = "`".repeat(run);
    // The closing run must have exactly the same length.
    let close = line.indexOf(fence, index + run);
    while (close >= 0 && (line[close - 1] === "`" || line[close + run] === "`")) {
      close = line.indexOf(fence, close + 1);
    }
    if (close < 0) {
      out += fence;
      index += run;
      continue;
    }
    out += " ".repeat(close + run - index);
    index = close + run;
  }
  return out;
}

/**
 * Replaces each "@[Display Name]" in markdown with the mention link of that user,
 * "@[Display Name](mention://user/<id>)". Text in code, and "\@[...]", is not changed.
 * A name must match exactly one user (case and repeated spaces do not matter).
 *
 * @param inCode when true, the whole text is code (for example new text inside an existing code block): nothing changes.
 * @throws ToolInputError for a name that matches no user or more than one, with the candidates.
 */
export async function resolveMentions(markdown: string, context: ToolContext, cache: MentionCache = new Map(), inCode = false): Promise<string> {
  if (inCode) {
    return markdown;
  }
  const lines = splitLines(markdown);
  const code = codeLines(lines);
  const visible = lines.map((line, index) => (code[index] ? "" : blankCodeSpans(line)));
  const names = new Set<string>();
  for (const line of visible) {
    for (const match of line.matchAll(SHORT_MENTION)) {
      if (match[2]!.trim() !== "") {
        names.add(match[2]!.trim());
      }
    }
  }
  if (names.size === 0) {
    return markdown;
  }

  const resolved = new Map<string, UserHit>();
  for (const name of names) {
    let lookup = cache.get(normalizeName(name));
    if (!lookup) {
      lookup = context.client.post<UserHit[]>("users.list", { query: name.replace(/\s+/g, " "), limit: 100 }).then((response) => response.data);
      cache.set(normalizeName(name), lookup);
    }
    const users = await lookup;
    const exact = users.filter((user) => normalizeName(user.name) === normalizeName(name));
    if (exact.length === 1) {
      resolved.set(name, exact[0]!);
    } else if (exact.length > 1) {
      throw new ToolInputError(`@[${name}] matches ${exact.length} users. Write the mention with the user id: @[${name}](mention://user/<id>). Ids: ${exact.map((user) => user.id).join(", ")}.`);
    } else {
      const close = users.slice(0, 5).map((user) => user.name);
      throw new ToolInputError(`@[${name}] matches no user.${close.length > 0 ? ` Similar names: ${close.join(", ")}.` : ""} Use list_users to find the exact name, or write \\@[ for a literal "@[".`);
    }
  }

  const out = lines.map((line, index) => {
    if (code[index]) {
      return line;
    }
    // Replace at the positions found in the visible line, so that code spans keep their text.
    const mask = visible[index]!;
    let result = "";
    let last = 0;
    for (const match of mask.matchAll(SHORT_MENTION)) {
      const name = match[2]!.trim();
      const user = resolved.get(name);
      if (!user) {
        continue;
      }
      const start = match.index! + match[1]!.length;
      const end = match.index! + match[0].length;
      result += `${line.slice(last, start)}@[${user.name}](mention://user/${user.id})`;
      last = end;
    }
    return result + line.slice(last);
  });
  // splitLines drops one final newline: give it back.
  return out.join("\n") + (markdown.endsWith("\n") ? "\n" : "");
}
