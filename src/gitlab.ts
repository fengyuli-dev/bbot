// Read-only GitLab access via `glab api <path>` (or a site credential wrapper).
import { clip, run, WORKSPACE_WRAPPER } from "./util";

export const GITLAB_HOST = /* @site gitlabHost */ "https://gitlab.com";

export interface GitlabRef {
  kind: "mr" | "pipeline" | "job";
  project: string;
  id: number;
  url: string;
}

/**
 * Accepts a GitLab URL (merge request, pipeline or job), `group/proj!123`,
 * `group/proj/pipelines/123` or `group/proj/jobs/123`.
 */
export function parseGitlabRef(input: string): GitlabRef | null {
  const text = input.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  const url = text.match(
    /^(?:https?:\/\/)?[^/\s]+\.[^/\s]+\/(.+?)\/-\/(merge_requests|pipelines|jobs)\/(\d+)/,
  );
  if (url) {
    const kind =
      url[2] === "merge_requests" ? "mr" : url[2] === "pipelines" ? "pipeline" : "job";
    return make(kind, url[1] as string, Number(url[3]));
  }
  const bang = text.match(/^([\w.-]+(?:\/[\w.-]+)+)!(\d+)$/);
  if (bang) return make("mr", bang[1] as string, Number(bang[2]));
  const short = text.includes("/-/") ? null : text.match(/^([\w.-]+(?:\/[\w.-]+)+)\/(pipelines|jobs)\/(\d+)$/);
  if (short)
    return make(
      short[2] === "pipelines" ? "pipeline" : "job",
      short[1] as string,
      Number(short[3]),
    );
  return null;
}

function make(kind: GitlabRef["kind"], project: string, id: number): GitlabRef {
  const seg = kind === "mr" ? "merge_requests" : kind === "pipeline" ? "pipelines" : "jobs";
  return { kind, project, id, url: `${GITLAB_HOST}/${project}/-/${seg}/${id}` };
}

export function refLabel(ref: GitlabRef): string {
  if (ref.kind === "mr") return `${ref.project}!${ref.id}`;
  return `${ref.project} ${ref.kind} ${ref.id}`;
}

export class Gitlab {
  constructor(private readonly root: () => string) {}

  private async api(path: string, signal?: AbortSignal): Promise<string> {
    const cmd = WORKSPACE_WRAPPER ? `${this.root()}/${WORKSPACE_WRAPPER}` : "glab";
    const args = WORKSPACE_WRAPPER ? ["exec", "glab", "api", path] : ["api", path];
    const res = await run(cmd, args, {
      cwd: this.root(),
      timeoutMs: 45_000,
      signal,
    });
    if (res.code !== 0) {
      throw new Error(
        `glab api ${path.split("?")[0]} failed (${res.timedOut ? "timeout" : `exit ${res.code}`}): ${clip(res.stderr || res.stdout, 300)}`,
      );
    }
    return res.stdout;
  }

  async json<T>(path: string, signal?: AbortSignal): Promise<T> {
    return JSON.parse(await this.api(path, signal)) as T;
  }

  async text(path: string, signal?: AbortSignal): Promise<string> {
    return this.api(path, signal);
  }

  /** Returns `{ state, terminal, outcome, detail }` for a watched GitLab object. */
  async check(ref: GitlabRef, signal?: AbortSignal, prevState?: string | null): Promise<CheckResult> {
    const p = `projects/${encodeURIComponent(ref.project)}`;
    if (ref.kind === "mr") {
      const mr = await this.json<RawMr>(`${p}/merge_requests/${ref.id}`, signal);
      return evaluateMr(mr, prevState);
    }
    if (ref.kind === "pipeline") {
      const pl = await this.json<{ status: string; ref: string }>(
        `${p}/pipelines/${ref.id}`,
        signal,
      );
      let detail = `ref ${pl.ref}`;
      if (pl.status === "failed" || pl.status === "manual") {
        const jobs = await this.json<RawJob[]>(
          `${p}/pipelines/${ref.id}/jobs?per_page=100`,
          signal,
        ).catch(() => []);
        const interesting = jobs.filter((j) => j.status === pl.status);
        if (interesting.length > 0)
          detail += `; ${pl.status} jobs: ${interesting
            .slice(0, 8)
            .map((j) => `${j.name} (${GITLAB_HOST}/${ref.project}/-/jobs/${j.id})`)
            .join(", ")}`;
      }
      return { ...terminalFor(pl.status), state: pl.status, detail };
    }
    const job = await this.json<RawJob>(`${p}/jobs/${ref.id}`, signal);
    let detail = `${job.stage}/${job.name}`;
    if (job.status === "failed") {
      if (job.failure_reason) detail += ` — ${job.failure_reason}`;
      const trace = await this.text(`${p}/jobs/${ref.id}/trace`, signal).catch(() => "");
      const tail = trace
        .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .slice(-12)
        .join("\n");
      if (tail) detail += `\nLast log lines:\n${clip(tail, 1500)}`;
    }
    return { ...terminalFor(job.status), state: job.status, detail };
  }

}

