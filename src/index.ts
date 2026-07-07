import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { createToolHandlers } from "./tool-handlers.js";

// MCP architecture in brief:
// - The host application runs an MCP client (for example, an IDE assistant).
// - This process is the MCP server that exposes tools/resources/prompts over a transport.
// - The client discovers capabilities, then sends requests to invoke tools.
const server = new McpServer({
  name: "basic-health-mcp-server",
  version: "1.0.0",
});

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(process.env.MCP_REPO_ROOT ?? process.cwd());
const handlers = createToolHandlers({
  repoRoot,
  readFile: fs.readFile,
  execFileAsync: async (file, args, options) => {
    const result = await execFileAsync(file, args, options);
    return {
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  },
});

server.registerTool(
  "health_check",
  {
    title: "Health Check",
    description: "Returns a simple OK status and server timestamp.",
  },
  async () => {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: "ok",
              serverTime: new Date().toISOString(),
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.registerTool(
  "read_file",
  {
    title: "Read File",
    description:
      "Reads a file within the configured repo root and returns its contents.",
    inputSchema: z.object({
      filePath: z.string().min(1).describe("Path relative to the repo root."),
    }),
  },
  handlers.readFileHandler,
);

server.registerTool(
  "get_diff",
  {
    title: "Get Diff",
    description: "Returns git diff output for a ref against main.",
    inputSchema: z.object({
      ref: z
        .string()
        .min(1)
        .describe("Git ref or branch name to diff against main."),
    }),
  },
  handlers.getDiffHandler,
);

server.registerTool(
  "run_tests",
  {
    title: "Run Tests",
    description:
      "Runs 'npm test' in the configured repo root and returns output and exit code.",
    inputSchema: z.object({}),
  },
  handlers.runTestsHandler,
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // With stdio transport, logs should go to stderr so protocol messages on stdout stay clean.
  console.error("[mcp] Client connected. MCP server is ready.");
}

main().catch((error: unknown) => {
  console.error("[mcp] Server failed to start:", error);
  process.exit(1);
});
