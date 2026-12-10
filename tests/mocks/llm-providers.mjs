// tests/mocks/llm-providers.mjs
// Stub for @/lib/llm-providers/index — callLLM returns a canned response
// so the analyser pipeline can be imported without pulling in real provider deps.

// Tests may program a sequence of responses; the default is the original stub.
const programmed = [];
export function __programResponse(content) { programmed.push(content); }
export function __resetProgrammed() { programmed.length = 0; }

export async function callLLM() {
  if (programmed.length > 0) {
    const content = programmed.shift();
    return { content, tokensUsed: 10, provider: "mock", model: "mock-model" };
  }
  return {
    content: '{"issues":[],"suggestions":[]}',
    tokensUsed: 0,
    provider: "mock",
    model: "mock-model",
  };
}

export class AllProvidersExhaustedError extends Error {
  constructor(message = "All providers exhausted") {
    super(message);
    this.name = "AllProvidersExhaustedError";
  }
}
