/**
 * GET /api/public/sitemap.xml?clientId=<id>&base=<https://clientsite.com>
 * Dynamic sitemap for a client's published content. Client websites proxy or
 * redirect their /sitemap.xml here — always fresh, zero client-side code.
 */
import { prisma } from "@/lib/prisma";

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const clientId = searchParams.get("clientId") || process.env.NEXT_PUBLIC_CLIENT_ID;
  const base = (searchParams.get("base") || "").replace(/\/$/, "");
  if (!clientId || !base) {
    return new Response("clientId and base params required", { status: 400 });
  }
  const [blogs, services] = await Promise.all([
    prisma.wehowareBlog.findMany({
      where: { clientId, status: "Published" },
      select: { slug: true, updatedAt: true },
      orderBy: { updatedAt: "desc" },
    }),
    prisma.wehowareService.findMany({
      where: { clientId, status: "active" },
      select: { slug: true, updatedAt: true },
    }).catch(() => []),
  ]);
  const url = (loc, lastmod, priority) =>
    `  <url><loc>${loc}</loc><lastmod>${lastmod.toISOString().slice(0, 10)}</lastmod><priority>${priority}</priority></url>`;
  const entries = [
    url(base, new Date(), "1.0"),
    ...services.map((s) => url(`${base}/services/${s.slug}`, s.updatedAt, "0.8")),
    ...blogs.map((b) => url(`${base}/blog/${b.slug}`, b.updatedAt, "0.7")),
  ];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</urlset>`;
  return new Response(xml, { headers: { "Content-Type": "application/xml", "Cache-Control": "public, max-age=3600" } });
}
