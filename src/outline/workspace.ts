import { OutlineApiError, type OutlineClient } from "./client.js";
import { isUuid, parseReference, urlIdFromUrl } from "./ids.js";
import type { NavigationNode, OutlineCollection, OutlineDocument } from "./types.js";

export interface TreeLocation {
  /** Titles of the ancestor documents, from the top of the collection down to the parent. */
  ancestors: string[];
  node: NavigationNode;
}

/**
 * Looks up collections and document trees, and remembers the answers.
 * One instance serves one MCP request of one user, so nothing is shared between users
 * and nothing is stale for longer than one tool call.
 */
export class Workspace {
  private collectionsPromise?: Promise<OutlineCollection[]>;
  private readonly trees = new Map<string, Promise<NavigationNode[] | undefined>>();
  private readonly locations = new Map<string, Promise<Map<string, TreeLocation>>>();

  constructor(private readonly client: OutlineClient) {}

  /** All collections that the user can read. */
  collections(): Promise<OutlineCollection[]> {
    this.collectionsPromise ??= this.client.list<OutlineCollection>("collections.list");
    return this.collectionsPromise;
  }

  /** @returns the collection with this UUID, or undefined when the user cannot read it. */
  async collection(id: string): Promise<OutlineCollection | undefined> {
    return (await this.collections()).find((collection) => collection.id === id);
  }

  /**
   * Finds a collection from a reference that a model wrote (url id, UUID or URL).
   * @throws OutlineApiError with status 404 when no such collection exists.
   */
  async resolveCollection(reference: string): Promise<OutlineCollection> {
    const id = parseReference("collection", reference);
    const known = (await this.collections()).find((collection) => (isUuid(id) ? collection.id === id : collection.urlId === id));
    if (known) {
      return known;
    }
    // Not in the list: for example an archived collection.
    return (await this.client.post<OutlineCollection>("collections.info", { id })).data;
  }

  /**
   * Converts a document reference into the UUID that most endpoints need.
   * A UUID is returned without an API call.
   */
  async resolveDocumentId(reference: string): Promise<string> {
    const id = parseReference("document", reference);
    if (isUuid(id)) {
      return id;
    }
    return (await this.client.post<OutlineDocument>("documents.info", { id })).data.id;
  }

  /**
   * The tree of published documents of a collection.
   * @returns undefined when the user cannot read the tree.
   */
  tree(collectionId: string): Promise<NavigationNode[] | undefined> {
    let promise = this.trees.get(collectionId);
    if (!promise) {
      promise = this.client
        .post<NavigationNode[]>("collections.documents", { id: collectionId })
        .then((response) => response.data)
        .catch((error: unknown) => {
          if (error instanceof OutlineApiError && (error.status === 403 || error.status === 404)) {
            return undefined;
          }
          throw error;
        });
      this.trees.set(collectionId, promise);
    }
    return promise;
  }

  private locationsOf(collectionId: string): Promise<Map<string, TreeLocation>> {
    let promise = this.locations.get(collectionId);
    if (!promise) {
      promise = this.tree(collectionId).then((tree) => {
        const map = new Map<string, TreeLocation>();
        const walk = (nodes: NavigationNode[], ancestors: string[]) => {
          for (const node of nodes) {
            map.set(node.id, { ancestors, node });
            walk(node.children ?? [], [...ancestors, node.title]);
          }
        };
        walk(tree ?? [], []);
        return map;
      });
      this.locations.set(collectionId, promise);
    }
    return promise;
  }

  /** Where a published document is in the tree of its collection, or undefined (for example for a draft). */
  async locate(document: Pick<OutlineDocument, "id" | "collectionId">): Promise<TreeLocation | undefined> {
    if (!document.collectionId) {
      return undefined;
    }
    return (await this.locationsOf(document.collectionId)).get(document.id);
  }

  /**
   * The readable location of a document: "collection › ancestor › parent".
   * The title of the document itself is not part of it.
   * Drafts and archived documents are not in the tree, so only the collection name is returned for them.
   */
  async breadcrumb(document: Pick<OutlineDocument, "id" | "collectionId">): Promise<string | undefined> {
    if (!document.collectionId) {
      return undefined;
    }
    const [collection, location] = await Promise.all([this.collection(document.collectionId), this.locate(document)]);
    if (!collection) {
      return undefined;
    }
    return [collection.name, ...(location?.ancestors ?? [])].join(" › ");
  }
}

/** The url id of a document or collection, from the `urlId` field or, when that is missing, from the URL. */
export function shortId(item: { urlId?: string; url?: string; id: string }): string {
  return item.urlId ?? urlIdFromUrl(item.url) ?? item.id;
}
