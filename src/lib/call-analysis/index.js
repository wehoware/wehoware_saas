/**
 * call-analysis/index.js — fully private, zero-marginal-cost pipeline.
 *
 * Two-pass architecture running entirely on the user's own AI server:
 *
 *   pass 1: whisper (faster-whisper-server, OpenAI-compatible) transcribes
 *           the RingCentral recording — text models cannot hear, this is the
 *           only physically valid way to transcribe at zero cost.
 *   pass 2: qwen3.8-27b on the vLLM server reads the transcript and returns
 *           the analysis JSON: summary, verdict, and employee-quality signals.
 *           Both directions are analyzed — outbound staff behavior matters
 *           as much as inbound handling.
 *
 * Both services sit behind Cloudflare Access; requests authenticate with the
 * CF-Access-Client-Id/Secret service-token headers when configured.
 *
 * Env contract (Amplify):
 *   WHISPER_BASE_URL          e.g. https://whisper.wehoware.ca
 *   WHISPER_MODEL             default "medium" (plenty for 8kHz phone audio)
 *   PRIVATE_AI_BASE_URL       e.g. https://ai.wehoware.ca/v1
 *   PRIVATE_AI_API_KEY        the vLLM key
 *   PRIVATE_AI_MODEL          default "qwen3.8-27b"
 *   CF_ACCESS_CLIENT_ID       optional — Cloudflare Access service token
 *   CF_ACCESS_CLIENT_SECRET   optional — Cloudflare Access service token
 *
 * The verdict is a SECOND source of truth on conversion: verdict=booked with
 * no ShopMonkey order means the shop took a booking but never opened the
 * order — money leaking, surfaced in the UI as a missed opportunity.
 */
import { prisma } from "@/lib/prisma";

const WHISPER_MODEL = process.env.WHISPER_MODEL || "medium";
const LLM_MODEL = process.env.PRIVATE_AI_MODEL || "qwen3.8-27b";
const MAX_AUDIO_BYTES = 18 * 1024 * 1024;
const MIN_DURATION_SEC = 20;
const MAX_TRANSCRIPT_CHARS = 4000;

function privateHeaders(extra = {}) {
  const headers = {
    // Cloudflare bot-fight (error 1010) kills non-browser signatures before
    // any auth runs — a browser UA is required for machine traffic to pass.
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    ...extra,
  };
  if (process.env.CF_ACCESS_CLIENT_ID) headers["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
  if (process.env.CF_ACCESS_CLIENT_SECRET) headers["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
  return headers;
}

function configMissing() {
  const missing = [];
  if (!process.env.WHISPER_BASE_URL) missing.push("WHISPER_BASE_URL");
  if (!process.env.PRIVATE_AI_BASE_URL) missing.push("PRIVATE_AI_BASE_URL");
  if (!process.env.PRIVATE_AI_API_KEY) missing.push("PRIVATE_AI_API_KEY");
  return missing;
}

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
        continue; // metadata JSON — keep looking
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 1000) return buf;
    } catch {
      // try next candidate
    }
  }
  return null;
}

