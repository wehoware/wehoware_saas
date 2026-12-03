/**
 * call-analysis/index.js
 *
 * Listens to answered calls so you don't have to. Downloads the RingCentral
 * recording audio and runs a single-pass multimodal LLM analysis (Gemini via
 * OpenRouter — the same OPENROUTER_API_KEY the SaaS AI already uses):
 *
 *   transcript — speaker-labeled conversation text
 *   summary    — one line: what the caller wanted + outcome
 *   verdict    — booked | estimate_requested | price_shopping | status_check
 *                | spam | vendor | other
 *
 * The verdict is a SECOND source of truth on conversion: verdict=booked with
 * no ShopMonkey order means the shop took a booking but never opened the
 * order — money leaking, surfaced in the UI as a missed opportunity.
 */
import { prisma } from "@/lib/prisma";
import { getApiKey } from "@/lib/llm-providers";
import { decryptSecret } from "@/lib/crypto";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const MODEL = process.env.CALL_ANALYSIS_MODEL || "google/gemini-3.8-flash";
const MAX_AUDIO_BYTES = 18 * 1024 * 1024;
const MIN_DURATION_SEC = 20;

const PROMPT = `You are analyzing a phone call recording for an auto repair shop.
Respond with ONLY a JSON object (no markdown) with these keys:
- "transcript": speaker-labeled transcript, format "Speaker 1: ... / Speaker 2: ...". Keep it faithful; truncate beyond 4000 chars.
- "summary": ONE sentence — what the caller wanted and how the call ended (max 200 chars).
- "verdict": exactly one of: "booked" (customer committed to an appointment/visit or agreed to service), "estimate_requested" (customer asked for/was given a quote but no commitment), "price_shopping" (comparing prices, no real intent), "status_check" (existing customer checking on their vehicle), "spam" (telemarketing/scam/wrong number), "vendor" (business/supplier/insurance call, not a customer), "other".
- "confidence": 0-100 how sure you are of the verdict.
- "outcome_detail": if verdict is estimate_requested/price_shopping/other, ONE short phrase WHY it did not book (e.g. "price too high", "wanted weekend appointment", "will call back", "just asking hours"). Empty string if booked/not applicable.
- "offered_booking": true if the EMPLOYEE actively offered an appointment/time slot or asked when the customer wants to come in; false if they just answered questions or the customer drove the booking themselves.
- "employee_note": ONE sentence assessing how the employee handled the call — tone, helpfulness, whether they tried to win the job (max 150 chars).`;

async function downloadRecording(url, accessToken) {
  // RC detailed call-log recording.uri is the metadata resource; audio lives
  // at contentUri when present, else <uri>/content. Try in that order.
  const candidates = [url, `${url}/content`];
  for (const candidate of candidates) {
    try {
      const res = await fetch(candidate, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!res.ok) continue;
      const type = res.headers.get("content-type") || "";
      if (!type.includes("audio") && !type.includes("octet-stream") && candidates.length > 1 && candidate === url) {
        // metadata JSON — keep looking
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 1000) return buf;
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function analyzeAudio(audioBase64, apiKey) {
  const res = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: PROMPT },
            { type: "input_audio", input_audio: { data: audioBase64, format: "mp3" } },
          ],
        },
      ],
      response_format: { type: "json_object" },
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`OpenRouter ${res.status}: ${errText.slice(0, 200)}`);
  }
  const json = await res.json();
  const text = json.choices?.[0]?.message?.content || "";
  const cleaned = text.replace(/```json|```/g, "").trim();
  return JSON.parse(cleaned);
}

const VALID_VERDICTS = new Set(["booked", "estimate_requested", "price_shopping", "status_check", "spam", "vendor", "other"]);

/**
 * Analyze up to `limit` unanalyzed answered calls that have recordings.
 * Called from the RingCentral sync with the source's access token.
 */
async function resolveAnalysisKey(clientId) {
  try {
    const perClient = await getApiKey(clientId, "openrouter");
    if (perClient) return perClient;
  } catch {
    // fall through to platform lookup
  }
  try {
    const anyRow = await prisma.wehowareSeoLlmProvider.findFirst({
      where: { providerName: "openrouter", apiKeyEncrypted: { not: null } },
      orderBy: { updatedAt: "desc" },
      select: { apiKeyEncrypted: true },
    });
    if (anyRow?.apiKeyEncrypted) {
      const key = decryptSecret(anyRow.apiKeyEncrypted);
      if (key) return key;
    }
  } catch {
    // fall through to env
  }
  const envKey = process.env.OPENROUTER_API_KEY;
  return envKey && envKey.startsWith("sk-or-") ? envKey : null;
}

export async function analyzeCallRecordings(clientId, accessToken, { limit = 15 } = {}) {
  const apiKey = await resolveAnalysisKey(clientId);
  if (!apiKey) return { skipped: true, reason: "no openrouter key (set it in admin → SEO → LLM Providers)" };

  const pending = await prisma.wehowareCallEvent.findMany({
    where: {
      clientId,
      direction: "Inbound",
      missedCall: false,
      aiAnalyzedAt: null,
      recordingUrl: { not: null },
      durationSec: { gte: MIN_DURATION_SEC },
    },
    orderBy: { startTime: "desc" },
    take: limit,
    select: { id: true, recordingUrl: true, durationSec: true },
  });
  if (pending.length === 0) return { analyzed: 0 };

  let analyzed = 0;
  const errors = [];

  for (const call of pending) {
    try {
      const audio = await downloadRecording(call.recordingUrl, accessToken);
      if (!audio) throw new Error("audio download failed");
      if (audio.length > MAX_AUDIO_BYTES) throw new Error(`audio too large (${Math.round(audio.length / 1e6)}MB)`);

      const result = await analyzeAudio(audio.toString("base64"), apiKey);
      const verdict = VALID_VERDICTS.has(result.verdict) ? result.verdict : "other";

      await prisma.wehowareCallEvent.update({
        where: { id: call.id },
        data: {
          transcript: typeof result.transcript === "string" ? result.transcript.slice(0, 6000) : null,
          aiSummary: typeof result.summary === "string" ? result.summary.slice(0, 500) : null,
          aiVerdict: verdict,
          aiAnalyzedAt: new Date(),
          aiDetails: {
            confidence: typeof result.confidence === "number" ? result.confidence : null,
            outcomeDetail: typeof result.outcome_detail === "string" ? result.outcome_detail.slice(0, 200) : "",
            offeredBooking: result.offered_booking === true,
            employeeNote: typeof result.employee_note === "string" ? result.employee_note.slice(0, 300) : "",
          },
        },
      });
      analyzed += 1;
    } catch (err) {
      errors.push({ id: call.id, error: String(err?.message || err).slice(0, 150) });
      // Mark analyzed anyway on permanent-ish failures (bad audio) so we
      // don't burn tokens retrying forever — but only for download errors,
      // not API errors (those may be transient rate limits).
      if (String(err?.message || "").includes("audio")) {
        await prisma.wehowareCallEvent.update({
          where: { id: call.id },
          data: { aiAnalyzedAt: new Date(), aiVerdict: "other" },
        }).catch(() => {});
      }
    }
  }

  return { analyzed, pending: pending.length, errors: errors.length ? errors : undefined };
}
