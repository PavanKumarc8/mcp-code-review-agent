import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

type JsonObject = Record<string, unknown>;
type ReviewAgentOptions = {
  prDiff: string;
  model?: string;
  maxToolRounds?: number;
  repoRoot?: string;
  serverEntry?: string;
};

function parseCliArgs(argv: string[]) {
  const args: Record<string, string> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      continue;
    }
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value && !value.startsWith("--")) {
      args[key] = value;
      i += 1;
    } else {
      args[key] = "true";
    }
  }

  return args;
}

function toTextContent(result: unknown): string {
  if (!result || typeof result !== "object") {
    return JSON.stringify(result);
  }

  const maybeContent = (result as { content?: unknown }).content;
  if (!Array.isArray(maybeContent)) {
    return JSON.stringify(result, null, 2);
  }

  const textParts = maybeContent
    .map((block) => {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: string }).type === "text"
      ) {
        return (block as { text?: string }).text ?? "";
      }
      return "";
    })
    .filter((text) => text.length > 0);

  return textParts.length > 0 ? textParts.join("\n") : JSON.stringify(result);
}

function normalizeInputSchema(schema: unknown): JsonObject {
  if (schema && typeof schema === "object") {
    const asObject = schema as JsonObject;
    if (asObject.type === "object") {
      return asObject;
    }
    return { type: "object", ...asObject };
  }

  return { type: "object", properties: {}, required: [] };
}

export async function runReviewAgent(
  options: ReviewAgentOptions,
): Promise<string> {
  const model = options.model ?? "claude-sonnet-4-5";
  const maxToolRounds = options.maxToolRounds ?? 8;
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const prDiff = options.prDiff;

  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY is required.");
  }

  const serverEntry = path.resolve(options.serverEntry ?? "dist/index.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: repoRoot,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([, value]) => typeof value === "string",
        ) as Array<[string, string]>,
      ),
      MCP_REPO_ROOT: repoRoot,
    },
    stderr: "inherit",
  });

  const mcpClient = new Client(
    { name: "mcp-code-review-agent", version: "1.0.0" },
    { capabilities: {} },
  );

  await mcpClient.connect(transport);
  console.error("[agent] Connected to MCP server.");

  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const mcpTools = (await mcpClient.listTools()).tools;
  const anthropicTools = mcpTools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? `MCP tool: ${tool.name}`,
    input_schema: normalizeInputSchema(tool.inputSchema),
  })) as Anthropic.MessageCreateParams["tools"];

  const systemPrompt = [
    "You are a precise code reviewer.",
    "Use available tools when needed:",
    "- `get_diff` to inspect changes against main",
    "- `read_file` to inspect code context",
    "- `run_tests` to validate behavior",
    "Return the final answer in exactly these sections:",
    "1) Bugs",
    "2) Style Issues",
    "3) Suggestions",
    "Use concise bullet points and include file paths when possible.",
  ].join("\n");

  const messages: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: [
            "Review this PR diff.",
            "",
            "If more context is required, call tools before concluding.",
            "",
            "<pr_diff>",
            prDiff,
            "</pr_diff>",
          ].join("\n"),
        },
      ],
    },
  ];

  for (let round = 0; round < maxToolRounds; round += 1) {
    const response = await anthropic.messages.create({
      model,
      max_tokens: 2000,
      system: systemPrompt,
      tools: anthropicTools,
      messages,
    });

    messages.push({
      role: "assistant",
      content: response.content,
    });

    const toolUses = response.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
    );

    if (toolUses.length === 0) {
      const finalText = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("\n\n")
        .trim();

      const finalReview =
        finalText.length > 0 ? finalText : "(No review text returned.)";
      await transport.close();
      return finalReview;
    }

    const toolResults: Anthropic.ToolResultBlockParam[] = [];

    for (const toolUse of toolUses) {
      try {
        const result = await mcpClient.callTool({
          name: toolUse.name,
          arguments:
            toolUse.input && typeof toolUse.input === "object"
              ? (toolUse.input as JsonObject)
              : {},
        });

        toolResults.push({
          type: "tool_result",
          tool_use_id: toolUse.id,
          content: toTextContent(result),
          is_error: Boolean(
            result &&
              typeof result === "object" &&
              "isError" in result &&
              (result as { isError?: boolean }).isError,
          ),
        });
      } catch (error: unknown) {
        toolResults.push({
          type: "tool_result",
          tool_use_id: toolUse.id,
          is_error: true,
          content:
            error instanceof Error
              ? `Tool call failed: ${error.message}`
              : "Tool call failed with unknown error.",
        });
      }
    }

    messages.push({
      role: "user",
      content: toolResults,
    });
  }

  const timeoutReview =
    "Review incomplete: maximum tool-use rounds reached before final response.";
  await transport.close();
  return timeoutReview;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const review = await runReviewAgent({
    model: args.model,
    maxToolRounds: Number(args.maxToolRounds ?? 8),
    repoRoot: args.repoRoot,
    serverEntry: args.server,
    prDiff:
      args.diff ??
      "No inline diff provided. Call get_diff with a relevant ref (example: feature branch) to fetch the PR diff.",
  });
  console.log(review);
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((error: unknown) => {
    console.error("[agent] Failed:", error);
    process.exit(1);
  });
}
