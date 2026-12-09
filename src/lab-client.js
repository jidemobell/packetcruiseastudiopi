function parseRunnerUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
      url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash) {
    throw new Error("LAB_RUNNER_URL must be an HTTP loopback URL");
  }
  return url;
}

export function createLabRunnerClient({
  baseUrl = process.env.LAB_RUNNER_URL || "http://127.0.0.1:8788",
  token = process.env.LAB_RUNNER_TOKEN,
  fetchImpl = fetch,
} = {}) {
  const url = parseRunnerUrl(baseUrl);
  if (typeof token !== "string" || Buffer.byteLength(token) < 32) {
    throw new Error("LAB_RUNNER_TOKEN must contain at least 32 bytes");
  }

  async function request(path, { method, body, readJson = false } = {}) {
    const response = await fetchImpl(new URL(path, url), {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(70_000),
    });
    if (!response.ok) {
      throw new Error(`Lab runner request failed with status ${response.status}`);
    }
    return readJson ? response.json() : undefined;
  }

  return {
    create(ticketId, topology) {
      return request("/internal/labs", {
        method: "POST",
        body: { ticketId, topology },
      });
    },
    console(ticketId, deviceId, command) {
      return request(`/internal/labs/${encodeURIComponent(ticketId)}/console`, {
        method: "POST",
        body: { deviceId, command },
        readJson: true,
      });
    },
    destroy(ticketId) {
      return request(`/internal/labs/${encodeURIComponent(ticketId)}`, {
        method: "DELETE",
      });
    },
    cleanupStale() {
      return request("/internal/cleanup", { method: "POST" });
    },
  };
}
