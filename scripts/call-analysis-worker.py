#!/usr/bin/env python3
"""
call-analysis-worker.py — zero-cost AI call analysis worker.

Runs on the user's own AI server. Pulls unanalyzed answered calls from the
Wehoware SaaS, transcribes them with LOCAL whisper, analyzes the transcript
with the LOCAL LLM (vLLM qwen or ollama), and posts results back. Every
connection is outbound — no tunnel/firewall changes needed.

Setup:
  pip3 install requests
  # copy this file anywhere on the AI server, set the env vars below
  # (a .env file in the same directory also works — see load_env)

Run modes:
  python3 call-analysis-worker.py --once      process one batch and exit (cron)
  python3 call-analysis-worker.py             continuous loop (systemd service)

Env vars:
  SAAS_BASE       default https://www.app.wehoware.ca
  SAAS_TOKEN      REQUIRED — the CRON_SECRET value from Amplify env
  CLIENT_ID       default the RapidFix client id below
  (RingCentral access is automatic — the SaaS pending endpoint mints a
  short-lived token with each batch, so no RC credentials live here.)
  WHISPER_URL     default http://localhost:9000  (faster-whisper-server)
  WHISPER_MODEL   default medium  (small is faster, large-v3 more accurate)
  LLM_URL         default http://localhost:18020/v1  (vLLM; ollama: :11434/v1)
  LLM_API_KEY     default wehoware-vllm-2026  (ollama accepts anything)
  LLM_MODEL       default qwen4-35b-a3b
  BATCH_SIZE      default 5
  IDLE_SLEEP      seconds between empty polls, default 120
"""
import json
import os
import sys
import time
import traceback

try:
    import requests
except ImportError:
    print("missing dependency: pip3 install requests")
    sys.exit(1)

# --- tiny .env loader (KEY=VALUE lines, no quotes needed) -------------------
def load_env():
    env_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
    if not os.path.exists(env_path):
        return
    with open(env_path) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())

load_env()

SAAS_BASE = os.environ.get("SAAS_BASE", "https://www.app.wehoware.ca").rstrip("/")
SAAS_TOKEN = os.environ.get("SAAS_TOKEN", "")
CLIENT_ID = os.environ.get("CLIENT_ID", "fce75c6e-733c-4f25-a0dd-bf067cdb6bcb")
RC_SERVER = os.environ.get("RC_SERVER", "https://platform.ringcentral.com")
RC_CLIENT_ID = os.environ.get("RC_CLIENT_ID", "")
RC_CLIENT_SECRET = os.environ.get("RC_CLIENT_SECRET", "")
RC_JWT = os.environ.get("RC_JWT", "")
WHISPER_URL = os.environ.get("WHISPER_URL", "http://localhost:9000").rstrip("/")
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "medium")
LLM_URL = os.environ.get("LLM_URL", "http://localhost:18020/v1").rstrip("/")
LLM_API_KEY = os.environ.get("LLM_API_KEY", "wehoware-vllm-2026")
LLM_MODEL = os.environ.get("LLM_MODEL", "qwen4-35b-a3b")
BATCH_SIZE = int(os.environ.get("BATCH_SIZE", "5"))
IDLE_SLEEP = int(os.environ.get("IDLE_SLEEP", "120"))
MAX_TRANSCRIPT_CHARS = 4000

ANALYSIS_PROMPT = """You are analyzing a phone-call transcript for an auto repair shop. The transcript has NO speaker labels — infer who is the shop employee vs the caller from content (the employee answers for the shop, offers appointments, quotes prices).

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
- "employee_note": ONE sentence assessing how the employee handled the call — tone, helpfulness, whether they tried to win the job (max 150 chars)."""

_rc_token = {"value": None}


def log(msg):
    print(time.strftime("[%Y-%m-%d %H:%M:%S]"), msg, flush=True)


def rc_access_token():
    # The pending endpoint response carries a fresh token minted by the SaaS.
    if not _rc_token["value"]:
        raise RuntimeError("no rc token yet — fetch pending batch first")
    return _rc_token["value"]


def download_recording(url, token):
    for candidate in (url, f"{url}/content"):
        try:
            res = requests.get(candidate, headers={"Authorization": f"Bearer {token}"}, timeout=120, stream=True)
            if not res.ok:
                continue
            ctype = res.headers.get("content-type", "")
            if "audio" not in ctype and "octet-stream" not in ctype and candidate == url:
                continue  # metadata json — try /content
            data = res.content
            if len(data) > 1000:
                return data
        except Exception:
            continue
    return None


def transcribe(audio_bytes):
    files = {"file": ("recording.mp3", audio_bytes, "audio/mpeg")}
    data = {"model": WHISPER_MODEL, "response_format": "json"}
    res = requests.post(f"{WHISPER_URL}/v1/audio/transcriptions", files=files, data=data, timeout=600)
    res.raise_for_status()
    text = (res.json().get("text") or "").strip()
    if not text:
        raise ValueError("empty transcript")
    return text


