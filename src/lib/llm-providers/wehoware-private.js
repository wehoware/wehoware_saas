/**
 * Wehoware Private AI provider configuration.
 *
 * Private OpenAI-compatible server running at ai.wehoware.ca.
 * Models include qwen2.5:3b and other Ollama-hosted models.
 */

import { createProvider } from "./base.js";

const wehowarePrivateConfig = {
  name: "wehoware",
  displayName: "Wehoware Private AI",
  baseUrl: process.env.WEHOWARE_AI_BASE_URL || "https://vllm.wehoware.ca/v1",
  apiKeyEnv: "WEHOWARE_AI_API_KEY",
  // Must match the served model name on the vLLM server — verify with
  // GET /v1/models after any server upgrade. Overridable per-client in the
  // DB (provider settings) or globally via WEHOWARE_DEFAULT_ANALYSIS_MODEL.
  analysisModel: "qwen4-35b-a3b",
  suggestionModel: "qwen4-35b-a3b",
  maxTokens: 12288, // qwen4-35b-a3b is a reasoning model — reasoning tokens
  // consume the same budget as output tokens; 4k truncates real posts,
  freeQuota: null,
  signupUrl: null,
  // ai.wehoware.ca sits behind Cloudflare Access. Machine-to-machine calls
  // must present a service token or Cloudflare redirects to its login page
  // before the request ever reaches vLLM. Create the token in Cloudflare
  // Zero Trust -> Access -> Service Auth, then set both env vars.
  extraHeaders() {
    const id = process.env.CF_ACCESS_CLIENT_ID;
    const secret = process.env.CF_ACCESS_CLIENT_SECRET;
    if (!id || !secret) return null;
    return {
      "CF-Access-Client-Id": id,
      "CF-Access-Client-Secret": secret,
    };
  },
};

export const wehowarePrivate = createProvider(wehowarePrivateConfig);

export default wehowarePrivate;
