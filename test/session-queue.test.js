import assert from "node:assert/strict";
import test from "node:test";

import {
  QueueFullError,
  QueueTicketNotFoundError,
  SessionQueue,
} from "../src/session-queue.js";

test("the first guest reserves the slot and queue entries contain no topology", () => {
  const queue = new SessionQueue();
  const ticket = queue.join();
  const status = queue.getStatus(ticket.ticketId, ticket.token);

  assert.equal(ticket.state, "reserved");
  assert.equal(ticket.position, 0);
  assert.equal(status.state, "reserved");
  assert.equal("token" in status, false);
  assert.equal("topology" in status, false);
});

test("waiting guests are FIFO and the configured queue limit is enforced", () => {
  const queue = new SessionQueue({ maxWaiting: 2 });
  const active = queue.join();
  const first = queue.join();
  const second = queue.join();

  assert.equal(first.position, 1);
  assert.equal(second.position, 2);
  assert.throws(() => queue.join(), QueueFullError);

  queue.cancel(active.ticketId, active.token);

  assert.equal(queue.getStatus(first.ticketId, first.token).state, "reserved");
  assert.equal(queue.getStatus(first.ticketId, first.token).position, 0);
  assert.equal(queue.getStatus(second.ticketId, second.token).position, 1);
});

test("ticket secrets are required to read, heartbeat, or cancel", () => {
  const queue = new SessionQueue();
  const ticket = queue.join();

  assert.throws(
    () => queue.getStatus(ticket.ticketId, "invalid"),
    QueueTicketNotFoundError,
  );
  assert.throws(
    () => queue.heartbeat(ticket.ticketId, "invalid"),
    QueueTicketNotFoundError,
  );
  assert.throws(
    () => queue.cancel(ticket.ticketId, "invalid"),
    QueueTicketNotFoundError,
  );
});

test("active guests expire after idle timeout and the next guest is promoted", () => {
  let now = 0;
  const queue = new SessionQueue({
    idleTimeoutMs: 100,
    maxSessionMs: 1000,
    now: () => now,
  });
  const active = queue.join();
  const waiting = queue.join();

  now = 100;
  assert.equal(queue.expire(), true);
  assert.throws(
    () => queue.getStatus(active.ticketId, active.token),
    QueueTicketNotFoundError,
  );
  assert.equal(queue.getStatus(waiting.ticketId, waiting.token).state, "reserved");
});

test("inactive waiting tickets expire without changing the order of other guests", () => {
  let now = 0;
  const queue = new SessionQueue({
    waitingIdleTimeoutMs: 100,
    now: () => now,
  });
  const active = queue.join();
  const expired = queue.join();
  const next = queue.join();

  now = 90;
  queue.heartbeat(next.ticketId, next.token);
  now = 100;
  assert.equal(queue.expire(), true);
  assert.throws(
    () => queue.getStatus(expired.ticketId, expired.token),
    QueueTicketNotFoundError,
  );
  assert.equal(queue.getStatus(active.ticketId, active.token).state, "reserved");
  assert.equal(queue.getStatus(next.ticketId, next.token).position, 1);
});

test("waiting heartbeats extend inactivity expiry", () => {
  let now = 0;
  const queue = new SessionQueue({
    waitingIdleTimeoutMs: 100,
    now: () => now,
  });
  const active = queue.join();
  const waiting = queue.join();

  now = 90;
  queue.heartbeat(waiting.ticketId, waiting.token);
  now = 100;
  assert.equal(queue.expire(), false);
  assert.equal(queue.getStatus(waiting.ticketId, waiting.token).state, "waiting");
  now = 190;
  assert.equal(queue.expire(), true);
  assert.throws(
    () => queue.getStatus(waiting.ticketId, waiting.token),
    QueueTicketNotFoundError,
  );
  assert.equal(queue.getStatus(active.ticketId, active.token).state, "reserved");
});

test("heartbeats extend idle time but not the hard session limit", () => {
  let now = 0;
  const queue = new SessionQueue({
    idleTimeoutMs: 100,
    maxSessionMs: 200,
    now: () => now,
  });
  const active = queue.join();

  now = 90;
  queue.heartbeat(active.ticketId, active.token);
  now = 150;
  assert.equal(queue.expire(), false);
  now = 200;
  assert.equal(queue.expire(), true);
});
