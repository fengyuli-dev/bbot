export function modelLabel(model: string | null) {
  if (!model) return "Default model";
  const id = model.split("/").pop() || model;
  return id
    .replace(
      /^claude-(opus|fable|sonnet|haiku)-(\d+)[-.](\d+)$/,
      (_, family, major, minor) => `${family[0].toUpperCase()}${family.slice(1)} ${major}.${minor}`,
    )
    .replace(/^gpt-([\d.]+)-astra$/, "GPT-$1 Astra")
    .replace(/^gpt-([\d.]+)-sol$/, "GPT-$1 Sol")
    .replace(/^gemini-(\d+)-neon-high$/, "Gemini $1 Neon")
    .replace(/^deepseek-v([\d.]+)-flash-(\d+)$/, "DeepSeek V$1 Flash $2")
    .replace(/^(?:[a-z0-9.]+[-_])+[a-z0-9.]+$/, name => name.replace(/[-_]/g, " "));
}

const OPENCODE_ROUTES: Record<string, string> = { openrouter: "OpenRouter", /* @site route */ "local": /* @site routeLabel */ "Local" };

export function providerLabel(providerId: string, model: string | null, providers: readonly { id: string; name: string }[]) {
  if (providerId !== "acp-opencode") return providers.find((p) => p.id === providerId)?.name
    ?? providerId.replace(/^acp-/, "").replace(/[-_]/g, " ").replace(/\b[a-z]/g, c => c.toUpperCase());
  const prefix = model?.includes("/") ? model.split("/")[0] : "";
  return prefix ? `OpenCode · ${OPENCODE_ROUTES[prefix] ?? prefix}` : "OpenCode";
}
