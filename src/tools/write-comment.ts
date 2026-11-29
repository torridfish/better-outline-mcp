import { z } from "zod";
import { OutlineApiError } from "../outline/client.js";
import { isUuid } from "../outline/ids.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, truncate } from "./format.js";
import type { OutlineComment } from "./list-comments.js";
import type { OutlineDocument } from "../outline/types.js";
import { resolveMentions } from "./mentions.js";
import { guarded, ok, ToolInputError } from "./result.js";

import type { ToolContext, ToolRegistrar } from "./types.js";

/** Outline refuses comments longer than this. */
const MAX_COMMENT_CHARS = 10_000;
const oneLine = (text: string) => truncate(text.replace(/\s+/g, " ").trim(), 80);

const inputSchema = z.object({
  action: z
    .enum(["add", "reply", "edit", "resolve", "unresolve"])
    .describe('"add": a new thread on a document. "reply": a reply in a thread. "edit": change the text of a comment. "resolve" or "unresolve": a thread.'),
  document: z.string().optional().describe('For "add": the document id or URL.'),
  thread: z.string().optional().describe('For "reply", "resolve" and "unresolve": the thread id from list_comments.'),
  comment: z.string().optional().describe('For "edit": the id of the comment (a thread id for its first comment, or a reply id).'),
  text: z.string().optional().describe('For "add", "reply" and "edit": the comment as markdown, at most 10,000 characters. Write @[Display Name] to mention a user.'),
  anchor_text: z
    .string()
    .optional()
    .describe('For "add": attach the comment to this text of the document (its first occurrence, unless anchor_prefix or anchor_suffix choose another). Omit for a comment on the whole document. An attached comment makes a new document revision.'),
  anchor_prefix: z.string().optional().describe('For "add": text right before anchor_text, to choose one of several occurrences.'),
  anchor_suffix: z.string().optional().describe('For "add": text right after anchor_text, to choose one of several occurrences.'),
});

type Input = z.infer<typeof inputSchema>;
type Action = Input["action"];

/** Which parameters each action needs and accepts. */
const PARAMETERS: Record<Action, { needs: Array<keyof Input>; accepts: Array<keyof Input> }> = {
  add: { needs: ["document", "text"], accepts: ["anchor_text", "anchor_prefix", "anchor_suffix"] },
  reply: { needs: ["thread", "text"], accepts: [] },
  edit: { needs: ["comment", "text"], accepts: [] },
  resolve: { needs: ["thread"], accepts: [] },
  unresolve: { needs: ["thread"], accepts: [] },
};

function checkInput(input: Input): void {
  const rule = PARAMETERS[input.action];
  const given = (name: keyof Input) => typeof input[name] === "string" && (input[name] as string).trim() !== "";
  const missing = rule.needs.filter((name) => !given(name));
  if (missing.length > 0) {
    throw new ToolInputError(`action "${input.action}" needs: ${missing.join(", ")}.`);
  }
  const extra = (["document", "thread", "comment", "text", "anchor_text", "anchor_prefix", "anchor_suffix"] as const).filter(
    (name) => given(name) && !rule.needs.includes(name) && !rule.accepts.includes(name),
  );
  if (extra.length > 0) {
    throw new ToolInputError(`action "${input.action}" does not accept: ${extra.join(", ")}. Remove them.`);
  }
  if ((given("anchor_prefix") || given("anchor_suffix")) && !given("anchor_text")) {
    throw new ToolInputError("anchor_prefix and anchor_suffix need anchor_text.");
  }
  if (given("text") && input.text!.length > MAX_COMMENT_CHARS) {
    throw new ToolInputError(`text has ${input.text!.length} characters; Outline allows ${MAX_COMMENT_CHARS} in one comment. Shorten it, or split it into a comment and replies.`);
  }
  for (const name of ["thread", "comment"] as const) {
    if (given(name) && !isUuid(input[name]!.trim())) {
      throw new ToolInputError(`${name} "${input[name]}" is not a comment id. Use the ids that list_comments shows (the id after "Thread", or after "reply").`);
    }
  }
}

async function documentName(documentId: string, context: ToolContext): Promise<string> {
  const document = await context.workspace.resolveDocument(documentId).catch(() => undefined);
  return document ? `[${shortId(document)}] ${displayTitle(document.title)}` : "the document";
}

/** Converts Outline's length error into a message about the text parameter. */
function lengthError(error: unknown): never {
  if (error instanceof OutlineApiError && error.status === 400 && /less than \d+ characters/.test(error.message)) {
    throw new ToolInputError(`text is too long for Outline (${error.message.replace(/\s*\(data\)$/, "")}). Shorten it, or split it into a comment and replies.`);
  }
  throw error;
}

