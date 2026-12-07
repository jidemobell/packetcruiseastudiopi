import assert from "node:assert/strict";
import test from "node:test";

import { InMemoryRateLimiter } from "../src/rate-limiter.js";

test("rate limiter refills continuously and reports a retry delay", () => {
  let now = 0;
  const limiter = new InMemoryRateLimiter({
    limit: 2,
    windowMs: 1000,
    now: () => now,
  });

  assert.equal(limiter.consume("client-a").allowed, true);
  assert.equal(limiter.consume("client-a").allowed, true);
  assert.deepEqual(limiter.consume("client-a"), {
    allowed: false,
    retryAfterSeconds: 1,
  });

  now = 500;
  assert.equal(limiter.consume("client-a").allowed, true);
});

test("rate limiter buckets are isolated by client and bounded", () => {
  const limiter = new InMemoryRateLimiter({
    limit: 1,
    windowMs: 1000,
    maxClients: 1,
  });

  assert.equal(limiter.consume("client-a").allowed, true);
  assert.equal(limiter.consume("client-b").allowed, false);
  assert.equal(limiter.consume("client-a").allowed, false);
});
