import { z } from "zod";
import { OutlineApiError } from "../outline/client.js";
import { isUuid } from "../outline/ids.js";
import { shortId } from "../outline/workspace.js";
import { displayTitle, truncate } from "./format.js";
import type { OutlineComment } from "./list-comments.js";
import { resolveMentions } from "./mentions.js";
import { guarded, ok, ToolInputError } from "./result.js";
import type { ToolContext, ToolRegistrar } from "./types.js";

const inputSchema = z.object({
  action: z
    .enum(["add", "reply", "edit", "resolve", "unresolve"])
    .describe('"add": a new thread on a document. "reply": a reply in a thread. "edit": change the text of a comment. "resolve" or "unresolve": a thread.'),
  document: z.string().optional().describe('For "add": the document id or URL.'),
  thread: z.string().optional().describe('For "reply", "resolve" and "unresolve": the thread id from list_comments.'),
  comment: z.string().optional().describe('For "edit": the id of the comment (a thread id for its first comment, or a reply id).'),
  text: z.string().optional().describe('For "add", "reply" and "edit": the comment as markdown. Write @[Display Name] to mention a user.'),
  anchor_text: z.string().optional().describe('For "add": attach the comment to this exact text of the document (plain text, without markdown marks). Omit for a comment on the whole document.'),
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

async function write(input: Input, context: ToolContext): Promise<string> {
  checkInput(input);
  const { client } = context;
  const text = input.text === undefined ? undefined : await resolveMentions(input.text, context);
  switch (input.action) {
    case "add": {
      const document = await context.workspace.resolveDocument(input.document!);
      const body: Record<string, unknown> = { documentId: document.id, text };
      if (input.anchor_text?.trim()) {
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
        if (input.anchor_text?.trim() && error instanceof OutlineApiError && (error.status === 404 || /Could not anchor/.test(error.message))) {
          throw new ToolInputError(
            `The document has no text "${truncate(input.anchor_text!, 80)}"${input.anchor_prefix || input.anchor_suffix ? " with that prefix and suffix" : ""}. anchor_text is plain text as the reader sees it: without markdown marks, and within one paragraph.`,
          );
        }
        throw error;
      }
      const anchor = input.anchor_text?.trim() ? ` on the text "${truncate(input.anchor_text, 80)}"` : "";
      return `Added a comment to [${shortId(document)}] ${displayTitle(document.title)}${anchor}. Thread id: ${created.id}.`;
    }
    case "reply": {
      const created = (await client.post<OutlineComment>("comments.create", { documentId: (await threadDocument(input.thread!, context)), parentCommentId: input.thread!.trim(), text })).data;
      return `Replied in thread ${input.thread!.trim()} of ${await documentName(created.documentId, context)}. Reply id: ${created.id}.`;
    }
    case "edit": {
      const updated = (await client.post<OutlineComment>("comments.update", { id: input.comment!.trim(), text })).data;
      return `Edited comment ${updated.id} of ${await documentName(updated.documentId, context)}.`;
    }
    case "resolve":
    case "unresolve": {
      await threadDocument(input.thread!, context);
      const updated = (await client.post<OutlineComment>(`comments.${input.action}`, { id: input.thread!.trim() })).data;
      return `${input.action === "resolve" ? "Resolved" : "Unresolved"} thread ${updated.id} of ${await documentName(updated.documentId, context)}.`;
    }
  }
}

/** The document of a thread, from its first comment. A reply to a reply is refused: Outline has one level of replies. */
async function threadDocument(threadId: string, context: ToolContext): Promise<string> {
  const root = (await context.client.post<OutlineComment>("comments.info", { id: threadId.trim() })).data;
  if (root.parentCommentId) {
    throw new ToolInputError(`${threadId} is a reply, not a thread. Reply to its thread instead: ${root.parentCommentId}.`);
  }
  return root.documentId;
}

export const registerWriteComment: ToolRegistrar = (server, context) => {
  server.registerTool(
    "write_comment",
    {
      title: "Write comment",
      description:
        "Adds a comment to a document (on the whole document, or on an exact text), replies in a thread, edits a comment, or resolves or unresolves a thread. Use list_comments for thread and reply ids.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema,
    },
    guarded(async (input: Input) => ok(await write(input, context))),
  );
};
