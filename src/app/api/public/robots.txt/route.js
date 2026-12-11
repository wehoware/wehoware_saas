/**
 * GET /api/public/robots.txt?base=<https://clientsite.com>&clientId=<id>
 * Sensible robots.txt pointing at the dynamic sitemap.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const base = (searchParams.get("base") || "").replace(/\/$/, "");
  const clientId = searchParams.get("clientId") || process.env.NEXT_PUBLIC_CLIENT_ID;
  if (!base) return new Response("base param required", { status: 400 });
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://www.app.wehoware.ca";
  const body = `User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api\n\nSitemap: ${appUrl}/api/public/sitemap.xml?clientId=${clientId}&base=${encodeURIComponent(base)}\n`;
  return new Response(body, { headers: { "Content-Type": "text/plain", "Cache-Control": "public, max-age=86400" } });
}
