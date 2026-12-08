import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const confirmField = z
  .boolean()
  .default(false)
  .describe("Leave false to preview only (nothing is signed or sent). Set true to sign and send the transaction.");

export function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) }] };
}

export function preview(summary: Record<string, unknown>): CallToolResult {
  return json({
    status: "preview",
    ...summary,
    next: "Nothing was sent. Review the details above, then call this tool again with confirm: true to execute.",
  });
}

/** Wraps a tool handler so failures come back as readable tool errors instead of crashing the server. */
export function safe<A>(handler: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return await handler(args);
    } catch (err) {
      const e = err as Error & { contractErrorCode?: string; logs?: string[] };
      const parts = [e.message ?? String(err)];
      if (e.contractErrorCode) parts.push(`Contract error: ${e.contractErrorCode}`);
      if (Array.isArray(e.logs) && e.logs.length) parts.push(`Program logs:\n${e.logs.slice(-8).join("\n")}`);
      return { isError: true, content: [{ type: "text", text: parts.join("\n") }] };
    }
  };
}
