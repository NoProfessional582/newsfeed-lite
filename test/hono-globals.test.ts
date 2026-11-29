import { test } from "node:test";
import assert from "node:assert/strict";
import { getRequestListener } from "@hono/node-server";

test("getRequestListener can leave the global Request and Response intact", () => {
  const originalRequest = globalThis.Request;
  const originalResponse = globalThis.Response;

  getRequestListener(() => new Response(), { overrideGlobalObjects: false });

  assert.equal(globalThis.Request, originalRequest);
  assert.equal(globalThis.Response, originalResponse);
});
