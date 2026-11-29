import { codeLines, splitLines } from "../outline/markdown.js";
import { ToolInputError } from "./result.js";
import type { ToolContext } from "./types.js";

interface UserHit {
  id: string;
  name: string;
}

/** "@[Name]" that is not already a full mention link "@[Name](mention://...)". */
const SHORT_MENTION = /@\[([^\]\n]+)\](?!\()/g;

/**
 * Replaces each "@[Display Name]" in markdown with the mention link of that user,
 * "@[Display Name](mention://user/<id>)". Text in code is not changed.
 * A name must match exactly one user (case does not matter).
 *
 * @throws ToolInputError for a name that matches no user or more than one, with the candidates.
 */
export async function resolveMentions(markdown: string, context: ToolContext): Promise<string> {
  const lines = splitLines(markdown);
  const inCode = codeLines(lines);
  const names = new Set<string>();
  lines.forEach((line, index) => {
    if (!inCode[index]) {
      for (const match of line.replace(/`[^`\n]*`/g, "").matchAll(SHORT_MENTION)) {
        names.add(match[1]!.trim());
      }
    }
  });
  if (names.size === 0) {
    return markdown;
  }

  const resolved = new Map<string, UserHit>();
  for (const name of names) {
    const users = (await context.client.post<UserHit[]>("users.list", { query: name, limit: 25 })).data;
    const exact = users.filter((user) => user.name.trim().toLowerCase() === name.toLowerCase());
    if (exact.length === 1) {
      resolved.set(name, exact[0]!);
    } else if (exact.length > 1) {
      throw new ToolInputError(`@[${name}] matches ${exact.length} users. Write the mention with the user id: @[${name}](mention://user/<id>). Ids: ${exact.map((user) => user.id).join(", ")}.`);
    } else {
      const close = users.slice(0, 5).map((user) => user.name);
      throw new ToolInputError(`@[${name}] matches no user.${close.length > 0 ? ` Similar names: ${close.join(", ")}.` : ""} Use list_users to find the exact name.`);
    }
  }

  const out = lines.map((line, index) =>
    inCode[index]
      ? line
      : line.replace(/(`[^`\n]*`)|@\[([^\]\n]+)\](?!\()/g, (whole, code: string | undefined, name: string | undefined) => {
          if (code !== undefined || name === undefined) {
            return whole;
          }
          const user = resolved.get(name.trim());
          return user ? `@[${user.name}](mention://user/${user.id})` : whole;
        }),
  );
  // splitLines drops one final newline: give it back.
  return out.join("\n") + (markdown.endsWith("\n") ? "\n" : "");
}
