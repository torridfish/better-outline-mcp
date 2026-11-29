import { z } from "zod";
import { prosemirrorToText, type ProsemirrorNode } from "../outline/prosemirror.js";
import type { OutlineUserRef } from "../outline/types.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, isoDate, OUTPUT_UNITS, plural, textCost, truncate } from "./format.js";
import { guarded, ok } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";
import type { OutlineClient } from "../outline/client.js";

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

/**
 * Whether a comment was edited after it was created.
 * Resolving, unresolving and reactions do not change `updatedAt` of the first comment of a thread,
 * but Outline copies a resolve or unresolve to the replies without that care, so for a reply a change
 * close to the time of the resolve is not an edit.
 */
export function wasEdited(comment: OutlineComment): boolean {
  const updated = Date.parse(comment.updatedAt ?? "");
  const created = Date.parse(comment.createdAt);
  if (!Number.isFinite(updated) || !Number.isFinite(created) || updated - created < 1000) {
    return false;
  }
  if (comment.parentCommentId && comment.resolvedAt) {
    const resolved = Date.parse(comment.resolvedAt);
    if (Number.isFinite(resolved) && Math.abs(updated - resolved) < 5000) {
      return false;
    }
  }
  return true;
}

function commentLines(comment: OutlineComment, indent: string, idLabel?: string): string[] {
  const text = truncate(prosemirrorToText(comment.data), MAX_COMMENT_CHARS) || "(empty)";
  const [first, ...rest] = text.split("\n");
  const edited = wasEdited(comment) ? `, edited ${isoDate(comment.updatedAt)}` : "";
  const author = comment.createdBy?.name ? displayTitle(comment.createdBy.name) : "Unknown user";
  const head = `${indent}${author} (${isoDate(comment.createdAt)}${edited}${idLabel ? `, ${idLabel}` : ""}): ${first}`;
  return [head, ...rest.map((line) => `${indent}  ${line}`)];
}

function threadBlock(thread: Thread): string {
  const { root } = thread;
  const state = root.resolvedAt ? `resolved ${isoDate(root.resolvedAt)}${root.resolvedBy?.name ? ` by ${displayTitle(root.resolvedBy.name)}` : ""}` : "unresolved";
  const anchorText = (root.anchorText ?? "").replace(/\s+/g, " ").trim();
  const anchor = anchorText ? ` | on the text: "${truncate(anchorText, 120)}"` : "";
  const lines = [`Thread ${root.id} | ${state}${anchor}`, ...commentLines(root, "  ")];
  for (const reply of thread.replies) {
    lines.push(...commentLines(reply, "    ", `reply ${reply.id}`));
  }
  return lines.join("\n");
}

/** Reads comments page by page, up to `max`. @returns the comments and the total that Outline reports. */
async function readComments(
  client: OutlineClient,
  body: Record<string, unknown>,
  max: number,
  /** Stops after the first page when the total is larger than `max`. */
  stopWhenTooMany = false,
): Promise<{ comments: OutlineComment[]; total?: number }> {
  const comments: OutlineComment[] = [];
  let total: number | undefined;
  while (comments.length < max) {
    const limit = Math.min(100, max - comments.length);
    const page = await client.post<OutlineComment[]>("comments.list", { ...body, limit, offset: comments.length });
    total ??= page.pagination?.total;
    comments.push(...page.data);
    if (stopWhenTooMany && total !== undefined && total > max) {
      break;
    }
    if (page.data.length < limit || (total !== undefined && comments.length >= total)) {
      break;
    }
  }
  return { comments, total };
}

async function list(input: Input, context: ToolContext): Promise<string> {
  const document = await context.workspace.resolveDocument(input.document);
  const status = input.status ?? "unresolved";
  // comments.list needs the UUID: with a url id it returns an empty list and no error.
  const base = { documentId: document.id, includeAnchorText: true, sort: "createdAt", direction: "ASC" };
  // For one status, a document with too many comments is read again with a filter, so its first read can stop early.
  let { comments, total } = await readComments(context.client, base, MAX_COMMENTS, status !== "all");
  let partial = false;
  if (total !== undefined && total > comments.length) {
    partial = true;
    // Too many comments to read all. Read the selected status only: Outline gives replies the status of their thread.
    if (status !== "all") {
      comments = (await readComments(context.client, { ...base, statusFilter: [status] }, MAX_COMMENTS)).comments;
    }
  }

  const threads = buildThreads(comments);
  const unresolved = threads.filter((thread) => !thread.root.resolvedAt);
  const resolved = threads.filter((thread) => thread.root.resolvedAt);
  const selected = status === "all" ? threads : status === "resolved" ? resolved : unresolved;

  const name = `[${shortId(document)}] ${displayTitle(document.title)}`;
  const counts = partial
    ? `${total} comments, more than this tool reads: only the first ${MAX_COMMENTS}${status === "all" ? "" : ` ${status}`} comments are shown`
    : `${plural(unresolved.length, "unresolved thread")}, ${resolved.length} resolved`;
  if (threads.length === 0 && !partial) {
    return `${name} has no comments.`;
  }
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 30;
  const candidates = selected.slice(offset, offset + limit);
  if (candidates.length === 0) {
    const why = offset > 0 && selected.length > 0 ? `No threads at offset ${offset}.` : `No ${status === "all" ? "" : `${status} `}threads.`;
    const other = status === "unresolved" && selected.length === 0 && resolved.length > 0 ? ' Use status "resolved" or "all" to see the resolved ones.' : "";
    return `${name}: ${counts}. ${why}${other}`;
  }

  // Stop before the output gets too large, but show at least one thread.
  const blocks: string[] = [];
  let cost = 0;
  for (const thread of candidates) {
    const block = threadBlock(thread);
    const blockCost = textCost(block);
    if (blocks.length > 0 && cost + blockCost > OUTPUT_UNITS) {
      break;
    }
    blocks.push(block);
    cost += blockCost;
  }
  const shown = blocks.length;
  const label = status === "all" ? "" : `${status} `;
  const range = selected.length > shown ? ` Showing ${label}threads ${offset + 1}-${offset + shown} of ${selected.length}.` : "";
  const more = offset + shown < selected.length ? ` Use offset=${offset + shown} for the next page.` : "";
  return [`${name}: ${counts}.${range}${more}`, ...blocks].join("\n\n");
}

export const registerListComments: ToolRegistrar = (server, context) => {
  server.registerTool(
    "list_comments",
    {
      title: "List comments",
      description:
        "Lists the comment threads of one document: who wrote what and when, whether the thread is resolved, and for an inline comment the document text that it is attached to. " +
        "A thread shows its id, which write_comment needs to reply to it, resolve or unresolve it, or edit or delete its first comment. A reply shows its own id, for editing or deleting it.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await list(input, context))),
  );
};
