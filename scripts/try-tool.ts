// Calls one tool against a real Outline and prints the result, to inspect the output that a model gets.
// Usage: OUTLINE_PUBLIC_URL=... OUTLINE_TOKEN=... npx tsx scripts/try-tool.ts <tool> '<json arguments>' ['<json arguments>' ...]
import { liveEnabled } from "../test/live/env.js";
import { liveTool } from "../test/live/tool.js";

const [tool, ...argumentSets] = process.argv.slice(2);
if (!tool || !liveEnabled) {
  console.error("Usage: OUTLINE_PUBLIC_URL=... OUTLINE_TOKEN=... npx tsx scripts/try-tool.ts <tool> '<json arguments>' ...");
  process.exit(2);
}
for (const json of argumentSets.length > 0 ? argumentSets : ["{}"]) {
  const result = await liveTool(tool, JSON.parse(json));
  console.log(`>>> ${tool} ${json} | ${result.text.length} characters${result.isError ? " | isError" : ""}`);
  console.log(`${result.text}\n`);
}
process.exit(0);
