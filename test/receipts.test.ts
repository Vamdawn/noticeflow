import assert from "node:assert/strict";
import { stringify } from "yaml";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createService } from "../src/service.js";
import { SubmitError } from "../src/submit.js";
import { fixture } from "./fixture.js";

const requestId = "ci:job-232.attempt_1";
const request = {
  requestId,
  topic: "build",
  title: "Private title",
  content: "Private body",
};
const client = "client-a";
const missing = {
  status: "not_found",
  retryable: false,
  nextAction: "verify_request",
};
const rejects = (code: string) => (e: unknown) =>
  e instanceof SubmitError && e.code === code;

test("lost response can be resolved across restart and replay never changes the original plans", async (t) => {
  const first = await fixture();
  t.after(() => first.dispose());
  first.submit(client, request); // Discard the only response, including the notification ID.
  await first.close();
  first.config.topics = { other: { targets: ["a"] } };
  writeFileSync(first.configPath, stringify(first.config));
  const service = await createService(first.configPath);
  t.after(() => service.close());
  const receipt = service.getStatus(client, { requestId });
  assert.equal(receipt.status, "accepted");
  assert.equal(receipt.deliveryStatus, "queued");
  assert.equal(receipt.retryable, false);
  assert.equal(receipt.nextAction, "wait");
  assert.deepEqual(receipt.deliveries, {
    pending: 2,
    processing: 0,
    waiting_retry: 0,
    succeeded: 0,
    failed_final: 0,
  });
  const { notificationId } = receipt;
  assert.deepEqual(service.getStatus(client, { notificationId }), receipt);
  const original = service.store.listTasks();
  assert.deepEqual(service.submit(client, request), {
    status: "accepted",
    notificationId,
    deduplicated: true,
    retryable: false,
    nextAction: "check_status",
  });
  assert.deepEqual(service.store.listTasks(), original);
  const db = new Database(service.config.storage.sqlitePath, {
    readonly: true,
  });
  t.after(() => db.close());
  assert.deepEqual(db.prepare("SELECT version FROM schema_migrations").all(), [
    { version: 1 },
  ]);
  for (const secret of [
    requestId,
    client,
    request.title,
    request.content,
    "test-secret-a",
    "targetId",
  ]) {
    assert.ok(!JSON.stringify(receipt).includes(secret));
    assert.ok(
      !readFileSync(service.config.storage.sqlitePath).includes(
        Buffer.from(secret),
      ),
    );
  }
});

test("scope by authenticated client, reject key conflicts and never reveal a foreign or legacy receipt", async (t) => {
  const service = await fixture();
  t.after(() => service.dispose());
  const first = service.submit(client, request);
  assert.equal(first.deduplicated, false);
  const { notificationId } = first;
  assert.deepEqual(service.getStatus("client-b", { requestId }), missing);
  assert.deepEqual(service.getStatus("client-b", { notificationId }), missing);
  assert.deepEqual(
    service.getStatus(client, {
      notificationId: "02c018d4-6fc0-4c66-a2d0-28a47e119f94",
    }),
    missing,
  );
  for (const change of [
    { topic: "other" },
    { title: "other" },
    { content: "other" },
  ])
    assert.throws(
      () => service.submit(client, { ...request, ...change }),
      rejects("REQUEST_ID_CONFLICT"),
    );
  const other = service.submit("client-b", request);
  assert.notEqual(other.notificationId, notificationId);
  assert.deepEqual(
    service.getStatus(client, { notificationId: other.notificationId }),
    missing,
  );
  const next = service.submit(client, { ...request, requestId: "new" });
  assert.notEqual(next.notificationId, notificationId);
  const plain = service.submit(client, { ...request, requestId: undefined });
  assert.equal(
    service.getStatus(client, { notificationId: plain.notificationId }).status,
    "accepted",
  );
  assert.equal(service.store.listTasks().length, 8);
});

test("require one lookup identifier, validate request IDs and never reserve a rejected key", async (t) => {
  const service = await fixture();
  t.after(() => service.dispose());
  for (const value of [
    "",
    "a\n",
    " a",
    "a b",
    "_a",
    "a".repeat(129),
    null,
    9,
  ]) {
    assert.throws(
      () => service.submit(client, { ...request, requestId: value }),
      rejects("INVALID_INPUT"),
    );
    assert.throws(
      () => service.getStatus(client, { requestId: value }),
      rejects("INVALID_INPUT"),
    );
  }
  for (const query of [
    {},
    null,
    { requestId, notificationId: "a" },
    { requestId, clientId: client },
    { notificationId: "" },
  ])
    assert.throws(
      () => service.getStatus(client, query),
      rejects("INVALID_INPUT"),
    );
  assert.throws(
    () => service.submit(client, { ...request, topic: "missing" }),
    rejects("UNKNOWN_TOPIC"),
  );
  assert.deepEqual(service.getStatus(client, { requestId }), missing);
  assert.equal(service.submit(client, request).deduplicated, false);
  assert.equal(
    service.submit(client, { ...request, requestId: "a".repeat(128) })
      .deduplicated,
    false,
  );
});