async function write(input: Input, context: ToolContext): Promise<string> {
  checkInput(input);
  const { client } = context;
  // Mentions are resolved after the target is known to be valid, so that a wrong id costs no user lookups.
  const mentions = async () => (input.text === undefined ? undefined : await resolveMentions(input.text, context));
  switch (input.action) {
    case "add": {
      const document = await context.workspace.resolveDocument(input.document!);
      const name = `[${shortId(document)}] ${displayTitle(document.title)}`;
      if (document.deletedAt || document.archivedAt) {
        throw new ToolInputError(`${name} is ${document.deletedAt ? "in the trash" : "archived"}, and Outline does not allow comments on it. Restore it first with organize_document.`);
      }
      const anchored = Boolean(input.anchor_text?.trim());
      const body: Record<string, unknown> = { documentId: document.id, text: await mentions() };
      if (anchored) {
        Object.assign(body, {
          anchorText: input.anchor_text,
          ...(input.anchor_prefix ? { anchorPrefix: input.anchor_prefix } : {}),
          ...(input.anchor_suffix ? { anchorSuffix: input.anchor_suffix } : {}),
        });
      }
      let created: OutlineComment;
      try {
        created = (await client.post<OutlineComment>("comments.create", body)).data;
      } catch (error) {
        // Outline answers 400 "Could not anchor" or 404 when the anchor text is not in the document (which exists: it was read above).
        if (anchored && error instanceof OutlineApiError && (error.status === 404 || /Could not anchor/.test(error.message))) {
          const around = [input.anchor_prefix ? "that prefix" : "", input.anchor_suffix ? "that suffix" : ""].filter(Boolean).join(" and ");
          throw new ToolInputError(
            `The document has no text "${oneLine(input.anchor_text!)}"${around ? ` with ${around}` : ""}. Check the exact words and line breaks with read_document; markdown marks in the anchor are allowed.`,
          );
        }
        lengthError(error);
      }
      const anchor = anchored ? ` on the text "${oneLine(input.anchor_text!)}"` : "";
      let revision = "";
      if (anchored) {
        // An attached comment adds a mark to the content, which makes a new revision: a later edit_document needs it.
        const now = await client
          .post<OutlineDocument>("documents.info", { id: document.id })
          .then((response) => response.data.revision)
          .catch(() => undefined);
        revision = now === undefined ? " The document has a new revision: read it again before edit_document." : ` The document is now at rev ${now}.`;
      }
      return `Added a comment to ${name}${anchor}. Thread id: ${created.id}.${revision}`;
    }
    case "reply": {
      const root = await threadRoot(input.thread!, context);
      const created = await client
        .post<OutlineComment>("comments.create", { documentId: root.documentId, parentCommentId: root.id, text: await mentions() })
        .then((response) => response.data)
        .catch(lengthError);
      return `Replied in thread ${root.id} of ${await documentName(created.documentId, context)}. Reply id: ${created.id}.`;
    }
    case "edit": {
      const text = await mentions();
      const updated = await client
        .post<OutlineComment>("comments.update", { id: input.comment!.trim(), text })
        .then((response) => response.data)
        .catch(lengthError);
      return `Edited comment ${updated.id} of ${await documentName(updated.documentId, context)}.`;
    }
    case "resolve":
    case "unresolve": {
      const root = await threadRoot(input.thread!, context);
      // Outline answers 403 for a thread that is already in the requested state.
      if (input.action === "resolve" && root.resolvedAt) {
        return `Thread ${root.id} is already resolved. Nothing changed.`;
      }
      if (input.action === "unresolve" && !root.resolvedAt) {
        return `Thread ${root.id} is not resolved. Nothing changed.`;
      }
      const updated = (await client.post<OutlineComment>(`comments.${input.action}`, { id: root.id })).data;
      return `${input.action === "resolve" ? "Resolved" : "Unresolved"} thread ${updated.id} of ${await documentName(updated.documentId, context)}.`;
    }
  }
}

/** The first comment of a thread. A reply id is refused: Outline has one level of replies, and only threads are resolved. */
async function threadRoot(threadId: string, context: ToolContext): Promise<OutlineComment> {
  const root = (await context.client.post<OutlineComment>("comments.info", { id: threadId.trim() })).data;
  if (root.parentCommentId) {
    throw new ToolInputError(`${threadId.trim()} is a reply, not a thread. Use its thread id instead: ${root.parentCommentId}.`);
  }
  return root;
}

export const registerWriteComment: ToolRegistrar = (server, context) => {
  server.registerTool(
    "write_comment",
    {
      title: "Write comment",
      description:
        "Adds a comment to a document (on the whole document, or on an exact text), replies in a thread, edits a comment, or resolves or unresolves a thread. Use list_comments for thread and reply ids.",
      // "edit" overwrites a comment, and comments have no history.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await write(input, context))),
  );
};
