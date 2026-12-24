export function createSiteRpc(_deps: {
  workspaceRoot: () => string;
  runCli: (
    argv: string[],
    ctx: { threadId?: string; projectId?: string; cwd?: string; signal?: AbortSignal },
  ) => Promise<{ exitCode: number; stdout?: string; stderr?: string }> | { exitCode: number; stdout?: string; stderr?: string };
}) {
  return {};
}
