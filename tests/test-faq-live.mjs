import { generateNow } from "@/lib/seo-agent/dispatcher";
import { prisma } from "@/lib/prisma";
const CID = "b728b2c3-e795-485b-8693-32912d2acab4";
const t0 = Date.now();
const job = await generateNow(CID, { trigger: "faq-live-test" });
console.log("STATUS:", job.status, "|", ((Date.now()-t0)/1000).toFixed(0)+"s", "| quality:", job.qualityScore);
console.log("topic:", job.topic);
console.log("primaries:", JSON.stringify(job.brief?.primaryKeywords));
if (job.error) console.log("error:", job.error.slice(0, 200));
if (job.blogId) {
  const faqs = await prisma.wehowareBlogFaq.findMany({ where: { blogId: job.blogId }, orderBy: { displayOrder: "asc" } });
  console.log("FAQ ROWS:", faqs.length);
  for (const f of faqs) {
    console.log(`  Q${f.displayOrder}: ${f.question}`);
    console.log(`    A: ${f.answer.slice(0, 130)}`);
  }
}
process.exit(0);
