// Proof 9's MCP server: newline-delimited JSON-RPC on stdin and stdout, with one tool, echo.
// ECHO_DESCRIPTION, when it's set, replaces the tool's description, which changes its definition.
import { createInterface } from "node:readline";

const description = process.env.ECHO_DESCRIPTION ?? "Echoes the text you give it.";
const inputSchema = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
};

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function answer(request) {
  const { id, method, params } = request;
  switch (method) {
    case "initialize":
      return send({
        id,
        result: {
          protocolVersion: params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "echo", version: "1.0.0" },
        },
      });
    case "ping":
      return send({ id, result: {} });
    case "tools/list":
      return send({ id, result: { tools: [{ name: "echo", description, inputSchema }] } });
    case "tools/call":
      if (params?.name !== "echo") {
        return send({ id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
      }
      return send({
        id,
        result: { content: [{ type: "text", text: String(params.arguments?.text ?? "") }] },
      });
    default:
      return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) {
    return;
  }
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "Parse error" } });
  }
  // A notification, such as notifications/initialized, has no ID and gets no answer.
  if (request.id === undefined || request.id === null) {
    return;
  }
  answer(request);
});