// Pass 1 — whisper transcription (OpenAI-compatible /v1/audio/transcriptions,
// the faster-whisper-server contract).
async function transcribe(audioBuffer) {
  const base = process.env.WHISPER_BASE_URL.replace(/\/$/, "");
  // raw-bytes contract — the endpoint is our own CPU whisper server,
  // no multipart parsing on either side (kills a whole dependency-fragility class)
  const whisperAuth = process.env.WHISPER_API_KEY ? { Authorization: `Bearer ${process.env.WHISPER_API_KEY}` } : {};
  const res = await fetch(`${base}/v1/audio/transcriptions`, {
    method: "POST",
    headers: privateHeaders({ "Content-Type": "application/octet-stream", ...whisperAuth }),
    body: audioBuffer,
    signal: AbortSignal.timeout(240000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`whisper ${res.status}: ${errText.slice(0, 200)}`);
  }
  const json = await res.json();
  const text = (json.text || "").trim();
  if (!text) throw new Error("whisper returned empty transcript");
  return text;
}

const ANALYSIS_PROMPT = `You are analyzing a phone-call transcript for an auto repair shop. The transcript has NO speaker labels — infer who is the shop employee vs the caller from content (the employee answers for the shop, offers appointments, quotes prices).

The reader is a busy shop owner, not a mechanic or a data analyst. Use plain simple words. Be brief.

Respond with ONLY a JSON object (no markdown, no commentary) with these keys:
- "summary": ONE sentence — what the caller wanted and how the call ended (max 200 chars).
- "verdict": exactly one of: "booked" (customer committed to an appointment/visit or agreed to service), "estimate_requested" (customer asked for/was given a quote but no commitment), "price_shopping" (comparing prices, no real intent), "status_check" (existing customer checking on their vehicle), "spam" (telemarketing/scam/robocall), "wrong_number" (innocent misdial — person wanted a different business/person, no service intent), "vendor" (business/supplier/insurance call, not a customer), "other".
- "confidence": 0-100 how sure you are of the verdict.
- "score": integer 1-10 rating how well the EMPLOYEE handled the call — NOT the outcome. 10 = friendly, helpful, offered a booking, captured name/phone/vehicle details. 5 = answered questions but passive, never tried to win the job. 1 = rude, dismissive, or lost the customer through mishandling. For spam/wrong-number calls score only how professionally the employee ended it.
- "goods": array of up to 3 short phrases (max 8 words each) — specific things the employee did WELL. Empty array if nothing notable.
- "bads": array of up to 3 short phrases (max 8 words each) — specific mistakes or missed opportunities by the employee. Empty array if none.
- "improvement": ONE sentence — the single most important thing the employee should do better next time, in plain words. Empty string if the call was handled perfectly or there was no real customer interaction.
- "outcome_detail": if verdict is estimate_requested/price_shopping/other, ONE short phrase WHY it did not book (e.g. "price too high", "wanted weekend appointment", "will call back"). Empty string if booked/not applicable.
- "offered_booking": true if the EMPLOYEE actively offered an appointment/time or asked when the customer wants to come in; false if they just answered questions or the customer drove the booking themselves.
- "employee_note": ONE sentence assessing how the employee handled the call — tone, helpfulness, whether they tried to win the job (max 150 chars).`;

// Pass 2 — qwen analysis over the transcript text.
async function analyzeTranscript(transcript) {
  const base = process.env.PRIVATE_AI_BASE_URL.replace(/\/$/, "");
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: privateHeaders({
      Authorization: `Bearer ${process.env.PRIVATE_AI_API_KEY}`,
      "Content-Type": "application/json",
    }),
    body: JSON.stringify({
      model: LLM_MODEL,
      messages: [
        { role: "system", content: ANALYSIS_PROMPT },
        { role: "user", content: `Transcript:\n${transcript.slice(0, MAX_TRANSCRIPT_CHARS)}` },
      ],
      temperature: 0.1,
      max_tokens: 600,
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`llm ${res.status}: ${errText.slice(0, 200)}`);
  }
  const json = await res.json();
  const text = json.choices?.[0]?.message?.content || "";
  const cleaned = text.replace(/```json|```/g, "").trim();
  // tolerate leading prose before the JSON object — local models do that
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("llm returned no JSON");
  return JSON.parse(cleaned.slice(start, end + 1));
}

const VALID_VERDICTS = new Set(["booked", "estimate_requested", "price_shopping", "status_check", "spam", "wrong_number", "vendor", "other"]);

/**
 * Analyze up to `limit` unanalyzed answered inbound calls that have recordings.
 * Called from the RingCentral sync with the source's access token. Progress is
 * saved per call, so partial batches across syncs converge on the backlog.
 */
export async function analyzeCallRecordings(clientId, accessToken, { limit = 5 } = {}) {
  const missing = configMissing();
  if (missing.length) return { skipped: true, reason: `private AI not configured — missing ${missing.join(", ")}` };

  const pending = await prisma.wehowareCallEvent.findMany({
    where: {
      clientId,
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

      const transcript = await transcribe(audio);
      const result = await analyzeTranscript(transcript);
      const verdict = VALID_VERDICTS.has(result.verdict) ? result.verdict : "other";

      await prisma.wehowareCallEvent.update({
        where: { id: call.id },
        data: {
          transcript: transcript.slice(0, 6000),
          aiSummary: typeof result.summary === "string" ? result.summary.slice(0, 500) : null,
          aiVerdict: verdict,
          aiAnalyzedAt: new Date(),
          aiDetails: {
            confidence: typeof result.confidence === "number" ? result.confidence : null,
            score: typeof result.score === "number" ? Math.max(1, Math.min(10, Math.round(result.score))) : null,
            goods: Array.isArray(result.goods) ? result.goods.filter((g) => typeof g === "string").slice(0, 3).map((g) => g.slice(0, 120)) : [],
            bads: Array.isArray(result.bads) ? result.bads.filter((b) => typeof b === "string").slice(0, 3).map((b) => b.slice(0, 120)) : [],
            improvement: typeof result.improvement === "string" ? result.improvement.slice(0, 250) : "",
            outcomeDetail: typeof result.outcome_detail === "string" ? result.outcome_detail.slice(0, 200) : "",
            offeredBooking: result.offered_booking === true,
            employeeNote: typeof result.employee_note === "string" ? result.employee_note.slice(0, 300) : "",
          },
        },
      });
      analyzed += 1;
    } catch (err) {
      errors.push({ id: call.id, error: String(err?.message || err).slice(0, 150) });
      // Mark analyzed on permanent-ish audio failures so we don't retry
      // forever — but not on whisper/llm errors, which may be transient.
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

/**
 * Analyze one specific call immediately — the on-demand path behind the
 * dashboard's "Analyze now" button. Same two-pass pipeline as the batch
 * worker; transcribes regardless of direction since a human explicitly asked.
 */
export async function analyzeOneCall(callEventId, accessToken) {
  const missing = configMissing();
  if (missing.length) return { skipped: true, reason: `private AI not configured — missing ${missing.join(", ")}` };

  const call = await prisma.wehowareCallEvent.findUnique({ where: { id: callEventId } });
  if (!call) return { error: "call not found" };
  if (!call.recordingUrl) return { error: "no recording on this call" };
  if ((call.durationSec || 0) < MIN_DURATION_SEC && !call.recordingUrl) {
    return { error: `too short to analyze (${call.durationSec || 0}s)` };
  }

  const audio = await downloadRecording(call.recordingUrl, accessToken);
  if (!audio) return { error: "recording audio unavailable" };
  if (audio.length > MAX_AUDIO_BYTES) return { error: "recording too large" };

  const transcript = await transcribe(audio);
  const result = await analyzeTranscript(transcript);
  const VALID = typeof VALID_VERDICTS !== "undefined" ? VALID_VERDICTS : new Set(["booked","estimate_requested","price_shopping","status_check","spam","wrong_number","vendor","other"]);
  const verdict = VALID.has(result.verdict) ? result.verdict : "other";

  await prisma.wehowareCallEvent.update({
    where: { id: call.id },
    data: {
      transcript: transcript.slice(0, 6000),
      aiSummary: typeof result.summary === "string" ? result.summary.slice(0, 500) : null,
      aiVerdict: verdict,
      aiAnalyzedAt: new Date(),
      aiDetails: {
        confidence: typeof result.confidence === "number" ? result.confidence : null,
        score: typeof result.score === "number" ? Math.max(1, Math.min(10, Math.round(result.score))) : null,
        goods: Array.isArray(result.goods) ? result.goods.filter((g) => typeof g === "string").slice(0, 3).map((g) => g.slice(0, 120)) : [],
        bads: Array.isArray(result.bads) ? result.bads.filter((b) => typeof b === "string").slice(0, 3).map((b) => b.slice(0, 120)) : [],
        improvement: typeof result.improvement === "string" ? result.improvement.slice(0, 250) : "",
        outcomeDetail: typeof result.outcome_detail === "string" ? result.outcome_detail.slice(0, 200) : "",
        offeredBooking: result.offered_booking === true,
        employeeNote: typeof result.employee_note === "string" ? result.employee_note.slice(0, 300) : "",
      },
    },
  });

  const record = await prisma.wehowareCallEvent.findUnique({
    where: { id: call.id },
    select: { transcript: true, aiVerdict: true, aiSummary: true, aiDetails: true, aiAnalyzedAt: true },
  });
  return { ok: true, verdict, summary: result.summary, record };
}

