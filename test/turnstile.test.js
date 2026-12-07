import assert from "node:assert/strict";
import test from "node:test";

import {
  createTurnstileVerifier,
  TurnstileUnavailableError,
} from "../src/turnstile.js";

test("Turnstile verifier sends the secret, response token, and client IP", async () => {
  let requestUrl;
  let requestOptions;
  const verify = createTurnstileVerifier({
    secret: "server-secret",
    allowedHostnames: ["packetcruisestudio.pages.dev"],
    fetchImpl: async (url, options) => {
      requestUrl = url;
      requestOptions = options;
      return {
        ok: true,
        json: async () => ({
          success: true,
          hostname: "packetcruisestudio.pages.dev",
          action: "queue_join",
        }),
      };
    },
  });

  assert.equal(await verify({ token: "client-token", remoteIp: "203.0.113.8" }), true);
  assert.equal(
    requestUrl,
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
  );
  assert.equal(requestOptions.method, "POST");
  assert.equal(
    requestOptions.headers["content-type"],
    "application/x-www-form-urlencoded",
  );
  assert.deepEqual([...requestOptions.body.entries()], [
    ["secret", "server-secret"],
    ["response", "client-token"],
    ["remoteip", "203.0.113.8"],
  ]);
});

test("Turnstile verifier rejects the wrong hostname or action", async () => {
  const verify = createTurnstileVerifier({
    secret: "server-secret",
    allowedHostnames: ["packetcruisestudio.pages.dev"],
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        success: true,
        hostname: "untrusted.example",
        action: "other_action",
      }),
    }),
  });

  assert.equal(await verify({ token: "client-token" }), false);
});

test("Turnstile verifier fails closed when the secret is missing", async () => {
  const verify = createTurnstileVerifier({ secret: "" });

  await assert.rejects(
    verify({ token: "client-token" }),
    TurnstileUnavailableError,
  );
});

test("Turnstile verifier reports upstream failures instead of accepting", async () => {
  const verify = createTurnstileVerifier({
    secret: "server-secret",
    fetchImpl: async () => {
      throw new Error("network unavailable");
    },
  });

  await assert.rejects(
    verify({ token: "client-token" }),
    TurnstileUnavailableError,
  );
});
