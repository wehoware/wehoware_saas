/**
 * POST /api/v1/seo-agent/generate — manually trigger one generation run
 * for the active client (bypasses schedule/caps deliberately — it is the
 * human clicking the button).
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../utils/auth-middleware";
import { generateNow } from "@/lib/seo-agent/dispatcher";

export const POST = withAuth(async (request) => {
  const clientId = request.user?.activeClientId;
  if (!clientId) {
    return NextResponse.json({ error: "Active client context required" }, { status: 400 });
  }
  try {
    const job = await generateNow(clientId, { trigger: "manual" });
    return NextResponse.json({ job }, { status: 201 });
  } catch (err) {
    console.error("[seo-agent generate] error:", err);
    return NextResponse.json({ error: err.message || "Generation failed" }, { status: 500 });
  }
}, { allowedRoles: ["admin", "employee"] });
