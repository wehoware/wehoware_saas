import { upsertAgentSettings, getAgentSettings } from "@/lib/seo-agent/settings";
import { generateNow } from "@/lib/seo-agent/dispatcher";
const CID = "b728b2c3-e795-485b-8693-32912d2acab4";

// 1. Write structured keyword config through the real settings path
await upsertAgentSettings(CID, {
  seedKeywords: {
    primary: ["managed IT services", "cybersecurity for small business", "cloud migration"],
    secondary: ["IT support scarborough", "data backup", "phishing protection", "business continuity"],
    primaryPerPost: 1,
    secondaryPerPost: 2,
    mixing: "strict",
  },
});
const s = await getAgentSettings(CID);
console.log("SAVED keywordConfig:", JSON.stringify(s.keywordConfig));

// 2. Generate post #1 — real LLM, real DB
const t0 = Date.now();
const job1 = await generateNow(CID, { trigger: "kw-live-test" });
console.log("JOB1:", job1.status, "|", ((Date.now()-t0)/1000).toFixed(0)+"s");
console.log("  topic:", job1.topic);
console.log("  primaries:", JSON.stringify(job1.brief?.primaryKeywords), "| secondaries:", JSON.stringify(job1.brief?.secondaryKeywords));
console.log("  quality:", job1.qualityScore, "| error:", (job1.error||"-").slice(0,80));

// 3. Generate post #2 — rotation must pick a DIFFERENT primary
if (job1.status === "pending_approval" || job1.status === "published") {
  const job2 = await generateNow(CID, { trigger: "kw-live-test" });
  console.log("JOB2:", job2.status);
  console.log("  primaries:", JSON.stringify(job2.brief?.primaryKeywords), "(must differ from job1)");
  const rotated = job2.brief?.primaryKeywords?.[0] !== job1.brief?.primaryKeywords?.[0];
  console.log("  ROTATION:", rotated ? "WORKING — different primary" : "NOT rotating!");
}
process.exit(0);
