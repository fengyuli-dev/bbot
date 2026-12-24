import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "./fake-host.mjs";
import plugin, { setRunOverride } from "../dist/server.js";

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const text = (m) => m.input.map((b) => b.text).join("\n");

test("the plugin keeps non-production questions with the team", async (t) => {
  const threads = new Map();
  const spawned = [];
  const sent = [];
  let host = createFakePluginHost({
    pluginId: "bbot",
    sdk: {
      projects: { list: async () => [{ id: "proj_test", name: "Workspace", sources: [{ path: tmpdir(), isDefault: true }] }] },
      providers: { list: async () => [] },
      threads: {
        get: async ({ threadId }) => {
          const thread = threads.get(threadId);
          if (!thread) throw Object.assign(new Error("missing"), { status: 404 });
          return thread;
        },
        spawn: async (payload) => {
          const thread = makeThreadResponse({ id: `thr_${spawned.length + 1}`, status: "idle", title: payload.title });
          spawned.push({ thread, ...payload });
          threads.set(thread.id, thread);
          return thread;
        },
        send: async (message) => { sent.push(message); },
        update: async () => {},
        archive: async () => {},
        stop: async () => {},
        events: { list: async () => [] },
        timeline: async () => ({ rows: [] }),
        promptHistory: async () => [],
        queuedMessages: { list: async () => [], delete: async () => {} },
      },
    },
  });
  t.after(async () => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  const db = host.bb.storage.database();
  for (const [key, id] of [["chiefThreadId", "thr_chief"], ["relayThreadId", "thr_relay"]]) {
    threads.set(id, makeThreadResponse({ id, status: "idle" }));
    db.prepare("INSERT INTO strings (key, value) VALUES (?, ?)").run(key, id);
  }
  host = await host.harness.lifecycle.reload(plugin);
  const live = host.bb.storage.database();
  live.prepare("UPDATE meta SET value = 0 WHERE key = 'chiefStale'").run();
  const cli = (argv, threadId) => host.harness.behavior.runCli(argv, { threadId, projectId: "proj_test" });
  const ok = async (argv, threadId) => {
    const result = await cli(argv, threadId);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };
  const row = (id) => live.prepare("SELECT status, waiting_for, attention FROM tasks WHERE id = ?").get(id);
  const lastStatus = (id) => live.prepare("SELECT text FROM task_activity WHERE task_id = ? AND kind = 'status' ORDER BY id DESC LIMIT 1").get(id)?.text;
  const approvals = () => live.prepare("SELECT id, action, details, status FROM approvals ORDER BY id").all();
  const notices = () => host.harness.inspection.realtimeSignals.filter((s) => s.channel === "notice");
  const run = (id, thread, extra = {}) => {
    live.prepare(`UPDATE tasks SET status = 'running', thread_id = ?, review_mode = ? , worker_level = 'hard' WHERE id = ?`)
      .run(thread, extra.review ?? "none", id);
    threads.set(thread, makeThreadResponse({ id: thread, status: "active" }));
  };

  // A goal with its lead, and a job under it.
  const added = await ok(["goal", "add", "Ship the candidate", "--title", "Ship the candidate"], "thr_chief");
  const goalId = Number(added.match(/O-(\d+)/)[1]);
  const lead = added.match(/@thread:(\S+)/)[1];
  await ok(["add", "Candidate benchmark", "--name", "bench-run", "--for-user", "Benchmark the candidate."], "thr_chief");
  live.prepare("UPDATE tasks SET goal_id = ?, parent_id = ? WHERE id = 'bench-run'").run(goalId, `o-${goalId}`);
  run("bench-run", "thr_bench_run");

  const critic = "thr_critic";
  threads.set(critic, makeThreadResponse({ id: critic, status: "active" }));
  live.prepare("UPDATE specialists SET desk_thread_id = ? WHERE handle = 'critic'").run(critic);
  const proposal = async (args, thread = "thr_bench_run") => (await ok(args, thread)).match(/P-\d+/)[0];
  const allow = (id) => ok(["pause", "review", id, "--allow"], critic);
  const sendBack = (id) => ok(["pause", "review", id, "--return", "Proceed with your recommendation", "--basis", "Decide routine details and continue"], critic);
  const start = sent.length;
  assert.doesNotMatch(await ok(["approval", "request", "--help"], lead), /--rule/);
  const copy = await proposal(["approval", "request", "copy the image", "--rule", "convenience", "--details", "new tag"]);
  await settle();
  assert.ok(sent.slice(start).some(m => m.threadId === critic && m.mode === "steer-if-active" && text(m).includes(copy)));
  assert.equal(sent.slice(start).some(m => m.threadId === lead), false);
  assert.equal(approvals().length, 0);
  assert.notEqual((await cli(["pause", "review", copy, "--allow"], lead)).exitCode, 0);
  assert.notEqual((await cli(["pause", "review", copy, "--return", "why"], critic)).exitCode, 0);
  await sendBack(copy);
  assert.equal(approvals().length, 0);
  assert.ok(sent.some(m => m.threadId === "thr_bench_run" && /Proceed with your recommendation.*Decide routine details/.test(text(m))));
  assert.notEqual((await cli(["pause", "review", copy, "--allow"], critic)).exitCode, 0);
  assert.notEqual((await cli(["move", "bench-run", "needs_you"], lead)).exitCode, 0);
  assert.notEqual((await cli(["pause", "show", copy], lead)).exitCode, 0);
  const old = await proposal(["approval", "request", "deploy to production", "--details", "original plan"]);
  const prod = await proposal(["approval", "request", "deploy to production", "--details", "Why, change, undo"]);
  await allow(prod);
  assert.notEqual((await cli(["pause", "review", old, "--allow"], critic)).exitCode, 0);
  const [filed] = approvals();
  assert.equal(filed.status, "pending");
  assert.equal(filed.details, "Why, change, undo");
  live.prepare("UPDATE approvals SET status = 'withdrawn' WHERE id = ?").run(filed.id);
  for (const flags of [[], ["--force"]]) {
    const id = await proposal(["block", ...flags, "--reason", "I recommend a retry. Should I pick that option?"]);
    assert.equal(row("bench-run").status, "running");
    await sendBack(id);
    assert.equal(row("bench-run").status, "running");
  }
  for (const front of [lead, "thr_chief"]) {
    const question = "Which goal should take the shared GPUs?";
    const id = await proposal(["pause", "propose", question, "--reason", "Conflicting deadlines"], front);
    const show = ["brief", "--pause", id];
    assert.notEqual((await cli(show, front)).exitCode, 0);
    await allow(id);
    assert.notEqual((await cli(show, front === lead ? "thr_chief" : lead)).exitCode, 0);
    assert.ok((await ok(show, front)).endsWith(question));
    assert.notEqual((await cli(show, front)).exitCode, 0);
    const returned = await proposal(["pause", "propose", question, "--reason", "Already decided"], front);
    await sendBack(returned);
    assert.notEqual((await cli(["brief", "--pause", returned], front)).exitCode, 0);
  }

  const beforeBlock = sent.length;
  const block = await proposal(["block", "--reason", "Need the staging API token"]);
  assert.equal(row("bench-run").status, "running");
  await allow(block);
  await settle();
  assert.deepEqual({ ...row("bench-run"), attention: undefined }, { status: "needs_you", waiting_for: `O-${goalId}'s lead`, attention: undefined });
  assert.match(lastStatus("bench-run"), new RegExp(`Running → Waiting on O-${goalId}'s lead: Blocked$`));
  assert.ok(sent.slice(beforeBlock).some((m) => m.threadId === lead && /bench-run[\s\S]*is BLOCKED/.test(text(m))), "the lead hears at once");
  const list = await ok(["list"], "thr_chief");
  assert.match(list, new RegExp(`bench-run Waiting on O-${goalId}'s lead`));
  assert.doesNotMatch(list.split("\n").find((l) => l.startsWith("bench-run")), /Needs you/);
  assert.match(await ok(["show", "bench-run"], "thr_chief"), new RegExp(`Job · Waiting on O-${goalId}'s lead`));
  const shown = JSON.parse(await ok(["show", "bench-run", "--json"], "thr_chief"));
  assert.equal(shown.heldBy ?? shown.task?.heldBy, `O-${goalId}'s lead`);
  // The lead answers; the job runs again and no longer waits on anyone.
  await ok(["reply", "bench-run", "Token added"], lead);
  assert.equal(row("bench-run").status, "running");
  assert.equal(row("bench-run").waiting_for, null);
  // 4. A Chief job's block waits on the Chief.
  await ok(["add", "Look at the logs", "--name", "logs", "--to", "rollout", "--for-user", "Look at logs."], "thr_chief");
  run("logs", "thr_logs");
  await allow(await proposal(["block", "--reason", "Need the cluster name"], "thr_logs"));
  assert.equal(row("logs").waiting_for, "the Chief");

  // 5. A review that does not converge goes to the goal's lead, with no user notice, and the
  // lead may settle it.
  await ok(["add", "Candidate soak", "--name", "soak", "--for-user", "Soak the candidate."], "thr_chief");
  live.prepare("UPDATE tasks SET goal_id = ?, parent_id = ? WHERE id = 'soak'").run(goalId, `o-${goalId}`);
  run("soak", "thr_soak", { review: "agent" });
  live.prepare("UPDATE tasks SET status = 'review', review_rounds = 2, summary = 'Soak passed' WHERE id = 'soak'").run();
  const noticesBefore = notices().length;
  const beforeReview = sent.length;
  await ok(["review", "soak", "--changes", "1. Missing the 95th percentile"], "thr_chief");
  await settle();
  assert.equal(row("soak").status, "needs_you");
  assert.equal(row("soak").waiting_for, `O-${goalId}'s lead`);
  assert.match(lastStatus("soak"), new RegExp(`Review → Waiting on O-${goalId}'s lead: Review did not converge$`));
  assert.equal(notices().slice(noticesBefore).some((n) => /needs a decision/.test(n.payload.title)), false, "no 'needs a decision' notice for the user");
  assert.ok(sent.slice(beforeReview).some((m) => m.threadId === lead && /soak[\s\S]*did not converge after 3 review rounds/.test(text(m))));
  await ok(["move", "soak", "done"], lead);
  assert.equal(row("soak").status, "done");

  // 6. Only allowlisted local read-only watch commands run directly (no shell, no approval);
  // shell syntax, redirects, stdin "-", network/remote commands, and unverified commands/options
  // wait for approval and execute nothing.
  run("bench-run", "thr_bench_run");
  const executed = [];
  t.after(() => setRunOverride(null));
  setRunOverride(async (command, args) => {
    executed.push({ command, args: [...args] });
    return { code: 0, stdout: "done\n", stderr: "", timedOut: false };
  });

  const watchHelp = await ok(["watch", "--help"], "thr_chief");
  assert.match(watchHelp, /allowlist/i);
  assert.doesNotMatch(watchHelp, /--command runs a shell check only after/i);

  const allowedDirect = [
    ["echo done", "echo", ["done"]],
    ["grep ready run.log", "grep", ["ready", "run.log"]],
    ["grep -qE 'Server is ready|health check passed' /tmp/slurm-123456.out", "grep", ["-qE", "Server is ready|health check passed", "/tmp/slurm-123456.out"]],
    ["grep -c x /etc/hostname", "grep", ["-c", "x", "/etc/hostname"]],
    ["grep -s -e ready -e complete /tmp/run.log", "grep", ["-s", "-e", "ready", "-e", "complete", "/tmp/run.log"]],
    ["tail -n 20 /tmp/run.log", "tail", ["-n", "20", "/tmp/run.log"]],
    ["head -n 5 /etc/hostname", "head", ["-n", "5", "/etc/hostname"]],
    // The numeric short form "-N" is the same as "-n N" for head and tail, and runs as "-n N".
    ["tail -1 /tmp/run.log", "tail", ["-n", "1", "/tmp/run.log"]],
    ["head -20 /etc/hostname", "head", ["-n", "20", "/etc/hostname"]],
    ["tail -q -3 /tmp/a.log /tmp/b.log", "tail", ["-q", "-n", "3", "/tmp/a.log", "/tmp/b.log"]],
    ["tail -- -1", "tail", ["--", "-1"]],
    ["wc -l /etc/hostname", "wc", ["-l", "/etc/hostname"]],
    ["ls -1 /tmp", "ls", ["-1", "/tmp"]],
    ["test -f /etc/hostname", "test", ["-f", "/etc/hostname"]],
    ["git status --short", "git", ["status", "--short"]],
    ["git -C /tmp/repo rev-parse --short HEAD", "git", ["-C", "/tmp/repo", "rev-parse", "--short", "HEAD"]],
  ];
  for (const [command, wantProg, wantArgs] of allowedDirect) {
    const before = executed.length;
    const w = JSON.parse(await ok(["watch", "--command", command, "--until", "done", "--eta", "10m", "--json"], "thr_bench_run"));
    assert.notEqual(w.phase, "pending", `${command} runs without approval`);
    assert.equal(w.approvalId ?? null, null);
    assert.equal(executed.length, before + 1, `${command} executed once`);
    assert.deepEqual(executed[before], { command: wantProg, args: wantArgs }, `${command} ran directly without a shell`);
    assert.notEqual(executed[before].command, "/bin/zsh");
  }
  assert.equal(approvals().filter((a) => a.status === "pending").length, 0, "no approval filed for allowlisted direct checks");

  const writer = JSON.parse(await ok(["watch", "--command", "rm -rf /tmp/nothing-here", "--eta", "10m", "--json"], "thr_bench_run"));
  assert.equal(writer.phase, "pending");
  assert.match(writer.notAllowlisted, /"rm" is not on the local read-only allowlist/);
  assert.equal(approvals().filter(a => a.status === "pending").length, 0);
  await allow(writer.proposal.match(/P-\d+/)[0]);
  const pending = approvals().filter((a) => a.status === "pending");
  assert.equal(pending.length, 1);
  assert.match(pending[0].details, /NOT clearly read-only/);
  // The text reply says why before the request falls through to the user.
  const whyText = await ok(["watch", "--command", "tail -f /tmp/why.log", "--eta", "10m"], "thr_bench_run");
  assert.match(whyText, /^Not on the read-only allowlist: tail option "-f" needs approval; no allowlisted equivalent was recognized\. w\S+ waits for review/);

  // A command with an exactly equivalent allowlisted form is refused with that form, and nothing is
  // filed or executed: the agent re-runs the watch without asking the user.
  const returnedWatch = whyText.match(/P-\d+/)[0];
  await sendBack(returnedWatch);
  assert.equal(live.prepare("SELECT phase FROM watches WHERE target = 'tail -f /tmp/why.log'").get().phase, "stopped");
  assert.equal(approvals().length, 2);
  const approvalsBeforeHints = approvals().length;
  const watchCount = () => live.prepare("SELECT COUNT(*) n FROM watches").get().n;
  for (const [command, use] of [
    ["tail -n1 /tmp/run.log", "tail -n 1 /tmp/run.log"],
    ["tail --lines=5 /tmp/run.log", "tail --lines 5 /tmp/run.log"],
    // Review round 1: rewrites stop at "--" and compose (path + attached count, pipe + path).
    ["tail -n1 -- -n2", "tail -n 1 -- -n2"],
    ["cat /etc/hostname | /usr/bin/head -n1", "head -n 1 /etc/hostname"],
    ["grep -m1 ready run.log", "grep -m 1 ready run.log"],
    ["grep --max-count=1 -A2 ready run.log", "grep --max-count 1 -A 2 ready run.log"],
    ["/bin/grep -m1 ready run.log", "grep -m 1 ready run.log"],
    ["git log -n1 --oneline", "git log -n 1 --oneline"],
    ["cd /tmp/repo && /usr/bin/git log -n1", "git -C /tmp/repo log -n 1"],
    ["tail -n1 '$(printf marker)'", "tail -n 1 '$(printf marker)'"],
    ["head -n5 /etc/hostname", "head -n 5 /etc/hostname"],
    ["cat /tmp/run.log | tail -1", "tail -1 /tmp/run.log"],
    ["cat '/tmp/my run.log' | tail -n 1", "tail -n 1 '/tmp/my run.log'"],
    ["cat /tmp/run.log | head -n 3", "head -n 3 /tmp/run.log"],
    ["/usr/bin/tail -n 1 /tmp/run.log", "tail -n 1 /tmp/run.log"],
    ["/bin/grep ready run.log", "grep ready run.log"],
    ["cd /tmp/repo && git rev-parse --short HEAD", "git -C /tmp/repo rev-parse --short HEAD"],
  ]) {
    const [watchesBefore, execBefore] = [watchCount(), executed.length];
    const refused = await cli(["watch", "--command", command, "--eta", "10m"], "thr_bench_run");
    assert.equal(watchCount(), watchesBefore, `${command} created no watcher`);
    assert.equal(executed.length, execBefore, `${command} executed nothing`);
    assert.notEqual(refused.exitCode, 0, `${command} is refused`);
    assert.ok(refused.stderr.includes(`Use ${use} (same check, runs without approval)`), `${command} -> ${use}: ${refused.stderr}`);
    assert.match(refused.stderr, /Not on the read-only allowlist: /, `${command} says why`);
    // The hint is shell-quoted: copied into a shell it yields the exact suggested command, with no
    // substitution run (round 1: JSON quoting let "$(...)" execute).
    const quoted = refused.stderr.match(/bb bbot watch --command ('(?:[^']|'\\'')*')/)?.[1];
    assert.ok(quoted, `${command} hint shows a shell-quoted command: ${refused.stderr}`);
    assert.equal(execFileSync("/bin/sh", ["-c", `printf %s ${quoted}`], { encoding: "utf8" }), use, `${command} hint round-trips through sh`);
    const rerun = JSON.parse(await ok(["watch", "--command", use, "--eta", "10m", "--json"], "thr_bench_run"));
    assert.notEqual(rerun.phase, "pending", `${use} runs without approval`);
  }
  assert.equal(approvals().length, approvalsBeforeHints, "no approval filed when an allowlisted form exists");
  // The user's own watch is not refused: the user needs no approval.
  const userRun = await cli(["watch", "--command", "cat /tmp/run.log | tail -1", "--eta", "10m", "--json"], undefined);
  assert.equal(userRun.exitCode, 0, userRun.stderr);

  const execBeforePending = executed.length;
  const watchPhase = async (command) => JSON.parse(await ok(["watch", "--command", command, "--eta", "10m", "--json"], "thr_bench_run")).phase;
  for (const command of [
    // Round 2 findings: redirects, stdin "-", unverified git subcommands, zsh expansions & braces.
    "grep ready run.log 2>/tmp/err",
    "uniq - /tmp/out",
    "git update-index --add status",
    "echo =(printf hello)",
    "curl {-XPOST,-s} https://example.com",
    // Additional shell features, stdin "-", tee, network/remote commands, unverified options.
    "tee /tmp/unneeded-stops-out",
    "grep ready -",
    "grep ready -- -",
    "grep -e ready -",
    "grep -e ready -- -",
    "grep ready",
    "cat -",
    "head -n 5 -",
    "tail -n 5 -",
    // "-N" stays as strict as "-n N": stdin, no file, zero, signs, suffixes and clusters wait.
    "tail -1 -",
    "head -5 -",
    "tail -1",
    "head -3 -- -",
    "tail -0 /tmp/run.log",
    "tail -n -1 /tmp/run.log",
    "tail -1c /tmp/run.log",
    "tail -1f /tmp/run.log",
    "tail -1q /tmp/run.log",
    "tail -1 -f /tmp/run.log",
    "head -1k /etc/hostname",
    "cat -1 /tmp/run.log",
    "wc -1 /tmp/run.log",
    "grep -1 ready /tmp/run.log",
    "ls -12 /tmp",
    "cat /tmp/run.log | tail -1 /tmp/other.log",
    "cat /tmp/a /tmp/b | tail -1",
    "cat - | tail -1",
    "cat /tmp/run.log | tail -1 -",
    "cat /tmp/run.log | tail -f",
    "cd /tmp/repo && rm -rf x",
    "cd /tmp/repo && git -C /x status",
    "/tmp/bin/tail -1 /tmp/run.log",
    // Round 1: explicit stdin and terminal aliases, in both count forms and after "--".
    "head -2 /dev/stdin", "head -n 2 /dev/stdin", "tail -1 /proc/self/fd/0", "tail -n 1 /proc/self/fd/0",
    "tail -1 /dev/fd/0", "tail -n 1 /dev/fd/0", "tail -1 -- /dev/stdin", "head -n 2 -- /proc/self/fd/0",
    "tail -1 /dev//stdin", "tail -1 /dev/./stdin", "tail -1 ../../../../../dev/stdin", "tail -1 /proc/thread-self/fd/0",
    "tail -1 /proc/1234/task/1234/fd/0", "tail -1 /dev/tty", "cat /dev/stdin", "grep ready /dev/stdin", "wc -l /dev/fd/0",
    "cat /dev/stdin | tail -1", "tail -n1 /dev/stdin",
    // Round 1: a verbose reader names "standard input" from a pipe but the file when direct.
    "cat /tmp/run.log | tail -v -n 1", "cat /tmp/run.log | tail -qv -1", "cat /tmp/run.log | head --verbose -1",
    "cd - && git status",
    "tail -f /tmp/run.log",
    "wc -l -",
    "grep -f /tmp/patterns run.log",
    "grep -qf /tmp/patterns run.log",
    "grep --file=/tmp/patterns run.log",
    "grep -r ready /tmp",
    "grep ready run.log > /tmp/out",
    "grep ready run.log < /tmp/in",
    "grep ready run.log | head -1",
    "grep ready run.log; echo done",
    "grep ready run.log && echo done",
    "ls /tmp/*.log",
    "ls /tmp | wc -l",
    "sort -n /etc/hostname | head -1",
    "curl -sS -m 5 -H 'Accept: application/json' https://127.0.0.1:9/x",
    "glab api --paginate projects/1/pipelines -R group/proj",
    "ssh cluster-a 'grep ready run.log'",
    "git -c core.pager=less status",
    "git -C -c status",
    `echo "$HOME"`,
    // Earlier regression cases (write/exec programs, attached/"="/separate options).
    `awk 'BEGIN { system("touch /tmp/unneeded-stops-x") }'`,
    "sed -n 'w /tmp/unneeded-stops-x' /etc/hostname",
    "sort -o /tmp/unneeded-stops-x /etc/hostname",
    "sort -no /tmp/unneeded-stops-x /etc/hostname",
    "uniq /etc/hostname /tmp/unneeded-stops-x",
    "git diff --output=/tmp/unneeded-stops-x",
    "git -c core.pager=less log",
    "curl -sLo /tmp/unneeded-stops-x https://example.com",
    "curl -c /tmp/unneeded-stops-jar https://example.com",
    "/tmp/unneeded-stops/ls",
    "LD_PRELOAD=/tmp/unneeded-stops.so ls",
    "echo $HOME",
    "find /tmp -fls /tmp/unneeded-stops-x",
    "date -s 2020-01-01",
    "sysctl -w vm.swappiness=10",
    "ssh cluster-a 'sort -o /tmp/unneeded-stops-x /etc/hostname'",
    "glab api --method=POST projects/1/merge_requests/2/notes",
    "glab api -XPOST projects/1/merge_requests/2/notes",
    "glab api -fbody=hi projects/1/merge_requests/2/notes",
    "glab api --field=body=hi projects/1/merge_requests/2/notes",
    "curl -s -T./x https://example.com",
    "curl -s -d@x https://example.com",
    "curl -s -o/tmp/unneeded-stops-x https://example.com",
    "curl -s https://example.com -K./cfg",
    "curl -s --data=x https://example.com",
    "glab api --input=./x projects/1",
    "date -s2020-01-01",
    "git -ccore.pager=less log",
    "git ls-remote --upload-pack=touch origin", "git ls-remote --upload-pack touch origin",
    "git ls-remote --exec=touch origin", "git ls-remote --exec touch origin",
    "git cat-file --filters HEAD:x", "git diff --output /tmp/unneeded-stops-x",
    "sort --output=/tmp/unneeded-stops-x /etc/hostname", "sort --output /tmp/unneeded-stops-x /etc/hostname",
    "sort --compress-program=sh /etc/hostname", "date --set=2020-01-01", "date --set 2020-01-01",
    "curl -s --output=/tmp/unneeded-stops-x https://example.com", "curl -s --output /tmp/unneeded-stops-x https://example.com",
    "curl -s -X POST https://example.com", "curl -s --request=POST https://example.com", "curl -s --upload-file ./x https://example.com",
    "curl -s --config ./cfg https://example.com", "curl -s --header=X:1 https://example.com",
    "glab api -X POST projects/1/merge_requests/2/notes", "glab api --method POST projects/1/merge_requests/2/notes",
    "glab api -f body=hi projects/1/merge_requests/2/notes", "glab api --raw-field=body=hi projects/1", "glab api --input ./x projects/1",
    "glab mr note 2 -m hi", "glab api -Rgroup/proj projects/1",
  ]) {
    assert.equal(await watchPhase(command), "pending", `${command} waits for approval`);
  }
  assert.equal(executed.length, execBeforePending, "no pending command was executed");

  // Real (unmocked) direct read-only log grep check succeeds end-to-end without a shell.
  setRunOverride(null);
  const dir = mkdtempSync(join(tmpdir(), "agent-team-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logFile = join(dir, "server.log");
  writeFileSync(logFile, "booting...\nServer is ready\n");
  const realGrep = JSON.parse(await ok([
    "watch", "--command", `grep -E 'Server is ready|Application startup complete' ${logFile}`,
    "--until", "Server is ready", "--eta", "10m", "--json",
  ], "thr_bench_run"));
  assert.equal(realGrep.phase, "finished");
  assert.equal(realGrep.outcome, "success");
  assert.equal(realGrep.state, "Server is ready");
  // Real "tail -q -1" (raw GNU tail rejects "-1" after another option; the plugin runs "-n 1").
  const realTail = JSON.parse(await ok([
    "watch", "--command", `tail -q -1 ${logFile}`, "--until", "^Server is ready$", "--eta", "10m", "--json",
  ], "thr_bench_run"));
  assert.equal(realTail.phase, "finished");
  assert.equal(realTail.outcome, "success");
  assert.equal(realTail.state, "Server is ready");
});
