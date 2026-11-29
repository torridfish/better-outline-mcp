import type { NavigationNode, OutlineCollection, OutlineDocument } from "../src/outline/types.js";

export const ids = {
  music: "480fd99a-1031-4e72-b6bc-1aad0aecf9e1",
  school: "7273c2fa-f7fb-4763-946f-aba37cbed33f",
  guitar: "aa59e7ae-f160-405a-a2b3-3e1bce01ab55",
  note: "a9c11648-5e73-4325-88ed-df30cc7b633b",
  day: "a3e31885-18c0-4ffd-b33b-2ba6f373d1ad",
  gcg: "7f0c4d8a-ca82-4fcf-86d2-077e1ae6c82d",
  draft: "bd7baf67-dae1-449d-9670-83a3879223eb",
  user: "11111111-1111-4111-8111-111111111111",
  other: "33333333-3333-4333-8333-333333333333",
};

export const collections: OutlineCollection[] = [
  { id: ids.music, url: "/collection/music-D2vpoD4pxc", urlId: "D2vpoD4pxc", name: "music", permission: "read", ownerId: null },
  { id: ids.school, url: "/collection/school-Sch00lAbcd", urlId: "Sch00lAbcd", name: "school", permission: "read", ownerId: null },
];

/** Policies as Outline returns them: the user may create documents in both collections. */
export const collectionPolicies = collections.map((collection) => ({ id: collection.id, abilities: { read: true, createDocument: ["membership-1"] as boolean | string[] } }));

export const musicTree: NavigationNode[] = [
  {
    id: ids.guitar,
    url: "/doc/guitar-mKdTAojAQw",
    title: "guitar",
    children: [
      {
        id: ids.note,
        url: "/doc/note-xx1Ea07nhJ",
        title: "note",
        children: [{ id: ids.day, url: "/doc/2026-11-28-cOEBRahSNV", title: "2026-11-28", children: [] }],
      },
    ],
  },
];

export function document(overrides: Partial<OutlineDocument> = {}): OutlineDocument {
  return {
    id: ids.day,
    url: "/doc/2026-11-28-cOEBRahSNV",
    urlId: "cOEBRahSNV",
    title: "2026-11-28",
    text: "Practice notes.\n",
    collectionId: ids.music,
    parentDocumentId: ids.note,
    createdAt: "2026-11-28T01:00:00.000Z",
    updatedAt: "2026-11-29T04:37:17.610Z",
    publishedAt: "2026-11-28T01:00:01.000Z",
    archivedAt: null,
    deletedAt: null,
    createdBy: { id: ids.user, name: "Test User" },
    updatedBy: { id: ids.other, name: "Other User" },
    collaboratorIds: [ids.user],
    revision: 24,
    tasks: { completed: 0, total: 0 },
    ...overrides,
  };
}

/** Routes for the collection list and the tree of the music collection. */
export const workspaceRoutes = {
  "/api/collections.list": () => new Response(JSON.stringify({ data: collections, policies: collectionPolicies, pagination: { limit: 100, offset: 0, total: collections.length } }), { status: 200 }),
  "/api/collections.info": (body: { id: string }) => {
    const found = collections.find((collection) => collection.id === body.id || collection.urlId === body.id);
    return found
      ? new Response(JSON.stringify({ data: found, policies: collectionPolicies.filter((policy) => policy.id === found.id) }), { status: 200 })
      : new Response(JSON.stringify({ ok: false, error: "not_found", message: "Collection not found" }), { status: 404 });
  },
  "/api/collections.documents": (body: { id: string }) => (body.id === ids.music ? musicTree : []),
};