test("submission and read limits are separate and suggest the remaining rolling window", async (t) => {
  let time = 1_800_000;
  const service = await fixture({ now: () => time });
  t.after(() => service.dispose());
  for (let i = 0; i < 120; i++) service.submit(client, request);
  time += 59_150;
  const throttle = (e: unknown) =>
    e instanceof SubmitError &&
    e.code === "RATE_LIMITED" &&
    e.retryable &&
    e.retryAfterSeconds === 1;
  assert.throws(() => service.submit(client, request), throttle);
  for (let i = 0; i < 120; i++)
    assert.equal(service.getStatus(client, { requestId }).status, "accepted");
  assert.throws(
    () => service.getStatus(client, { requestId }),
    rejects("RATE_LIMITED"),
  );
  time += 850;
  assert.equal(service.submit(client, request).deduplicated, true);
  assert.equal(service.store.listTasks().length, 2);
});

test("status tracks the worker, partial failure and retention without sending or requeueing", async (t) => {
  let time = 1_800_000;
  const service = await fixture({ now: () => time });
  t.after(() => service.dispose());
  const { notificationId } = service.submit(client, request);
  function status() {
    const result = service.getStatus(client, { notificationId });
    assert.equal(result.status, "accepted");
    assert.equal(result.retryable, false);
    return result;
  }
  const [one, two] = service.store.claim(time, 2);
  assert.equal(status().deliveryStatus, "sending");
  service.store.finish(one, { success: true }, time);
  service.store.finish(
    two,
    { success: false, retryable: true, errorCode: "NETWORK_ERROR" },
    time,
  );
  assert.equal(status().deliveryStatus, "retrying");
  assert.equal(status().nextAction, "wait");
  assert.equal(status().deliveries.waiting_retry, 1);
  time += 60_000;
  service.store.finish(
    service.store.claim(time, 1)[0],
    { success: false },
    time,
  );
  assert.equal(status().deliveryStatus, "partial_failure");
  assert.equal(status().nextAction, "contact_operator");
  assert.equal(service.submit(client, request).deduplicated, true);
  assert.equal(service.store.listTasks().length, 2);
  time += 90 * 86400000 - 60_000;
  service.store.cleanup(time);
  assert.equal(status().deliveryStatus, "history_incomplete");
  assert.equal(service.submit(client, request).deduplicated, true);
  time += 60_000;
  service.store.cleanup(time);
  assert.deepEqual(service.getStatus(client, { requestId }), missing);
  assert.equal(service.submit(client, request).deduplicated, false);
});

for (const success of [true, false]) {
  test(
    "terminal delivery result " +
      (success ? "succeeded" : "failed") +
      " never suggests a fresh submission",
    async (t) => {
      const service = await fixture();
      t.after(() => service.dispose());
      service.submit(client, request);
      for (const lease of service.store.claim(Date.now(), 2))
        service.store.finish(lease, { success }, Date.now());
      const status = service.getStatus(client, { requestId });
      assert.equal(status.status, "accepted");
      assert.equal(status.deliveryStatus, success ? "delivered" : "failed");
      assert.equal(
        status.nextAction,
        success ? "do_not_retry" : "contact_operator",
      );
      assert.equal(status.retryable, false);
      assert.equal(service.store.listTasks().length, 2);
    },
  );
}

test("the write lock rechecks ownership of the key after a racing submit and the worker sends exactly one fanout", async (t) => {
  let sent = 0;
  const service = await fixture({
    webhookFetch: async () => {
      sent++;
      return Response.json({ errcode: 0 });
    },
  });
  t.after(() => service.dispose());
  const second = await createService(service.configPath);
  t.after(() => second.close());
  const accept = service.store.accept.bind(service.store);
  const race = t.mock.method(
    service.store,
    "accept",
    (...values: Parameters<typeof accept>) => {
      second.submit(client, request);
      return accept(...values);
    },
  );
  assert.equal(service.submit(client, request).deduplicated, true);
  race.mock.restore();
  await service.worker.runOnce();
  assert.equal(second.submit(client, request).deduplicated, true);
  await service.worker.runOnce();
  assert.equal(sent, 2);
  assert.equal(service.store.listTasks().length, 2);
});
