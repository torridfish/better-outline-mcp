import { registerArchiveOrTrashDocument } from "./archive-or-trash-document.js";
import { registerBrowseCollections } from "./browse-collections.js";
import { registerCreateDocument } from "./create-document.js";
import { registerDeleteCollection } from "./delete-collection.js";
import { registerEditDocument } from "./edit-document.js";
import { registerListComments } from "./list-comments.js";
import { registerListTemplates } from "./list-templates.js";
import { registerListUsers } from "./list-users.js";
import { registerManageCollection } from "./manage-collection.js";
import { registerOrganizeDocument } from "./organize-document.js";
import { registerReadDocument } from "./read-document.js";
import { registerReadHistory } from "./read-history.js";
import { registerSearchDocuments } from "./search-documents.js";
import { registerUploadAttachment } from "./upload-attachment.js";
import { registerWriteComment } from "./write-comment.js";
import type { ToolRegistrar } from "./types.js";

/** All tools of this server, in the order that `tools/list` reports them. */
export const toolRegistrars: ToolRegistrar[] = [registerSearchDocuments, registerBrowseCollections, registerReadDocument, registerListComments, registerReadHistory, registerListTemplates, registerListUsers, registerEditDocument, registerCreateDocument, registerOrganizeDocument, registerWriteComment, registerManageCollection, registerUploadAttachment, registerArchiveOrTrashDocument, registerDeleteCollection];
