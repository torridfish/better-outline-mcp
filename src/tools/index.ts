import { registerBrowseCollections } from "./browse-collections.js";
import { registerSearchDocuments } from "./search-documents.js";
import type { ToolRegistrar } from "./types.js";

/** All tools of this server, in the order that `tools/list` reports them. */
export const toolRegistrars: ToolRegistrar[] = [registerSearchDocuments, registerBrowseCollections];