// GitLab re-runs its mergeability check now and then; these short-lived
// statuses say nothing new, so the watcher keeps the last real status.
const TRANSIENT_MERGE = new Set(["checking", "unchecked", "preparing", "approvals_syncing"]);
// Already shown by the draft flag or the pipeline status.
const REDUNDANT_MERGE = new Set(["draft_status", "ci_must_pass", "ci_still_running"]);

/** The " · <status>" part of an open MR's state, stable across GitLab's rechecks. */
export function mergeSuffix(status: string, prevState?: string | null): string {
  if (REDUNDANT_MERGE.has(status)) return "";
  if (TRANSIENT_MERGE.has(status)) {
    const m = prevState?.match(/^open(?: \(draft\))? · pipeline [^·]+( · .+)$/);
    return m ? m[1] : "";
  }
  return ` · ${status}`;
}

export interface CheckResult {
  state: string;
  terminal: boolean;
  outcome: "success" | "failure" | "cancelled" | null;
  detail: string | null;
}

function terminalFor(status: string): Pick<CheckResult, "terminal" | "outcome"> {
  switch (status) {
    case "success":
      return { terminal: true, outcome: "success" };
    case "failed":
      return { terminal: true, outcome: "failure" };
    case "canceled":
    case "cancelled":
    case "skipped":
      return { terminal: true, outcome: "cancelled" };
    default:
      return { terminal: false, outcome: null };
  }
}

interface DraftPipelineState {
  id: number;
  status: string;
}

function previousDraftPipeline(prevState?: string | null): DraftPipelineState | null {
  const match = prevState?.match(/^open \(draft\) · pipeline (\d+) ([^·\s]+)(?: · .+)?$/);
  return match ? { id: Number(match[1]), status: match[2] as string } : null;
}

function isCurrentHeadPipeline(mr: RawMr): boolean {
  const pipeline = mr.head_pipeline;
  if (!pipeline) return false;
  // Merged-results pipelines run on a temporary merge commit, so their SHA does not
  // equal the source head. GitLab's merge-request pipeline association covers both
  // detached and merged-results pipelines for the MR's current head.
  if (pipeline.source === "merge_request_event") return true;
  const head = mr.diff_refs?.head_sha ?? mr.diff_head_sha ?? mr.sha;
  return Boolean(head && pipeline.sha && head === pipeline.sha);
}

export function evaluateMr(mr: RawMr, prevState?: string | null): CheckResult {
  if (mr.state === "merged")
    return { state: "merged", terminal: true, outcome: "success", detail: mr.title };
  if (mr.state === "closed")
    return { state: "closed", terminal: true, outcome: "cancelled", detail: mr.title };
  const pipeline = mr.head_pipeline;
  const pipe = pipeline?.status ?? "no pipeline";
  const merge = mergeSuffix(mr.detailed_merge_status, prevState);
  const pipeRef = mr.draft && pipeline?.id ? `pipeline ${pipeline.id} ${pipe}` : `pipeline ${pipe}`;
  const state = `open${mr.draft ? " (draft)" : ""} · ${pipeRef}${merge}`;
  // A draft MR cannot merge while draft, but an already-terminal head pipeline can be
  // replaced seconds later by a retry or a newer commit. Finish only for the current
  // head after observing that pipeline running, or after the same terminal pipeline
  // remains finished at a later check. The pipeline id in state survives reloads.
  if (mr.draft && pipeline) {
    const end = terminalFor(pipe);
    if (end.terminal && isCurrentHeadPipeline(mr)) {
      const previous = previousDraftPipeline(prevState);
      const samePipeline = previous?.id === pipeline.id;
      const sawRunning = samePipeline && previous?.status === "running";
      const stillFinished = samePipeline && previous?.status === pipe;
      if (sawRunning || stillFinished) {
        return {
          state,
          terminal: true,
          outcome: end.outcome,
          detail: `${mr.title} (draft MR cannot merge; head ${pipeRef}${pipeline.web_url ? ` · ${pipeline.web_url}` : ""})`,
        };
      }
      return {
        state,
        terminal: false,
        outcome: null,
        detail: `${mr.title} (head ${pipeRef}; checking again before finishing the draft watch)`,
      };
    }
    if (end.terminal) {
      return {
        state,
        terminal: false,
        outcome: null,
        detail: `${mr.title} (${pipeRef} is not for the current merge request head)`,
      };
    }
  }
  return { state, terminal: false, outcome: null, detail: mr.title };
}

export interface RawMr {
  title: string;
  draft: boolean;
  state: string;
  detailed_merge_status: string;
  sha?: string;
  diff_head_sha?: string | null;
  diff_refs?: { head_sha?: string | null } | null;
  head_pipeline?: {
    id?: number;
    status: string;
    web_url?: string;
    sha?: string;
    source?: string;
  } | null;
}
interface RawJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  failure_reason?: string;
}
