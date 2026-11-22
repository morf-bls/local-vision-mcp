/**
 * Minimal MCP server over Streamable HTTP (stateless mode).
 *
 * Implements the JSON-RPC 2.0 subset needed by MCP clients:
 *   initialize, notifications/initialized, tools/list, tools/call, ping.
 * Responds with `application/json` (no SSE), no session affinity —
 * every POST is self-contained.
 *
 * Tool definitions are passed in; handlers are async.
 */

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (
    args: Record<string, unknown>,
  ) => Promise<{ text: string; isError?: boolean }>;
}

export const PROTOCOL_VERSION = "2025-06-18";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

function result(id: JsonRpcRequest["id"], value: unknown) {
  return {
    jsonrpc: "2.0",
    id,
    result: value,
  };
}

function error(id: JsonRpcRequest["id"], code: number, message: string) {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
}

/**
 * Handle one JSON-RPC message (or a batch array).
 * Returns the response object to serialize, or `null` for notifications.
 */
export async function handleRpc(
  body: JsonRpcRequest | JsonRpcRequest[],
  tools: McpTool[],
  serverInfo: { name: string; version: string },
): Promise<Record<string, unknown> | Record<string, unknown>[] | null> {
  const single = (msg: JsonRpcRequest): Record<string, unknown> | null => {
    const { id, method, params } = msg;
    switch (method) {
      case "initialize":
        return result(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo,
          instructions:
            "Vision tools backed by a local LM Studio vision model. " +
            "Pass a screenshot (base64 or data URL) and a question/target.",
        });
      case "ping":
        return result(id, {});
      case "tools/list":
        return result(id, {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });
      case "tools/call": {
        const name = params?.name as string;
        const args = (params?.arguments ?? {}) as Record<string, unknown>;
        const tool = tools.find((t) => t.name === name);
        if (!tool) {
          return error(id, -32602, `Unknown tool: ${name}`);
        }
        // Handler runs async below; here we mark for dispatch.
        return { __dispatch: tool, id, args } as unknown as Record<
          string,
          unknown
        >;
      }
      default:
        if (method?.startsWith("notifications/")) return null;
        return error(id, -32601, `Method not found: ${method}`);
    }
  };

  const dispatch = async (entry: Record<string, unknown> | null) => {
    if (!entry) return null;
    if (!("__dispatch" in entry)) return entry;
    const tool = entry.__dispatch as McpTool;
    const id = entry.id as JsonRpcRequest["id"];
    const args = entry.args as Record<string, unknown>;
    try {
      const out = await tool.handler(args);
      return result(id, {
        content: [{ type: "text", text: out.text }],
        isError: out.isError ?? false,
      });
    } catch (e) {
      return result(id, {
        content: [{ type: "text", text: `Error: ${(e as Error).message}` }],
        isError: true,
      });
    }
  };

  if (Array.isArray(body)) {
    const outs: Record<string, unknown>[] = [];
    for (const msg of body) {
      const entry = single(msg);
      const out = await dispatch(entry);
      if (out) outs.push(out);
    }
    return outs.length ? outs : null;
  }
  return dispatch(single(body));
}
