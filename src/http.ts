import { createRequire } from "node:module";
import type { Express } from "express";
import express from "express";
import { z } from "zod";
import {
  McpServer,
  createMcpHandler,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  inputSchema,
  statusSchema,
  SubmitError,
  type createSubmit,
  type createGetStatus,
} from "./submit.js";

const { version } = createRequire(import.meta.url)("../package.json");
// Business validation runs after per-client accounting and returns stable tool errors.
function businessSchema(input: z.ZodType): StandardSchemaWithJSON {
  const schema = z.toJSONSchema(input, { unrepresentable: "any" });
  return {
    "~standard": {
      version: 1,
      vendor: "noticeflow",
      validate: (value) => ({ value }),
      jsonSchema: { input: () => schema, output: () => schema },
    },
  };
}

function toolResult(result: Record<string, unknown>, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    structuredContent: result,
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
  };
}

function callTool(
  operation: () => Record<string, unknown>,
  fallback: "retry" | "check_status" | "contact_operator",
) {
  try {
    return toolResult(operation());
  } catch (error) {
    if (error instanceof SubmitError) return toolResult(error.result(), true);
    // A write may have committed. Never advise an automatic send on an unknown outcome.
    return toolResult(
      {
        status: "unknown",
        error: "INTERNAL_ERROR",
        retryable: fallback === "retry",
        nextAction: fallback,
        ...(fallback === "retry" ? { retryAfterSeconds: 5 } : {}),
      },
      true,
    );
  }
}

export function mountMcp(
  app: Express,
  submit: ReturnType<typeof createSubmit>,
  getStatus: ReturnType<typeof createGetStatus>,
  topics: string[],
  path: string,
) {
  const submission = businessSchema(inputSchema);
  const lookup = businessSchema(statusSchema);
  const mcpHandler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "noticeflow", version });
      server.registerTool(
        "submit_notification",
        {
          description: `Queue a notification for external group robots. Use a new UUID as requestId and keep it for identical retries. After a timeout call get_notification_status with that ID. Without requestId every call creates a separate notification. Accepted means queued only. Follow nextAction and retryAfterSeconds. Topics: ${topics.join(", ")}.`,
          inputSchema: submission,
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
          },
        },
        (input, ctx) =>
          callTool(
            () => submit(ctx.http!.authInfo!.clientId, input),
            input && typeof input === "object" && "requestId" in input
              ? "check_status"
              : "contact_operator",
          ),
      );
      server.registerTool(
        "get_notification_status",
        {
          description:
            "Check queue acceptance and delivery counts for this client. Supply exactly one of requestId or notificationId. Wait when delivery is pending. A missing receipt does not prove a notification was never sent. Never resubmit an accepted notification.",
          inputSchema: lookup,
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
        (input, ctx) =>
          callTool(
            () => getStatus(ctx.http!.authInfo!.clientId, input),
            "retry",
          ),
      );
      return server;
    },
    { legacy: "stateless" },
  );
  const handler = toNodeHandler(mcpHandler);
  app.all(path, express.json({ limit: "64kb" }), (req, res) => {
    void handler(req, res, req.body);
  });
  return () => mcpHandler.close();
}
