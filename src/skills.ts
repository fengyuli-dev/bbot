// Loads the bbot team from plain-Markdown skills:
// `agent-team` (the operating model, with its bb protocols and user-facing
// guide), `team-<role>` (one per member, including `team-chief-of-staff`) and
// `team-goal-lead` (the role of every goal lead). The skills are
// harness- and runtime-neutral; this plugin is one runtime that reads them.
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export interface MemberSkill {
  skill: string;
  path: string;
  handle: string;
  name: string;
  mission: string;
  review: "agent" | "after" | "human" | "none" | null;
  maxParallel: number | null;
  body: string;
}

export interface TeamSkills {
  dir: string;
  operatingModel: string | null;
  operatingModelPath: string | null;
  /** agent-team/references/bb.md: every instruction and message the bb runtime gives agents. */
  protocols: string | null;
  protocolsPath: string | null;
  /** agent-team/references/user-facing.md: how the Chief and goal leads talk with the user. */
  userFacing: string | null;
  userFacingPath: string | null;
  chief: MemberSkill | null;
  /** team-goal-lead: the role of each goal lead (not a member with a desk). */
  lead: { path: string; body: string } | null;
  members: MemberSkill[];
  /** Content hash per skill, to tell which definitions changed. */
  hashes: Record<string, string>;
}

/** Minimal frontmatter reader: top-level `key: value` and one `metadata:` map. */
function parse(text: string): { meta: Record<string, string>; body: string } | null {
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---", 4);
  if (end < 0) return null;
  const meta: Record<string, string> = {};
  let inMetadata = false;
  for (const line of text.slice(4, end).split("\n")) {
    if (/^metadata:\s*$/.test(line)) {
      inMetadata = true;
      continue;
    }
    const m = line.match(/^(\s*)([\w-]+):\s*(.*)$/);
    if (!m) continue;
    const [, indent, key, raw] = m as unknown as [string, string, string, string];
    if (indent.length === 0) inMetadata = false;
    const value = raw.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
    meta[inMetadata ? `metadata.${key}` : key] = value;
  }
  return { meta, body: text.slice(text.indexOf("\n", end + 1) + 1).trim() };
}

/** Relative links inside a skill become absolute so any agent can open them. */
function absolutize(body: string, skillDir: string, skillsDir: string): string {
  return body.replace(/\]\((\.\.\/[^)]+|references\/[^)]+)\)/g, (_m, rel: string) => {
    const abs = rel.startsWith("../") ? join(skillsDir, rel.slice(3)) : join(skillDir, rel);
    return `](${abs})`;
  });
}

export const LEAD_SKILL = "team-goal-lead";

export async function loadTeamSkills(dir: string): Promise<TeamSkills | null> {
  let names: string[];
  try {
    names = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name);
  } catch {
    return null;
  }
  const out: TeamSkills = {
    dir, operatingModel: null, operatingModelPath: null, protocols: null, protocolsPath: null,
    userFacing: null, userFacingPath: null, chief: null, lead: null, members: [], hashes: {},
  };
  const protocolsPath = join(dir, "agent-team", "references", "bb.md");
  try {
    const text = await readFile(protocolsPath, "utf8");
    out.protocols = text;
    out.protocolsPath = protocolsPath;
    out.hashes["agent-team/bb"] = createHash("sha256").update(text).digest("hex").slice(0, 16);
  } catch {
    // Without it agents get a pointer to the missing file instead of instructions.
  }
  const userFacingPath = join(dir, "agent-team", "references", "user-facing.md");
  try {
    const text = await readFile(userFacingPath, "utf8");
    out.userFacing = absolutize(text.trim(), join(dir, "agent-team", "references"), dir);
    out.userFacingPath = userFacingPath;
    out.hashes["agent-team/user-facing"] = createHash("sha256").update(text).digest("hex").slice(0, 16);
  } catch {
    // Roles that need it get a pointer to the missing file.
  }
  try {
    const agentsText = await readFile(join(dir, "..", "AGENTS.md"), "utf8");
    out.hashes["AGENTS.md"] = createHash("sha256").update(agentsText).digest("hex").slice(0, 16);
  } catch {
    // Optional outside managed instructions checkout.
  }
  for (const name of names.sort()) {
    if (name !== "agent-team" && !name.startsWith("team-")) continue;
    const path = join(dir, name, "SKILL.md");
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch {
      continue;
    }
    const parsed = parse(text);
    if (!parsed || parsed.meta.name !== name) continue;
    out.hashes[name] = createHash("sha256").update(text).digest("hex").slice(0, 16);
    const body = absolutize(parsed.body, join(dir, name), dir);
    if (name === "agent-team") {
      out.operatingModel = body;
      out.operatingModelPath = path;
      continue;
    }
    if (name === LEAD_SKILL) {
      out.lead = { path, body };
      continue;
    }
    const handle = parsed.meta["metadata.team-handle"];
    if (!handle || !/^[a-z][a-z0-9-]{1,23}$/.test(handle)) continue;
    const review = parsed.meta["metadata.team-review"];
    const max = Number(parsed.meta["metadata.team-max-parallel"]);
    const member: MemberSkill = {
      skill: name,
      path,
      handle,
      name: parsed.meta["metadata.team-name"] || handle,
      mission: parsed.meta["metadata.team-mission"] || parsed.meta.description || "",
      review: review === "agent" || review === "after" || review === "human" || review === "none" ? review : review === "before" ? "agent" : null,
      maxParallel: Number.isInteger(max) && max >= 1 && max <= 10 ? max : null,
      body,
    };
    if (handle === "chief") out.chief = member;
    else out.members.push(member);
  }
  return out;
}
