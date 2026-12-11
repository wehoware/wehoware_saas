import { generateNow } from "@/lib/seo-agent/dispatcher";
import { prisma } from "@/lib/prisma";
const CID = "b728b2c3-e795-485b-8693-32912d2acab4";
const t0 = Date.now();
const job = await generateNow(CID, { trigger: "humanize-test" });
console.log("STATUS:", job.status, "| quality:", job.qualityScore, "|", ((Date.now()-t0)/1000).toFixed(0)+"s");
if (job.error) console.log("error:", job.error.slice(0, 150));
if (job.blogId) {
  const blog = await prisma.wehowareBlog.findUnique({ where: { id: job.blogId } });
  const dashes = (blog.content.match(/[\u2014\u2013]/g) || []).length;
  const strongs = (blog.content.match(/<strong>/g) || []).length;
  console.log("em/en dashes in body:", dashes, "| <strong> count:", strongs);
  console.log("title:", blog.title);
  console.log("title has dash:", /[\u2014\u2013]/.test(blog.title));
  // sample: first 2 paragraphs
  const paras = blog.content.match(/<p>.*?<\/p>/gs) || [];
  console.log("--- first paragraph sample ---");
  console.log((paras[0] || "").slice(0, 400));
  console.log("--- keyword context sample ---");
  const idx = blog.content.indexOf("<strong>");
  console.log(idx >= 0 ? blog.content.slice(Math.max(0, idx - 80), idx + 150).replace(/\n/g, " ") : "none found");
}
process.exit(0);
