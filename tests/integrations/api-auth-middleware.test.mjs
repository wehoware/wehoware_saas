import { test } from "node:test";
import assert from "node:assert/strict";
import { NextResponse } from "next/server";
import { withAuth } from "@/app/api/utils/auth-middleware";
import { makeRequest, seedAdmin, expectStatus } from "../harness.mjs";
import { __getAuthCalls } from "../mocks/auth.mjs";

test("withAuth uses the NextAuth route wrapper so JWT session refreshes reach the browser", async () => {
  seedAdmin();

  const wrapped = withAuth(async () => NextResponse.json({ ok: true }));
  assert.ok(
    __getAuthCalls().some((call) => call.type === "wrap"),
    "withAuth must compose auth((req) => ...) instead of only reading auth() server-side"
  );

  const res = await wrapped(makeRequest({}));
  expectStatus(res, 200);
  assert.equal(res.headers["x-test-authjs-session-refreshed"], "1");
  assert.equal(
    __getAuthCalls().some((call) => call.type === "read"),
    false,
    "withAuth should consume req.auth from the wrapper; direct auth() reads discard refreshed cookies"
  );
});

test("withAuth still rejects unauthenticated requests", async () => {
  seedAdmin();
  const wrapped = withAuth(async () => NextResponse.json({ ok: true }));

  const { __resetSession } = await import("../mocks/auth.mjs");
  __resetSession();

  const res = await wrapped(makeRequest({}));
  expectStatus(res, 401);
  assert.equal(res._body.error, "Unauthorized - Not authenticated");
});
