/**
 * GET /api/v1/crm/lists/[id]/contacts — resolve list members. Smart lists
 * evaluate live; static lists return their membership rows. One endpoint,
 * one shape — the UI never cares which kind of list it is.
 *
 * POST /api/v1/crm/lists/preview-smart is not needed: pass ?preview=true
 * with rules in the body of a POST here only while creating. For simplicity
 * the preview flow uses GET on an unsaved rule set via the evaluate endpoint
 * in the list builder (client-side validation + this endpoint after save).
 */
import { NextResponse } from "next/server";
import { withAuth } from "../../../../../utils/auth-middleware";
import { resolveListContacts } from "@/lib/crm-smartlists.js";

function resolveClientId(user) {
  if (user.role === "client") return user.clientId ?? null;
  if (["employee", "admin"].includes(user.role)) return user.activeClientId ?? null;
  return null;
}

export const GET = withAuth(async (request, { params }) => {
  try {
    const { prisma, user } = request;
    const clientId = resolveClientId(user);
    const { id } = await params;

    const list = await prisma.wehowareCrmContactList.findFirst({
      where: { id, clientId },
    });
    if (!list) return NextResponse.json({ error: "List not found" }, { status: 404 });

    const contacts = await resolveListContacts(list, { take: 500 });
    return NextResponse.json({
      data: contacts.map((c) => ({
        id: c.id,
        first_name: c.firstName,
        last_name: c.lastName,
        email: c.email,
        phone: c.phone,
        company: c.company,
        status: c.status,
        type: c.type,
        source: c.source,
        score: c.score,
        tags: c.tags,
      })),
      meta: { count: contacts.length, is_smart: Boolean(list.isSmart) },
    });
  } catch (err) {
    console.error("[GET /api/v1/crm/lists/[id]/contacts]", err);
    return NextResponse.json({ error: "Failed to resolve list contacts" }, { status: 500 });
  }
}, { allowedRoles: ["client", "employee", "admin"] });
