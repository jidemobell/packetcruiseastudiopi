export class InMemoryRateLimiter {
  #buckets = new Map();
  #lastPrunedAt = Number.NEGATIVE_INFINITY;

  constructor({ limit, windowMs, maxClients = 10_000, now = Date.now } = {}) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("limit must be a positive integer");
    }
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new Error("windowMs must be greater than zero");
    }
    if (!Number.isInteger(maxClients) || maxClients < 1) {
      throw new Error("maxClients must be a positive integer");
    }

    this.limit = limit;
    this.windowMs = windowMs;
    this.maxClients = maxClients;
    this.now = now;
  }

  consume(clientId) {
    if (typeof clientId !== "string" || clientId.length === 0) {
      throw new Error("clientId must be a non-empty string");
    }

    const now = this.now();
    let bucket = this.#buckets.get(clientId);

    if (!bucket) {
      if (this.#buckets.size >= this.maxClients) this.#prune(now);
      if (this.#buckets.size >= this.maxClients) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(this.windowMs / 1000)),
        };
      }

      bucket = { tokens: this.limit, updatedAt: now };
      this.#buckets.set(clientId, bucket);
    }

    const elapsedMs = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(
      this.limit,
      bucket.tokens + (elapsedMs * this.limit) / this.windowMs,
    );
    bucket.updatedAt = now;

    if (bucket.tokens < 1) {
      const retryAfterMs = ((1 - bucket.tokens) * this.windowMs) / this.limit;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }

    bucket.tokens -= 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  #prune(now) {
    if (now - this.#lastPrunedAt < 30_000) return;
    this.#lastPrunedAt = now;

    for (const [clientId, bucket] of this.#buckets) {
      if (now - bucket.updatedAt >= this.windowMs) {
        this.#buckets.delete(clientId);
      }
    }
  }
}
