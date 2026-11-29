import { z } from "zod";
import { displayTitle, isoDate, plural } from "./format.js";
import { guarded, ok } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

export interface OutlineUser {
  id: string;
  name: string;
  role?: string;
  email?: string | null;
  isSuspended?: boolean;
  lastActiveAt?: string | null;
}

const inputSchema = z.object({
  query: z.string().optional().describe("Find users whose name contains these words (admins also search email). Omit to list all users."),
  role: z.enum(["admin", "member", "viewer", "guest"]).optional().describe("List only users with this role."),
  include_suspended: z.boolean().optional().describe("Also list suspended users (only admins can see them). Default false."),
  limit: z.coerce.number().int().min(1).max(100).optional().describe("Maximum number of users. Default 25."),
  offset: z.coerce.number().int().min(0).optional().describe("Number of users to skip, for the next page. Default 0."),
});

type Input = z.infer<typeof inputSchema>;

function userLine(user: OutlineUser, context: ToolContext): string {
  // Fixed columns: "-" for a value that Outline does not show. Outline shows emails to admins, and each user their own.
  // An email helps to tell apart users with the same name.
  const facts = [
    user.id,
    user.name.replace(/\s+/g, " ").trim() || "(unnamed)",
    user.role ?? "-",
    user.email || "-",
    user.lastActiveAt ? isoDate(user.lastActiveAt) : "never",
    ...(user.isSuspended ? ["suspended"] : []),
    ...(user.id === context.user.id ? ["this is you"] : []),
  ];
  return facts.join(" | ");
}

async function list(input: Input, context: ToolContext): Promise<string> {
  const limit = input.limit ?? 25;
  const offset = input.offset ?? 0;
  const body: Record<string, unknown> = { limit, offset, sort: "name", direction: "ASC" };
  if (input.query?.trim()) {
    body.query = input.query.trim();
  }
  const filters: object[] = [];
  if (input.role) {
    filters.push({ field: "role", operator: "eq", value: input.role });
  }
  if (input.include_suspended) {
    // A filter that names suspendedAt makes Outline include suspended users (for admins).
    filters.push({ operator: "OR", filters: [{ field: "suspendedAt", operator: "isNull" }, { field: "suspendedAt", operator: "isNotNull" }] });
  }
  if (filters.length > 0) {
    body.filters = filters;
  }
  const response = await context.client.post<OutlineUser[]>("users.list", body);
  const users = response.data;
  const total = response.pagination?.total;
  if (users.length === 0) {
    if (offset > 0 && total !== undefined && total > 0) {
      return `No users at offset ${offset}: only ${plural(total, "user")} ${total === 1 ? "matches" : "match"}. Use a smaller offset.`;
    }
    return offset > 0 && total === undefined ? `No users at offset ${offset}. Use a smaller offset.` : "No users match.";
  }
  const count = total ?? users.length;
  const range = offset > 0 || users.length < count ? ` Showing ${offset + 1}-${offset + users.length}.` : "";
  const more = total !== undefined && offset + users.length < total ? ` Use offset=${offset + users.length} for the next page.` : "";
  const head = `${plural(count, "user")}.${range}${more} Columns: id | name | role | email | last active date.`;
  return [head, ...users.map((user) => userLine(user, context))].join("\n");
}

export const registerListUsers: ToolRegistrar = (server, context) => {
  server.registerTool(
    "list_users",
    {
      title: "List users",
      description:
        'Finds users of the workspace. Returns each user\'s id, which search_documents needs (created_by, edited_by), and exact name, which an @[Name] mention in a document needs. The user who calls this tool is marked "this is you".',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await list(input, context))),
  );
};
