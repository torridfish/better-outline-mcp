import { displayTitle } from "../tools/format.js";
import { OutlineApiError, type OutlineClient, type Policy } from "./client.js";
import { isUuid, parseReference, urlIdFromUrl } from "./ids.js";
import type { NavigationNode, OutlineCollection, OutlineDocument } from "./types.js";

export interface TreeLocation {
  /** Titles of the ancestor documents, from the top of the collection down to the parent. */
  ancestors: string[];
  node: NavigationNode;
}

/** The fields of a document that decide where it is in a tree. */
export type Locatable = Pick<OutlineDocument, "id" | "collectionId"> & Partial<Pick<OutlineDocument, "parentDocumentId" | "publishedAt" | "archivedAt" | "deletedAt">>;

/** Maximum number of `collections.documents` calls at the same time. */
const TREE_CONCURRENCY = 4;

/**
 * Looks up collections and document trees, and remembers the answers.
 * One instance serves one MCP request of one user, so nothing is shared between users
 * and nothing is stale for longer than one tool call.
 * A failed lookup is remembered too: one tool call does not repeat a call that failed.
 */
export class Workspace {
  private collectionsPromise?: Promise<OutlineCollection[]>;
  /** What the user may do with each collection, by UUID. Filled by the collection lookups. */
  private readonly abilities = new Map<string, Policy["abilities"]>();
  /** Collections that are not in the list (for example archived ones), by UUID. */
  private readonly extraCollections = new Map<string, OutlineCollection>();
  private readonly documents = new Map<string, Promise<OutlineDocument>>();
  private readonly trees = new Map<string, Promise<NavigationNode[] | undefined>>();
  private readonly locations = new Map<string, Promise<Map<string, TreeLocation>>>();
  private treeCallsRunning = 0;
  private readonly treeQueue: Array<() => void> = [];

  constructor(private readonly client: OutlineClient) {}

  private rememberPolicies(policies: Policy[] | undefined): void {
    for (const policy of policies ?? []) {
      this.abilities.set(policy.id, policy.abilities);
    }
  }

  /** All collections that the user can read and that are not archived, up to 1000. */
  collections(): Promise<OutlineCollection[]> {
    this.collectionsPromise ??= (async () => {
      const all: OutlineCollection[] = [];
      const limit = 100;
      while (all.length < 1000) {
        const page = await this.client.post<OutlineCollection[]>("collections.list", { limit, offset: all.length });
        this.rememberPolicies(page.policies);
        all.push(...page.data);
        const total = page.pagination?.total;
        if (page.data.length < limit || (total !== undefined && all.length >= total)) {
          break;
        }
      }
      return all;
    })();
    return this.collectionsPromise;
  }

  /** The personal collection of the user, or undefined when it does not exist yet. Only the owner sees it. */
  async personalCollection(): Promise<OutlineCollection | undefined> {
    return (await this.collections()).find((collection) => Boolean(collection.ownerId));
  }

  /**
   * Whether the user may create documents in a collection.
   * @returns undefined when Outline did not report it for this collection.
   */
  canCreateDocument(collectionId: string): boolean | undefined {
    const ability = this.abilities.get(collectionId)?.createDocument;
    if (ability === undefined) {
      return undefined;
    }
    return Array.isArray(ability) ? ability.length > 0 : ability;
  }

  private readonly collectionInfo = new Map<string, Promise<OutlineCollection | undefined>>();

  /**
   * The collection with this UUID, or undefined when the user cannot read it.
   * Uses the list when it is loaded, and otherwise one `collections.info` call per collection.
   */
  async collection(id: string): Promise<OutlineCollection | undefined> {
    const extra = this.extraCollections.get(id);
    if (extra) {
      return extra;
    }
    if (this.collectionsPromise) {
      const listed = (await this.collectionsPromise.catch(() => [] as OutlineCollection[])).find((collection) => collection.id === id);
      if (listed) {
        return listed;
      }
      // Not in the list: for example an archived collection. Ask for it below.
    }
    let promise = this.collectionInfo.get(id);
    if (!promise) {
      promise = this.client
        .post<OutlineCollection>("collections.info", { id })
        .then((response) => {
          this.rememberPolicies(response.policies);
          this.extraCollections.set(response.data.id, response.data);
          return response.data;
        })
        .catch((error: unknown) => {
          if (error instanceof OutlineApiError && (error.status === 403 || error.status === 404)) {
            return undefined;
          }
          throw error;
        });
      this.collectionInfo.set(id, promise);
    }
    return promise;
  }

