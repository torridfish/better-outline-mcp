import { z } from "zod";
import { prosemirrorToText, type ProsemirrorNode } from "../outline/prosemirror.js";
import type { OutlineUserRef } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, isoDate, plural, truncate } from "./format.js";
import { guarded, ok } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

/** Upper limit for the comments of one document that are read. */
export const MAX_COMMENTS = 1000;
const MAX_COMMENT_CHARS = 2000;

export interface OutlineComment {
  id: string;
  data?: ProsemirrorNode | null;
  documentId: string;
  parentCommentId: string | null;
  createdBy?: OutlineUserRef | null;
  createdAt: string;
  updatedAt?: string;
  resolvedAt?: string | null;
  resolvedBy?: OutlineUserRef | null;
  /** The text of the document that an inline comment is attached to. */
  anchorText?: string | null;
}

const inputSchema = z.object({
  document: z.string().describe("The document: its id in [brackets] from another tool, or its URL."),
  status: z.enum(["unresolved", "resolved", "all"]).optional().describe('Which threads to show. Default "unresolved".'),
  limit: z.coerce.number().int().min(1).max(100).optional().describe("Maximum number of threads. Default 30."),
  offset: z.coerce.number().int().min(0).optional().describe("Number of threads to skip, for the next page. Default 0."),
});

type Input = z.infer<typeof inputSchema>;

interface Thread {
  root: OutlineComment;
  replies: OutlineComment[];
}

/** Groups comments into threads: a comment without a parent starts a thread, and its replies follow in time order. */
export function buildThreads(comments: OutlineComment[]): Thread[] {
  const byTime = [...comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const threads = new Map<string, Thread>();
  for (const comment of byTime) {
    if (!comment.parentCommentId) {
      threads.set(comment.id, { root: comment, replies: [] });
    }
  }
  for (const comment of byTime) {
    if (comment.parentCommentId) {
      // A reply whose parent was not returned is not shown: it has no thread to belong to.
      threads.get(comment.parentCommentId)?.replies.push(comment);
    }
  }
  return [...threads.values()];
}

function commentLines(comment: OutlineComment, indent: string, idLabel?: string): string[] {
  const text = truncate(prosemirrorToText(comment.data), MAX_COMMENT_CHARS) || "(empty)";
  const [first, ...rest] = text.split("\n");
  // Only a later day counts as an edit: a resolve or a reaction also changes updatedAt, on the same day or later.
  const edited = comment.updatedAt && isoDate(comment.updatedAt) > isoDate(comment.createdAt) ? `, edited ${isoDate(comment.updatedAt)}` : "";
  const author = comment.createdBy?.name ? displayTitle(comment.createdBy.name) : "Unknown user";
  const head = `${indent}${author} (${isoDate(comment.createdAt)}${edited}${idLabel ? `, ${idLabel}` : ""}): ${first}`;
  return [head, ...rest.map((line) => `${indent}  ${line}`)];
}

function threadBlock(thread: Thread): string {
  const { root } = thread;
  const state = root.resolvedAt ? `resolved ${isoDate(root.resolvedAt)}${root.resolvedBy?.name ? ` by ${displayTitle(root.resolvedBy.name)}` : ""}` : "unresolved";
  const anchor = root.anchorText ? ` | on the text: "${truncate(root.anchorText.replace(/\s+/g, " ").trim(), 120)}"` : "";
  const lines = [`Thread ${root.id} | ${state}${anchor}`, ...commentLines(root, "  ")];
  for (const reply of thread.replies) {
    lines.push(...commentLines(reply, "    ", `reply ${reply.id}`));
  }
  return lines.join("\n");
}

async function list(input: Input, context: ToolContext): Promise<string> {
  const document = await context.workspace.resolveDocument(input.document);
  // comments.list needs the UUID: with a url id it returns an empty list and no error.
  const comments = await context.client.list<OutlineComment>("comments.list", { documentId: document.id, includeAnchorText: true, sort: "createdAt", direction: "ASC" }, MAX_COMMENTS);
  const threads = buildThreads(comments);
  const unresolved = threads.filter((thread) => !thread.root.resolvedAt);
  const resolved = threads.filter((thread) => thread.root.resolvedAt);
  const status = input.status ?? "unresolved";
  const selected = status === "all" ? threads : status === "resolved" ? resolved : unresolved;

  const name = `[${shortId(document)}] ${displayTitle(document.title)}`;
  const counts = `${plural(unresolved.length, "unresolved thread")}, ${resolved.length} resolved`;
  const capped = comments.length >= MAX_COMMENTS ? ` Only the first ${MAX_COMMENTS} comments were read.` : "";
  if (threads.length === 0) {
    return `${name} has no comments.`;
  }
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 30;
  const page = selected.slice(offset, offset + limit);
  if (page.length === 0) {
    const why = offset > 0 && selected.length > 0 ? `No threads at offset ${offset}.` : `No ${status === "all" ? "" : `${status} `}threads.`;
    const other = status === "unresolved" && selected.length === 0 && resolved.length > 0 ? ' Use status "resolved" or "all" to see the resolved ones.' : "";
    return `${name}: ${counts}.${capped} ${why}${other}`;
  }
  const range = selected.length > page.length ? ` Showing ${status === "all" ? "" : `${status} `}threads ${offset + 1}-${offset + page.length} of ${selected.length}.` : "";
  const more = offset + page.length < selected.length ? ` Use offset=${offset + page.length} for the next page.` : "";
  return [`${name}: ${counts}.${capped}${range}${more}`, ...page.map(threadBlock)].join("\n\n");
}

export const registerListComments: ToolRegistrar = (server, context) => {
  server.registerTool(
    "list_comments",
    {
      title: "List comments",
      description:
        "Lists the comment threads of one document: who wrote what and when, whether the thread is resolved, and for an inline comment the document text that it is attached to. " +
        "Each thread shows its id, which write_comment needs to reply to it, resolve it or edit its first comment; each reply shows its own id.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await list(input, context))),
  );
};
