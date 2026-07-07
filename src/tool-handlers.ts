import path from "node:path";

type ExecResult = {
  stdout: string;
  stderr: string;
};

type ExecError = {
  code?: number | string;
  stdout?: string;
  stderr?: string;
  message?: string;
};

type HandlerDeps = {
  repoRoot: string;
  readFile: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  execFileAsync: (
    file: string,
    args: string[],
    options: { cwd: string; maxBuffer?: number },
  ) => Promise<ExecResult>;
};

function buildTextResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function createToolHandlers(deps: HandlerDeps) {
  function safeResolveRepoPath(inputPath: string): string {
    const candidatePath = path.resolve(deps.repoRoot, inputPath);
    const relativePath = path.relative(deps.repoRoot, candidatePath);
    const isOutsideRepo =
      relativePath.startsWith("..") || path.isAbsolute(relativePath);

    if (isOutsideRepo) {
      throw new Error("Path is outside configured repo root.");
    }

    return candidatePath;
  }

  async function readFileHandler({ filePath }: { filePath: string }) {
    try {
      const resolvedPath = safeResolveRepoPath(filePath);
      const fileContents = await deps.readFile(resolvedPath, "utf8");
      return buildTextResult({
        ok: true,
        repoRoot: deps.repoRoot,
        filePath,
        resolvedPath,
        contents: fileContents,
      });
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Unknown read_file error.";
      return buildTextResult({
        ok: false,
        error: message,
      });
    }
  }

  async function getDiffHandler({ ref }: { ref: string }) {
    try {
      await deps.execFileAsync("git", ["rev-parse", "--verify", ref], {
        cwd: deps.repoRoot,
      });

      const { stdout, stderr } = await deps.execFileAsync(
        "git",
        ["diff", `main...${ref}`],
        { cwd: deps.repoRoot, maxBuffer: 10 * 1024 * 1024 },
      );

      return buildTextResult({
        ok: true,
        base: "main",
        ref,
        diff: stdout,
        stderr,
      });
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Unknown get_diff error.";
      return buildTextResult({
        ok: false,
        error: `Invalid or unavailable git ref '${ref}': ${message}`,
      });
    }
  }

  async function runTestsHandler() {
    try {
      const { stdout, stderr } = await deps.execFileAsync("npm", ["test"], {
        cwd: deps.repoRoot,
        maxBuffer: 10 * 1024 * 1024,
      });
      return buildTextResult({
        ok: true,
        exitCode: 0,
        stdout,
        stderr,
      });
    } catch (error: unknown) {
      if (typeof error === "object" && error !== null) {
        const maybeExecError = error as ExecError;
        return buildTextResult({
          ok: false,
          exitCode:
            typeof maybeExecError.code === "number" ? maybeExecError.code : -1,
          stdout: maybeExecError.stdout ?? "",
          stderr: maybeExecError.stderr ?? "",
          error: maybeExecError.message ?? "Unknown run_tests error.",
        });
      }

      return buildTextResult({
        ok: false,
        exitCode: -1,
        stdout: "",
        stderr: "",
        error: "Unknown run_tests error.",
      });
    }
  }

  return {
    readFileHandler,
    getDiffHandler,
    runTestsHandler,
  };
}
