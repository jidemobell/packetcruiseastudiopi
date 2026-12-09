import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export class QueueFullError extends Error {
  constructor() {
    super("The live lab queue is full");
    this.name = "QueueFullError";
  }
}

export class QueueTicketNotFoundError extends Error {
  constructor() {
    super("Queue ticket was not found");
    this.name = "QueueTicketNotFoundError";
  }
}

function hashToken(token) {
  return createHash("sha256").update(token).digest();
}

export class SessionQueue {
  #active = null;
  #waiting = [];
  #tickets = new Map();

  constructor({
    maxWaiting = 3,
    maxSessionMs = 30 * 60 * 1000,
    idleTimeoutMs = 10 * 60 * 1000,
    waitingIdleTimeoutMs = 10 * 60 * 1000,
    now = Date.now,
  } = {}) {
    if (!Number.isInteger(maxWaiting) || maxWaiting < 0) {
      throw new Error("maxWaiting must be a non-negative integer");
    }
    if (!Number.isFinite(maxSessionMs) || maxSessionMs <= 0) {
      throw new Error("maxSessionMs must be greater than zero");
    }
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
      throw new Error("idleTimeoutMs must be greater than zero");
    }
    if (!Number.isFinite(waitingIdleTimeoutMs) || waitingIdleTimeoutMs <= 0) {
      throw new Error("waitingIdleTimeoutMs must be greater than zero");
    }

    this.maxWaiting = maxWaiting;
    this.maxSessionMs = maxSessionMs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.waitingIdleTimeoutMs = waitingIdleTimeoutMs;
    this.now = now;
  }

  get activeTicketId() {
    return this.#active?.id ?? null;
  }

  get activeTopology() {
    return this.#active?.topology ?? null;
  }

  join({ topology = null } = {}) {
    this.expire();
    if (this.#active && this.#waiting.length >= this.maxWaiting) {
      throw new QueueFullError();
    }

    const token = randomBytes(32).toString("base64url");
    const now = this.now();
    const ticket = {
      id: randomUUID(),
      tokenHash: hashToken(token),
      state: this.#active ? "waiting" : "reserved",
      joinedAt: now,
      startedAt: null,
      lastActivityAt: now,
      topology,
    };

    if (ticket.state === "reserved") {
      this.#activate(ticket, now);
    } else {
      this.#waiting.push(ticket);
    }
    this.#tickets.set(ticket.id, ticket);

    return { ...this.#format(ticket), token };
  }

  getStatus(id, token) {
    this.expire();
    const ticket = this.#getAuthorizedTicket(id, token);
    return this.#format(ticket);
  }

  getTopology(id, token) {
    this.expire();
    return this.#getAuthorizedTicket(id, token).topology;
  }

  heartbeat(id, token) {
    this.expire();
    const ticket = this.#getAuthorizedTicket(id, token);
    ticket.lastActivityAt = this.now();
    return this.#format(ticket);
  }

  cancel(id, token) {
    this.expire();
    const ticket = this.#getAuthorizedTicket(id, token);

    if (ticket === this.#active) {
      this.#active = null;
      this.#tickets.delete(ticket.id);
      this.#promoteNext(this.now());
      return { cancelled: true, releasedSlot: true };
    }

    this.#waiting = this.#waiting.filter((queued) => queued !== ticket);
    this.#tickets.delete(ticket.id);
    return { cancelled: true, releasedSlot: false };
  }

  expire() {
    const now = this.now();
    let expired = false;
    const active = this.#active;
    if (active) {
      const hitSessionLimit = now - active.startedAt >= this.maxSessionMs;
      const hitIdleLimit = now - active.lastActivityAt >= this.idleTimeoutMs;
      if (hitSessionLimit || hitIdleLimit) {
        this.#active = null;
        this.#tickets.delete(active.id);
        expired = true;
      }
    }

    this.#waiting = this.#waiting.filter((ticket) => {
      if (now - ticket.lastActivityAt < this.waitingIdleTimeoutMs) return true;
      this.#tickets.delete(ticket.id);
      expired = true;
      return false;
    });

    if (!this.#active) this.#promoteNext(now);
    return expired;
  }

  #getAuthorizedTicket(id, token) {
    const ticket = this.#tickets.get(id);
    if (!ticket || typeof token !== "string") throw new QueueTicketNotFoundError();

    const providedHash = hashToken(token);
    if (!timingSafeEqual(ticket.tokenHash, providedHash)) {
      throw new QueueTicketNotFoundError();
    }
    return ticket;
  }

  #activate(ticket, now) {
    ticket.state = "reserved";
    ticket.startedAt = now;
    ticket.lastActivityAt = now;
    this.#active = ticket;
  }

  #promoteNext(now) {
    const next = this.#waiting.shift();
    if (!next) return;
    this.#activate(next, now);
  }

  #format(ticket) {
    const position = ticket === this.#active
      ? 0
      : this.#waiting.indexOf(ticket) + 1;

    return {
      ticketId: ticket.id,
      state: ticket.state,
      position,
      joinedAt: new Date(ticket.joinedAt).toISOString(),
      startedAt: ticket.startedAt === null
        ? null
        : new Date(ticket.startedAt).toISOString(),
      expiresAt: ticket.startedAt === null
        ? new Date(ticket.lastActivityAt + this.waitingIdleTimeoutMs).toISOString()
        : new Date(ticket.startedAt + this.maxSessionMs).toISOString(),
    };
  }
}
