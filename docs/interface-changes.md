# Changes from the built-in Outline MCP server

This document describes the design of the better-outline-mcp tools, and how they map to the tools of the MCP server that is built into Outline 1.13.0.

## Why a new interface

The built-in server maps one tool to one REST endpoint. For a Large Language Model (LLM) agent, this causes these problems:

- Results are JSON objects with all fields, so a list of documents uses many tokens and hides the important fields.
- Documents are identified by UUID. The agent must copy long ids between calls.
- An agent needs several calls for one task, for example to see where a document is in the tree.
- `update_document` replaces the whole document by default. There is no revision check, so the agent can overwrite a change that another user made after the agent read the document.
- Error messages are the raw API errors. They do not tell the agent what to do next.
- A destructive call acts at once. There is no dry run.

## Design rules

All 15 tools follow these rules:

- **Plain text output.** Each result is compact text, without `structuredContent`. Long results have a size budget (about 10,000 tokens, counted so that Chinese and Japanese text gets the same budget as English).
- **Short ids.** Documents and collections are shown as a short id in brackets, for example `[mKdTAojAQw]`. Each tool also accepts a URL or a UUID.
- **Tools by task, not by endpoint.** For example, `organize_document` moves, publishes, unpublishes, duplicates and restores.
- **Errors that tell the next step.** For example, `write_comment` on an archived document answers: "`[id] title` is archived, and Outline does not allow comments on it. Restore it first with organize_document."
- **Safe changes.** `edit_document` needs the revision that the agent read. Destructive tools have a dry run. No tool deletes a document permanently, and no tool deletes a comment.
- **Correct MCP annotations** (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) on every tool.

## Tool mapping

The built-in server has 20 tools. better-outline-mcp has 15.

| Built-in tool | better-outline-mcp tool | What changed |
|---|---|---|
| `list_documents` (search) | `search_documents` | Full-text search or filters (collection, subtree, status, creator, editor, update time, backlinks). Each result shows its location in the tree and its revision. |
| `list_collections`, `list_collection_documents` | `browse_collections` | One tool for the collection list and the document tree. The tree is an indented list. Documents without text are marked `(empty)`. A small tree shows all levels in one call. |
| `fetch` (document) | `read_document` | Reads all of a document, one section by heading, or a range of lines. An outline view shows the headings with line numbers. Can return the images of the lines that it reads. |
| `fetch` (attachment) | `read_document` with `include_images` | Images are returned as image content, not as a signed URL. |
| `get_document_changes` | `read_history` | Lists revisions, or shows a unified diff since a revision. `since: "my_last_edit"` shows what others changed after the user's last edit. |
| `list_comments` | `list_comments` | Threads with their replies, the resolved state, and the text that an inline comment is attached to. |
| `list_templates`, `fetch` (template) | `list_templates` | Lists templates, or shows one template as markdown. |
| `list_users` | `list_users` | Shows the id and the exact name for an `@[Name]` mention. Marks the calling user. |
| `update_document` | `edit_document` | Exact text replacements (`edits`, with `replace_all`), append, prepend, full replacement, or a new title. Needs `expected_revision`. Returns the diff of the saved change. |
| `create_document` | `create_document` | Can create child documents (3 levels) in the same call. Accepts `"personal"`, a collection URL, or a parent document. |
| `move_document`, `restore_document`, publish in `update_document` | `organize_document` | Actions: move, publish, unpublish, duplicate, restore. |
| `create_comment`, `update_comment` | `write_comment` | Actions: add, reply, edit, resolve, unresolve. A comment can be attached to an exact text in the document. |
| `create_collection`, `update_collection` | `manage_collection` | Actions: create, update. Access is `read_write`, `read` or `private`. |
| `create_attachment` | `upload_attachment` | Uploads from a URL or from base64 data, and returns the markdown to add with `edit_document`. For a file on the disk of the agent, the tool returns a `curl` command with an upload ticket that works one time, so that the file content is not in the tool call. For a video, the result gives the markdown of a video player and of a download link. |
| `delete_document` | `archive_or_trash_document` | Archive or trash, with a dry run that shows the documents below and the documents that link to it. Never deletes permanently. |
| `delete_collection` | `delete_collection` | The dry run is on by default and counts the affected documents. The agent must call again with `dry_run: false` after the user agrees. |
| `delete_comment` | (none) | Not provided. Outline only marks a deleted comment as deleted in its database, but it has no API endpoint and no user interface to restore it, so a user cannot undo the deletion. Delete comments in Outline. |

The built-in `outline://icons` resource is not provided. The `icon` parameter of `manage_collection` names some valid icons and recommends an emoji.
