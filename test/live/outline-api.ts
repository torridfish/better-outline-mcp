import { liveConfig, liveToken } from "./env.js";

/** Calls the Outline API directly, for setup and checks in live tests. */
export async function api<T = any>(endpoint: string, payload: object): Promise<T> {
  const response = await fetch(`${liveConfig().publicUrl}/api/${endpoint}`, {
    method: "POST",
    headers: { authorization: `Bearer ${liveToken}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const json = await response.json();
  if (!response.ok) {
    throw new Error(`${endpoint} failed with HTTP ${response.status}: ${json.message ?? ""}`);
  }
  return json.data as T;
}

/**
 * Creates a published document in the personal collection of the token owner, for tests that write.
 * Call the returned function after the tests to move it to the trash.
 */
export async function createTestDocument(title: string, text: string): Promise<{ id: string; urlId: string; trash: () => Promise<void> }> {
  const document = await api<{ id: string; urlId: string }>("documents.create", {
    collectionId: "personal",
    title: `better-outline-mcp live test: ${title}`,
    text,
    publish: true,
  });
  return { id: document.id, urlId: document.urlId, trash: async () => void (await api("documents.delete", { id: document.id })) };
}