def analyze(transcript):
    res = requests.post(
        f"{LLM_URL}/chat/completions",
        headers={"Authorization": f"Bearer {LLM_API_KEY}", "Content-Type": "application/json"},
        json={
            "model": LLM_MODEL,
            "messages": [
                {"role": "system", "content": ANALYSIS_PROMPT},
                {"role": "user", "content": f"Transcript:\n{transcript[:MAX_TRANSCRIPT_CHARS]}"},
            ],
            "temperature": 0.1,
            "max_tokens": 1200,
            "chat_template_kwargs": {"enable_thinking": False},
        },
        timeout=300,
    )
    res.raise_for_status()
    content = res.json()["choices"][0]["message"]["content"] or ""
    cleaned = content.replace("```json", "").replace("```", "").strip()
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start < 0 or end <= start:
        raise ValueError(f"no JSON in llm response: {content[:120]}")
    return json.loads(cleaned[start : end + 1])


def saas_headers():
    return {"Authorization": f"Bearer {SAAS_TOKEN}", "Content-Type": "application/json"}


def post_result(call_id, payload):
    payload["callEventId"] = call_id
    res = requests.post(f"{SAAS_BASE}/api/call-analysis/results", headers=saas_headers(), json=payload, timeout=30)
    if not res.ok:
        log(f"  ! result post failed {res.status_code}: {res.text[:120]}")


FAILCOUNT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".failcounts.json")


def _failcounts():
    try:
        with open(FAILCOUNT_PATH) as f:
            return json.load(f)
    except Exception:
        return {}


def _save_failcounts(d):
    try:
        with open(FAILCOUNT_PATH, "w") as f:
            json.dump(d, f)
    except Exception:
        pass


def failcount_bump(cid):
    d = _failcounts()
    d[cid] = d.get(cid, 0) + 1
    _save_failcounts(d)
    return d[cid]


def failcount_clear(cid):
    d = _failcounts()
    if cid in d:
        del d[cid]
        _save_failcounts(d)


def process_batch():
    res = requests.get(
        f"{SAAS_BASE}/api/call-analysis/pending",
        headers=saas_headers(),
        params={"clientId": CLIENT_ID, "limit": BATCH_SIZE},
        timeout=30,
    )
    res.raise_for_status()
    payload = res.json()
    if payload.get("rcToken"):
        _rc_token["value"] = payload["rcToken"]
    calls = payload.get("calls", [])
    if not calls:
        return 0
    log(f"batch: {len(calls)} calls")
    done = 0
    for call in calls:
        cid = call["id"]
        try:
            token = rc_access_token()
            audio = download_recording(call["recordingUrl"], token)
            if not audio:
                post_result(cid, {"error": "audio download failed"})
                log(f"  {cid[:8]}: audio download failed — marked")
                continue
            log(f"  {cid[:8]}: {len(audio) // 1024}KB audio, transcribing…")
            transcript = transcribe(audio)
            log(f"  {cid[:8]}: transcribed, analyzing…")
            result = analyze(transcript)
            post_result(cid, {
                "transcript": transcript[:6000],
                "summary": result.get("summary", ""),
                "verdict": result.get("verdict", "other"),
                "confidence": result.get("confidence"),
                "score": result.get("score"),
                "goods": result.get("goods") if isinstance(result.get("goods"), list) else [],
                "bads": result.get("bads") if isinstance(result.get("bads"), list) else [],
                "improvement": result.get("improvement", ""),
                "outcomeDetail": result.get("outcome_detail", ""),
                "offeredBooking": result.get("offered_booking") is True,
                "employeeNote": result.get("employee_note", ""),
            })
            failcount_clear(cid)
            done += 1
            # privacy: no verdicts, no content metadata in server-side logs —
            # this box is compute-only, all analysis lives in the SaaS database
            log(f"  {cid[:8]}: done")
        except Exception as e:
            log(f"  {cid[:8]}: error {str(e)[:150]}")
            # transient failures (whisper/llm down) stay pending and retry —
            # but only up to 3 strikes, then the call is marked errored so a
            # broken recording can't burn GPU tokens forever. The dashboard
            # re-analyze button is the manual reset.
            if failcount_bump(cid) >= 3:
                post_result(cid, {"error": f"analysis failed 3 times: {str(e)[:120]}"})
                log(f"  {cid[:8]}: 3 strikes — marked errored, use re-analyze to retry")
    return done


def main():
    if not SAAS_TOKEN:
        print("SAAS_TOKEN is required (the CRON_SECRET value from Amplify env)")
        sys.exit(1)
    once = "--once" in sys.argv
    log(f"worker starting (once={once}) whisper={WHISPER_URL} llm={LLM_URL} model={LLM_MODEL}")
    while True:
        try:
            n = process_batch()
            if once:
                log(f"batch complete: {n} analyzed")
                return
            if n == 0:
                time.sleep(IDLE_SLEEP)
        except KeyboardInterrupt:
            return
        except Exception:
            log("batch error:\n" + traceback.format_exc(limit=3))
            if once:
                sys.exit(1)
            time.sleep(60)


if __name__ == "__main__":
    main()
