// tests/mocks/auth.mjs
// Stubbed NextAuth `auth()` — tests configure the active session via
// __setSession(). Everything else returned from "@/lib/auth" is a no-op shim
// the route handlers don't actually call.

let _session = null;
let _authCalls = [];

export function __setSession(session) {
  _session = session;
}

export function __resetSession() {
  _session = null;
  _authCalls = [];
}

export function __getAuthCalls() {
  return [..._authCalls];
}

export function auth(...args) {
  if (typeof args[0] === "function") {
    _authCalls.push({ type: "wrap" });
    const routeHandler = args[0];
    return async (request, context) => {
      request.auth = _session;
      const response = await routeHandler(request, context);
      if (_session && response && typeof response === "object") {
        response.headers = {
          ...(response.headers ?? {}),
          "x-test-authjs-session-refreshed": "1",
        };
      }
      return response;
    };
  }

  _authCalls.push({ type: "read" });
  return Promise.resolve(_session);
}

export const GET = () => {};
export const POST = () => {};
export const handlers = { GET, POST };
export const signIn = async () => {};
export const signOut = async () => {};
