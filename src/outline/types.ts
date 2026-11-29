/** The fields of Outline API objects that this server reads. The API returns more. */

export interface OutlineUserRef {
  id: string;
  name: string;
}

export interface OutlineDocument {
  id: string;
  /** A path such as "/doc/gcg-study-MUGzqqut4E". */
  url: string;
  urlId: string;
  title: string;
  text?: string;
  icon?: string | null;
  collectionId: string | null;
  parentDocumentId: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  archivedAt: string | null;
  deletedAt: string | null;
  createdBy?: OutlineUserRef | null;
  updatedBy?: OutlineUserRef | null;
  collaboratorIds?: string[];
  revision: number;
  templateId?: string | null;
  tasks?: { completed: number; total: number };
}

export interface OutlineSearchResult {
  ranking?: number;
  /** A snippet in which matches are wrapped in <b> tags. */
  context?: string;
  document: OutlineDocument;
}

export interface OutlineCollection {
  id: string;
  /** A path such as "/collection/music-D2vpoD4pxc". */
  url: string;
  urlId: string;
  name: string;
  description?: string | null;
  icon?: string | null;
  color?: string | null;
  permission?: string | null;
  archivedAt?: string | null;
  isPersonal?: boolean;
}

/** One node of the published document tree of a collection (`collections.documents`). */
export interface NavigationNode {
  id: string;
  url: string;
  title: string;
  icon?: string | null;
  children: NavigationNode[];
}
