import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import type { Store } from "./store.js";
import type { Channel } from "./channel.js";

const requestIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
  .describe(
    "Client request ID saved before submission. Reuse only with identical notification arguments.",
  );
export const inputSchema = z.strictObject({
  topic: z.string().min(1),
  title: z
    .string()
    .min(1)
    .refine((value) => !/[\r\n\u2028\u2029]/.test(value)),
  content: z.string().min(1),
  requestId: requestIdSchema.optional(),
});
export const statusSchema = z
  .strictObject({
    requestId: requestIdSchema.optional(),
    notificationId: z.string().min(1).max(128).optional(),
  })
  .refine(
    ({ requestId, notificationId }) =>
      (requestId === undefined) !== (notificationId === undefined),
  );

export type SubmitCode =
  | "INVALID_INPUT"
  | "UNKNOWN_TOPIC"
  | "UNSUPPORTED_CONTENT"
  | "REQUEST_ID_CONFLICT"
  | "QUEUE_FULL"
  | "RATE_LIMITED";
export class SubmitError extends Error {
  readonly retryable: boolean;
  constructor(
    readonly code: SubmitCode,
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.retryable = code === "QUEUE_FULL" || code === "RATE_LIMITED";
  }
  result() {
    return {
      status: "rejected",
      error: this.code,
      retryable: this.retryable,
      nextAction: this.retryable
        ? "retry"
        : this.code === "REQUEST_ID_CONFLICT"
          ? "check_status"
          : "fix_request",
      ...(this.retryable ? { retryAfterSeconds: this.retryAfterSeconds } : {}),
    };
  }
}

// Keep lookups usable even when the submitting client has just been throttled.
function rollingLimit() {
  const calls = new Map<string, number[]>();
  return (clientId: string, time: number) => {
    const recent = (calls.get(clientId) ?? []).filter(
      (value) => value > time - 60000,
    );
    calls.set(clientId, recent);
    if (recent.length >= 120)
      throw new SubmitError(
        "RATE_LIMITED",
        Math.ceil((recent[0] + 60000 - time) / 1000),
      );
    recent.push(time);
  };
}

export function createSubmit(
  config: Config,
  store: Store,
  channels: ReadonlyMap<string, Channel>,
  now: () => number = () => Date.now(),
) {
  const limit = rollingLimit();
  return (clientId: string, raw: unknown) => {
    const time = now();
    limit(clientId, time);
    const parsed = inputSchema.safeParse(raw);
    if (!parsed.success) throw new SubmitError("INVALID_INPUT");
    const { requestId, ...input } = parsed.data;
    const notificationId = store.vault.notificationId(clientId, requestId);
    // Preflight before rendering, then repeat the check under the write lock.
    const existing =
      requestId && store.previousSubmission(notificationId, input);
    const result = existing || enqueue();
    if (result === "conflict") throw new SubmitError("REQUEST_ID_CONFLICT");
    if (result === "full") throw new SubmitError("QUEUE_FULL", 15);
    return {
      status: "accepted" as const,
      notificationId,
      deduplicated: result === "duplicate",
      retryable: false,
      nextAction: "check_status",
    };

    function enqueue() {
      const topic = Object.hasOwn(config.topics, input.topic)
        ? config.topics[input.topic]
        : undefined;
      if (!topic) throw new SubmitError("UNKNOWN_TOPIC");
      const plans = topic.targets.map((targetId) => {
        const target = config.targets[targetId];
        const channel = channels.get(target.channel);
        if (!channel) throw new SubmitError("UNSUPPORTED_CONTENT");
        try {
          return {
            id: randomUUID(),
            targetId,
            plan: channel.prepare(input, target),
          };
        } catch {
          throw new SubmitError("UNSUPPORTED_CONTENT");
        }
      });
      return store.accept(notificationId, input, plans, time);
    }
  };
}

export function createGetStatus(
  store: Store,
  now: () => number = () => Date.now(),
) {
  const limit = rollingLimit();
  const missing = {
    status: "not_found",
    retryable: false,
    nextAction: "verify_request",
  } as const;
  return (clientId: string, raw: unknown) => {
    const time = now();
    limit(clientId, time);
    const parsed = statusSchema.safeParse(raw);
    if (!parsed.success) throw new SubmitError("INVALID_INPUT");
    const { requestId, notificationId: supplied } = parsed.data;
    if (supplied && !store.vault.ownsNotification(clientId, supplied))
      return missing;
    const notificationId =
      supplied ?? store.vault.notificationId(clientId, requestId);
    const snapshot = store.deliveryCounts(notificationId, time);
    if (!snapshot) return missing;
    const { deliveries, mayHaveExpired } = snapshot;
    const receipt = {
      status: "accepted" as const,
      notificationId,
      retryable: false,
      deliveries,
    };
    // Cleanup expires each destination separately. Surviving rows may be only a subset.
    if (mayHaveExpired)
      return {
        ...receipt,
        deliveryStatus: "history_incomplete",
        nextAction: "contact_operator",
      };
    if (deliveries.processing || deliveries.waiting_retry || deliveries.pending)
      return {
        ...receipt,
        deliveryStatus: deliveries.processing
          ? "sending"
          : deliveries.waiting_retry
            ? "retrying"
            : "queued",
        nextAction: "wait",
        pollAfterSeconds: 5,
      };
    if (deliveries.failed_final)
      return {
        ...receipt,
        deliveryStatus: deliveries.succeeded ? "partial_failure" : "failed",
        nextAction: "contact_operator",
      };
    return {
      ...receipt,
      deliveryStatus: "delivered",
      nextAction: "do_not_retry",
    };
  };
}
