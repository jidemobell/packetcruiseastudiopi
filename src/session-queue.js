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

    this.maxWaiting = maxWaiting;
    this.maxSessionMs = maxSessionMs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.now = now;
  }

  join() {
    this.expire();
    if (this.#active && this.#waiting.length >= this.maxWaiting) {
      throw new QueueFullError();
    }

    const token = randomBytes(32).toString("base64url");
    const ticket = {
      id: randomUUID(),
      tokenHash: hashToken(token),
      state: this.#active ? "waiting" : "reserved",
      joinedAt: this.now(),
      startedAt: null,
      lastActivityAt: null,
    };

    if (ticket.state === "reserved") {
      this.#activate(ticket, this.now());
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

  heartbeat(id, token) {
    this.expire();
    const ticket = this.#getAuthorizedTicket(id, token);
    if (ticket.state === "reserved") ticket.lastActivityAt = this.now();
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
    const ticket = this.#active;
    if (!ticket) return false;

    const now = this.now();
    const hitSessionLimit = now - ticket.startedAt >= this.maxSessionMs;
    const hitIdleLimit = now - ticket.lastActivityAt >= this.idleTimeoutMs;
    if (!hitSessionLimit && !hitIdleLimit) return false;

    this.#active = null;
    this.#tickets.delete(ticket.id);
    this.#promoteNext(now);
    return true;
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
        ? null
        : new Date(ticket.startedAt + this.maxSessionMs).toISOString(),
    };
  }
}
