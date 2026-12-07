const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export class TurnstileUnavailableError extends Error {
  constructor(message = "Turnstile verification is unavailable") {
    super(message);
    this.name = "TurnstileUnavailableError";
  }
}

export function createTurnstileVerifier({
  secret,
  allowedHostnames = ["packetcruisestudio.pages.dev"],
  fetchImpl = fetch,
  timeoutMs = 5_000,
} = {}) {
  return async ({ token, remoteIp }) => {
    if (typeof secret !== "string" || secret.length === 0) {
      throw new TurnstileUnavailableError("Turnstile secret is not configured");
    }

    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp) body.set("remoteip", remoteIp);

    let response;
    try {
      response = await fetchImpl(VERIFY_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new TurnstileUnavailableError("Turnstile verification request failed");
    }

    if (!response.ok) {
      throw new TurnstileUnavailableError("Turnstile verification returned an error");
    }

    let result;
    try {
      result = await response.json();
    } catch {
      throw new TurnstileUnavailableError("Turnstile verification returned invalid JSON");
    }

    return result?.success === true &&
      allowedHostnames.includes(result.hostname) &&
      result.action === "queue_join";
  };
}
