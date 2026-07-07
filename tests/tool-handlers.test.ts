import { describe, expect, it, vi } from "vitest";
import { createToolHandlers } from "../src/tool-handlers.js";

function parsePayload(result: { content: Array<{ type: string; text?: string }> }) {
  const text = result.content.find((block) => block.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

describe("MCP tool handlers", () => {
  it("read_file returns file content when path is valid", async () => {
    const readFile = vi.fn().mockResolvedValue("hello world");
    const execFileAsync = vi.fn();
    const handlers = createToolHandlers({
      repoRoot: "/repo",
      readFile,
      execFileAsync,
    });

    const result = await handlers.readFileHandler({ filePath: "src/index.ts" });
    const payload = parsePayload(result);

    expect(payload.ok).toBe(true);
    expect(payload.contents).toBe("hello world");
    expect(readFile).toHaveBeenCalledOnce();
  });

  it("read_file rejects paths outside repo root", async () => {
    const handlers = createToolHandlers({
      repoRoot: "/repo",
      readFile: vi.fn(),
      execFileAsync: vi.fn(),
    });

    const result = await handlers.readFileHandler({ filePath: "../secret.txt" });
    const payload = parsePayload(result);

    expect(payload.ok).toBe(false);
    expect(payload.error).toBe("Path is outside configured repo root.");
  });

  it("get_diff returns diff for a valid ref", async () => {
    const execFileAsync = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: "diff --git a/a b/a", stderr: "" });
    const handlers = createToolHandlers({
      repoRoot: "/repo",
      readFile: vi.fn(),
      execFileAsync,
    });

    const result = await handlers.getDiffHandler({ ref: "feature-branch" });
    const payload = parsePayload(result);

    expect(payload.ok).toBe(true);
    expect(payload.ref).toBe("feature-branch");
    expect(payload.diff).toContain("diff --git");
    expect(execFileAsync).toHaveBeenCalledTimes(2);
  });

  it("get_diff handles invalid git refs", async () => {
    const execFileAsync = vi.fn().mockRejectedValue(new Error("bad ref"));
    const handlers = createToolHandlers({
      repoRoot: "/repo",
      readFile: vi.fn(),
      execFileAsync,
    });

    const result = await handlers.getDiffHandler({ ref: "not-a-real-ref" });
    const payload = parsePayload(result);

    expect(payload.ok).toBe(false);
    expect(String(payload.error)).toContain("Invalid or unavailable git ref 'not-a-real-ref'");
  });

  it("run_tests returns stdout and exitCode=0 on success", async () => {
    const execFileAsync = vi
      .fn()
      .mockResolvedValue({ stdout: "all tests pass", stderr: "" });
    const handlers = createToolHandlers({
      repoRoot: "/repo",
      readFile: vi.fn(),
      execFileAsync,
    });

    const result = await handlers.runTestsHandler();
    const payload = parsePayload(result);

    expect(payload.ok).toBe(true);
    expect(payload.exitCode).toBe(0);
    expect(payload.stdout).toBe("all tests pass");
  });

  it("run_tests captures command failures with exit code", async () => {
    const execFileAsync = vi.fn().mockRejectedValue({
      code: 1,
      stdout: "failed test output",
      stderr: "Assertion failed",
      message: "npm test failed",
    });
    const handlers = createToolHandlers({
      repoRoot: "/repo",
      readFile: vi.fn(),
      execFileAsync,
    });

    const result = await handlers.runTestsHandler();
    const payload = parsePayload(result);

    expect(payload.ok).toBe(false);
    expect(payload.exitCode).toBe(1);
    expect(payload.stderr).toBe("Assertion failed");
    expect(payload.error).toBe("npm test failed");
  });
});