  /**
   * Prepares the lookup of many collections: loads the list when more than 3 different collections are needed,
   * because one list call is then cheaper than one call per collection.
   */
  async prepareCollections(ids: Array<string | null | undefined>): Promise<void> {
    const unknown = new Set(ids.filter((id): id is string => Boolean(id) && !this.extraCollections.has(id!)));
    if (unknown.size > 3) {
      await this.collections().catch(() => undefined);
    }
  }

  /**
   * Finds a collection from a reference that a model wrote (url id, UUID or URL).
   * @throws OutlineApiError with status 403 or 404 when the user cannot read such a collection.
   */
  async resolveCollection(reference: string): Promise<OutlineCollection> {
    const id = parseReference("collection", reference);
    const matches = (collection: OutlineCollection) => (isUuid(id) ? collection.id === id : collection.urlId === id);
    // When the list is already loaded, use it. Do not load the whole list to find one collection.
    const known = [...this.extraCollections.values()].find(matches) ?? (this.collectionsPromise ? (await this.collectionsPromise).find(matches) : undefined);
    if (known) {
      return known;
    }
    // One call. It also finds a collection that is not in the list, for example an archived one.
    const response = await this.client.post<OutlineCollection>("collections.info", { id });
    this.rememberPolicies(response.policies);
    this.extraCollections.set(response.data.id, response.data);
    return response.data;
  }

  /**
   * Reads a document from a reference that a model wrote (url id, UUID or URL).
   * The check is the same for every form of reference, so an unknown UUID fails like an unknown url id.
   * @throws OutlineApiError with status 403 or 404 when the user cannot read such a document.
   */
  resolveDocument(reference: string): Promise<OutlineDocument> {
    const id = parseReference("document", reference);
    let promise = this.documents.get(id);
    if (!promise) {
      promise = this.client.post<OutlineDocument>("documents.info", { id }).then((response) => response.data);
      this.documents.set(id, promise);
      // Remember the answer under both ids, so that a later lookup by the other id makes no call.
      void promise.then(
        (document) => {
          this.documents.set(document.id, promise!);
          if (document.urlId) {
            this.documents.set(document.urlId, promise!);
          }
        },
        () => {},
      );
    }
    return promise;
  }

  /** Runs `task` when fewer than TREE_CONCURRENCY tree calls are running. */
  private async limited<T>(task: () => Promise<T>): Promise<T> {
    // "while": between the wake-up and this line, another call can take the free place.
    while (this.treeCallsRunning >= TREE_CONCURRENCY) {
      await new Promise<void>((resolve) => this.treeQueue.push(resolve));
    }
    this.treeCallsRunning += 1;
    try {
      return await task();
    } finally {
      this.treeCallsRunning -= 1;
      this.treeQueue.shift()?.();
    }
  }

  /**
   * The tree of published documents of a collection.
   * @returns undefined when the user cannot read the tree.
   */
  tree(collectionId: string): Promise<NavigationNode[] | undefined> {
    let promise = this.trees.get(collectionId);
    if (!promise) {
      promise = this.limited(() => this.client.post<NavigationNode[]>("collections.documents", { id: collectionId }))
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
  async locate(document: Locatable): Promise<TreeLocation | undefined> {
    if (!document.collectionId) {
      return undefined;
    }
    return (await this.locationsOf(document.collectionId)).get(document.id);
  }

  /**
   * The readable location of a document: "collection › ancestor › parent".
   * The title of the document itself is not part of it.
   *
   * The tree is read only when it can add something: for a published document that has a parent.
   * Drafts, archived and deleted documents are not in the tree, so only the collection name is returned for them.
   * When the tree cannot be read, the collection name is still returned.
   *
   * @returns undefined when the document has no collection or the user cannot read the collection.
   */
  async breadcrumb(document: Locatable): Promise<string | undefined> {
    if (!document.collectionId) {
      return undefined;
    }
    const collection = await this.collection(document.collectionId);
    if (!collection) {
      return undefined;
    }
    const inTree = document.publishedAt !== null && !document.archivedAt && !document.deletedAt;
    const name = displayTitle(collection.name);
    if (!inTree || document.parentDocumentId === null) {
      return name;
    }
    const location = await this.locate(document).catch(() => undefined);
    return [name, ...(location?.ancestors ?? []).map(displayTitle)].join(" › ");
  }
}

/** The url id of a document or collection, from the `urlId` field or, when that is missing, from the URL. */
export function shortId(item: { urlId?: string; url?: string; id: string }): string {
  return item.urlId ?? urlIdFromUrl(item.url) ?? item.id;
}
