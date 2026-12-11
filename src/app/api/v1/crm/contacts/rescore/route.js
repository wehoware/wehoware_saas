/**
 * POST /api/v1/crm/contacts/rescore — bulk-recompute lead scores for the
 * active client. Used by the "Recalculate scores" button.
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../utils/auth-middleware";
import { recomputeClientScores } from "@/lib/crm-scoring.js";

function resolveClientId(user) {
  if (user.role === "client") return user.clientId ?? null;
  if (["employee", "admin"].includes(user.role)) return user.activeClientId ?? null;
  return null;
}

export const POST = withAuth(async (request) => {
  try {
    const { user } = request;
    const clientId = resolveClientId(user);
    if (!clientId) return NextResponse.json({ error: "Active client context required" }, { status: 400 });

    const result = await recomputeClientScores(clientId);
    return NextResponse.json({ data: result });
  } catch (err) {
    console.error("[POST /api/v1/crm/contacts/rescore]", err);
    return NextResponse.json({ error: "Failed to recompute scores" }, { status: 500 });
  }
}, { allowedRoles: ["employee", "admin"] });
