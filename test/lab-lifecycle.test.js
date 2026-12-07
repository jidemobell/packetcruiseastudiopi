import assert from "node:assert/strict";
import test from "node:test";

import { LabLifecycle } from "../src/lab-lifecycle.js";

const FIRST_TICKET = "00000000-0000-4000-8000-000000000001";
const SECOND_TICKET = "00000000-0000-4000-8000-000000000002";

test("lifecycle provisions the active ticket and tears it down on promotion", async () => {
  const events = [];
  const queue = { activeTicketId: FIRST_TICKET };
  const lifecycle = new LabLifecycle({
    queue,
    provisioner: {
      async create(ticketId) { events.push(["create", ticketId]); },
      async destroy(ticketId) { events.push(["destroy", ticketId]); },
    },
  });

  await lifecycle.reconcile();
  queue.activeTicketId = SECOND_TICKET;
  await lifecycle.reconcile();
  await lifecycle.shutdown();

  assert.deepEqual(events, [
    ["create", FIRST_TICKET],
    ["destroy", FIRST_TICKET],
    ["create", SECOND_TICKET],
    ["destroy", SECOND_TICKET],
  ]);
});

test("lifecycle serializes reconciliation and cleans up if the active ticket changes during creation", async () => {
  const events = [];
  let releaseCreation;
  const creationStarted = new Promise((resolve) => {
    releaseCreation = resolve;
  });
  let finishCreation;
  const creation = new Promise((resolve) => {
    finishCreation = resolve;
  });
  const queue = { activeTicketId: FIRST_TICKET };
  const lifecycle = new LabLifecycle({
    queue,
    provisioner: {
      async create(ticketId) {
        events.push(["create", ticketId]);
        if (ticketId === FIRST_TICKET) {
          releaseCreation();
          await creation;
        }
      },
      async destroy(ticketId) { events.push(["destroy", ticketId]); },
    },
  });

  const firstReconcile = lifecycle.reconcile();
  await creationStarted;
  queue.activeTicketId = SECOND_TICKET;
  const secondReconcile = lifecycle.reconcile();
  finishCreation();
  await Promise.all([firstReconcile, secondReconcile]);

  assert.deepEqual(events, [
    ["create", FIRST_TICKET],
    ["destroy", FIRST_TICKET],
    ["create", SECOND_TICKET],
  ]);
});

test("failed teardown prevents provisioning the promoted ticket", async () => {
  const events = [];
  const queue = { activeTicketId: FIRST_TICKET };
  let failTeardown = false;
  const lifecycle = new LabLifecycle({
    queue,
    provisioner: {
      async create(ticketId) { events.push(["create", ticketId]); },
      async destroy(ticketId) {
        events.push(["destroy", ticketId]);
        if (failTeardown) throw new Error("cleanup failed");
      },
    },
  });

  await lifecycle.reconcile();
  queue.activeTicketId = SECOND_TICKET;
  failTeardown = true;
  await assert.rejects(lifecycle.reconcile(), /cleanup failed/);
  assert.deepEqual(events, [
    ["create", FIRST_TICKET],
    ["destroy", FIRST_TICKET],
  ]);
});
