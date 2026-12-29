// The rule in src/activity.ts, one line at a time: a row reads "running" only while something
// really moves behind it. Built from plain inputs, so every case is one small picture.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

registerHooks({
  resolve: (name, context, next) => next(name.startsWith(".") && !/\.\w+$/.test(name) ? `${name}.ts` : name, context),
});
const { buildAttention, buildPicture } = await import("../src/attention.ts");
const { GRACE_MS, CHASE_MS, DISPATCH_EVERY_MS, STALL_MS, WATCH_STALL_MS, nextChangeAt } = await import("../src/activity.ts");
const { createVersionCheck, jobWord, VERSION_CHECK_MS } = await import("../src/ui/attention-words.ts");

const NOW = Date.parse("2026-01-15T14:00:00-08:00");
const min = 60_000, hour = 60 * min;
const CHIEF = "chief", LEAD = "lead", CRITIC = "critic", OTHER = "other-lead";
const plan = "plan-1";

const task = (id, over = {}) => ({
  id, kind: "task", title: `Job ${id}`, userIntro: null, status: "running", attention: null, assignee: "ops", goalId: 1,
  threadId: `t-${id}`, reviewerThreadId: null, reviewMode: "agent", reviewRounds: 0, createdAt: NOW - 6 * hour, updatedAt: NOW - 6 * hour,
  startedAt: NOW - 6 * hour, finishedAt: null, blockedBy: [], dependsOn: [], activeWatches: 0, waitingOn: null, heldBy: null,
  awaitingFollowUp: false, waitingSince: null, ...over,
});
const watch = (over = {}) => ({ id: "w", taskId: "a", threadId: null, kind: "command", target: "poll", label: "outside run", phase: "watching", state: "running", overdue: false, etaAt: null, lastChangeAt: null, ...over });
const lateWatch = (over = {}) => watch({ overdue: true, etaAt: NOW - WATCH_STALL_MS, ...over });
/** One goal with a lead, a Chief and a critic, all at rest; `over` adds what a case needs. */
function picture(over = {}) {
  const { live = {}, slots = 1, tasks = [], goal = {}, capture, ...rest } = over;
  const input = {
    now: NOW, chiefThreadId: CHIEF, criticThreadId: CRITIC,
    threadStatus: { [CHIEF]: "idle", [LEAD]: "idle", [CRITIC]: "idle", [OTHER]: "idle", ...live },
    goals: [
      { id: 1, title: "demo", leadTitle: "demo", leadThreadId: LEAD, planTaskId: plan, status: "open", userHoldReason: null, leadWaitReason: null, updatedAt: NOW, note: null, ...goal },
      { id: 2, title: "other", leadTitle: "other", leadThreadId: OTHER, planTaskId: "plan-2", status: "open", userHoldReason: null, leadWaitReason: null, updatedAt: NOW, note: null },
    ],
    progress: [], tasks, reviews: tasks.filter((t) => t.status === "review").map((t) => ({ task: t, queued: !t.reviewerThreadId })),
    estimate: () => ({ expectedAt: null, pastMedian: false, basis: "none" }),
    jobActivity: Object.fromEntries(tasks.map((t) => [t.id, { status: live[t.status === "review" ? t.reviewerThreadId : t.threadId] ?? "idle", at: null, pending: false }])),
    approvals: [], watches: [], maxParallel: () => slots, startableSince: Object.fromEntries(tasks.map((t) => [t.id, NOW])), pendingSteps: [], decisions: [], concerns: [], ...rest,
  };
  capture?.(input);
  return buildAttention(input);
}
const stateOf = (a, id) => (id === CHIEF ? a.chief.state : a.goals.find((g) => g.key === (id === LEAD ? "g1" : "g2"))?.state ?? null);
const row = (over) => stateOf(picture(over), LEAD);
const active = (...ids) => Object.fromEntries(ids.map((id) => [id, "active"]));
const signOff = (since) => task(plan, { kind: "goal", status: "review", updatedAt: since, attention: "Waiting for the critic's sign-off" });
const asked = (since, over = {}) => ({ a: { threadIds: [CHIEF], jobIds: [], since, ...over } });
const step = (handlerThreadId, over = {}) => ({ jobId: null, threadId: LEAD, handlerThreadId, at: NOW - hour, ...over });
const held = { status: "needs_you", heldBy: "the Chief", attention: "Blocked by an outage" };

// ---- every line of the rule, with something moving behind it and without
const CASES = {
  "a job whose agent is working": {
    moving: [{ tasks: [task("a")], live: active("t-a") }, { tasks: [task("a")], live: { "t-a": "starting" } }, { tasks: [task("a")], queuedThreadIds: ["t-a"] }],
    still: { idle: [{ tasks: [task("a")] }] },
  },
  "a lead with a message that will start its turn": {
    moving: [{ queuedThreadIds: [LEAD] }],
    still: { idle: [{}] },
  },
  "an outside step under a watch": {
    moving: [
      { tasks: [task("a")], watches: [watch()] },
      { watches: [watch({ taskId: plan })] },
      { watches: [watch({ taskId: null, threadId: LEAD })] },
    ],
    still: { idle: [{ tasks: [task("a")], watches: [watch({ phase: "finished", lastChangeAt: NOW - min })] }], stalled: [{ tasks: [task("a")], watches: [lateWatch()] }] },
  },
  "a job queued for a slot": {
    moving: [
      { tasks: [task("a", { status: "ready", threadId: null })] },
      { tasks: [task("a", { status: "ready", threadId: null }), task("b", { goalId: 2 })], live: active("t-b") },
      { tasks: [task("a", { status: "ready", threadId: null }), task("b", { goalId: 2 })], slots: 2 },
    ],
    still: { idle: [{ tasks: [task("a", { status: "ready", threadId: null }), task("b", { goalId: 2 })] }] },
  },
  "a question to the team": {
    moving: [
      { tasks: [task("a")], answerers: asked(NOW - 5 * hour), live: active(CHIEF) },
      { tasks: [task("a")], answerers: asked(NOW - 5 * hour), queuedThreadIds: [CHIEF] },
      { tasks: [task("a"), task("b", { goalId: 2 })], answerers: asked(NOW - 5 * hour, { jobIds: ["b"] }), live: active("t-b") },
    ],
    still: { idle: [{ tasks: [task("a")], answerers: asked(NOW - CHASE_MS) }], stalled: [{ tasks: [task("a")], answerers: asked(NOW - CHASE_MS - 1) }] },
  },
  "a review": {
    moving: [
      { tasks: [task("a", { status: "review", reviewerThreadId: "r-a" })], live: active("r-a") },
      { tasks: [task("a", { status: "review", reviewerThreadId: "r-a" })], queuedThreadIds: ["r-a"] },
      { tasks: [task("a", { status: "review" })] },
      { tasks: [task("a", { status: "review" }), task("b", { status: "review", reviewerThreadId: "r-b", goalId: 2 })], live: active("r-b") },
    ],
    still: { idle: [
      { tasks: [task("a", { status: "review", reviewerThreadId: "r-a" })] },
      { tasks: [task("a", { status: "review" }), task("b", { status: "review", reviewerThreadId: "r-b", goalId: 2 })] },
    ] },
  },
  "a goal's sign-off": {
    moving: [{ tasks: [signOff(NOW - 5 * hour)], live: active(CRITIC) }, { tasks: [signOff(NOW - 5 * hour)], queuedThreadIds: [CRITIC] }],
    still: { idle: [{ tasks: [signOff(NOW - CHASE_MS)] }], stalled: [{ tasks: [signOff(NOW - CHASE_MS - 1)] }] },
  },
  "an approval or a pause being checked": {
    moving: [
      { pendingSteps: [step(CRITIC)], live: active(CRITIC) },
      { pendingSteps: [step(CHIEF)], live: active(CHIEF) },
      { pendingSteps: [step(CHIEF, { jobId: "a", threadId: "t-a" })], tasks: [task("a")], queuedThreadIds: [CHIEF] },
    ],
    still: { idle: [{ pendingSteps: [step(CRITIC)] }, { pendingSteps: [step(CHIEF, { jobId: "a", threadId: "t-a" })], tasks: [task("a")] }, { pendingSteps: [step(null)] }] },
  },
  "a job that depends on others": {
    moving: [
      { tasks: [task("a", { status: "ready", blockedBy: ["b"] }), task("b", { goalId: 2 })], live: active("t-b") },
      { tasks: [task("a", { status: "ready", blockedBy: ["b", "c"] }), task("b", { goalId: 2 }), task("c", { goalId: 2 })], live: active("t-b", "t-c") },
    ],
    still: {
      idle: [
        { tasks: [task("a", { status: "ready", blockedBy: ["b"] }), task("b", { goalId: 2 })] },
        { tasks: [task("a", { status: "ready", blockedBy: ["b", "c"] }), task("b", { goalId: 2 }), task("c", { goalId: 2 })], live: active("t-b") },
        { tasks: [task("a", { status: "ready", blockedBy: ["b"] }), task("b", { status: "ready", blockedBy: ["a"] })] },
      ],
      waiting: [{ tasks: [task("a", { status: "ready", blockedBy: ["b"] }), task("b", { goalId: 2, ...held })] }],
    },
  },
  "a watch on another job": {
    moving: [
      { tasks: [task("a"), task("b", { goalId: 2 })], watches: [watch({ kind: "task", target: "b" })], live: active("t-b") },
      { tasks: [task("b", { goalId: 2 })], watches: [watch({ taskId: plan, kind: "task", target: "b" })], live: active("t-b") },
      { tasks: [task("a"), task("plan-2", { kind: "goal", goalId: 2 })], watches: [watch({ kind: "task", target: "plan-2" })], live: active(OTHER) },
    ],
    still: {
      idle: [
        { tasks: [task("a"), task("b", { goalId: 2 })], watches: [watch({ kind: "task", target: "b" })] },
        { tasks: [task("a"), task("b")], watches: [watch({ kind: "task", target: "b" }), watch({ id: "w2", taskId: "b", kind: "task", target: "a" })] },
      ],
      waiting: [{ tasks: [task("a"), task("b", { goalId: 2, ...held })], watches: [watch({ kind: "task", target: "b" })] }],
    },
  },
};
for (const [name, { moving, still }] of Object.entries(CASES)) {
  test(`${name}: running while something moves behind it, however long; otherwise not`, () => {
    moving.forEach((c, i) => assert.equal(row(c), "running", `moving ${i + 1}`));
    for (const [word, cases] of Object.entries(still)) cases.forEach((c, i) => assert.equal(row(c), word, `${word} ${i + 1}`));
  });
}

// ---- a job still in Backlog, and which row the work it waits for belongs to
const goalTask = (id, goalId) => task(id, { kind: "goal", goalId, status: "backlog", threadId: null });
const backlog = (id, blockedBy, over = {}) => task(id, { status: "backlog", threadId: null, blockedBy, ...over });
/** What the Chief, both goals and task cards say about one picture. */
function surfaces(over) {
  const a = picture(over), line = (id) => stateOf(a, id);
  return { chief: line(CHIEF), lead: line(LEAD), other: line(OTHER), a, card: (id) => jobWord({ id, kind: "task" }, a)?.label ?? null };
}

test("the Chief at rest is idle when its only open job is in Backlog behind a goal that is running", () => {
  const over = { tasks: [backlog("a", ["plan-2"], { goalId: null }), goalTask("plan-2", 2), task("b", { goalId: 2 })], live: active("t-b") };
  const s = surfaces(over);
  assert.deepEqual([s.chief, s.other, s.lead], ["idle", "running", "idle"]);
  assert.deepEqual([s.a.chief.state, s.a.chief.jobsState, s.a.chief.running, s.card("a")], ["idle", "idle", [], null], "the job is idle");
  assert.deepEqual([s.a.runningCount, s.a.goals[1].running.map((j) => j.taskId)], [1, ["b"]], "runningCount counts the goal's own job only");
  assert.equal(surfaces({ ...over, live: active("t-b", CHIEF) }).chief, "running", "the Chief's own turn");
  assert.equal(surfaces({ ...over, live: active(OTHER) }).chief, "idle", "only the other lead is mid-turn");
  // The moment it becomes Ready it counts again, as before.
  const [job, ...rest] = over.tasks;
  const ready = surfaces({ ...over, tasks: [{ ...job, status: "ready" }, ...rest] });
  assert.deepEqual([ready.chief, ready.a.chief.jobsState, ready.card("a"), ready.a.runningCount], ["running", "running", "Running", 2]);
});

test("a goal row stays running when its Backlog job waits on another goal's running or reviewed work", () => {
  const runningPrereq = { tasks: [backlog("final-check", ["rename-pkg"]), task("rename-pkg", { goalId: 2 })], live: active("t-rename-pkg") };
  const s1 = surfaces(runningPrereq);
  assert.deepEqual([s1.lead, s1.other, s1.chief, s1.card("final-check"), s1.a.goals[0].jobsState, s1.a.runningCount], ["running", "running", "idle", "Running", "running", 2]);

  const reviewPrereq = {
    tasks: [backlog("final-check", ["rename-pkg"]), task("rename-pkg", { goalId: 2, status: "review", reviewerThreadId: "r-rename" })],
    live: active("r-rename"),
  };
  const s2 = surfaces(reviewPrereq);
  assert.deepEqual([s2.lead, s2.other, s2.card("final-check"), s2.a.goals[0].jobsState], ["running", "running", "Running", "running"]);

  const multi = { tasks: [backlog("a", ["b", "c"]), task("b", { goalId: 2 }), task("c", { goalId: null })], live: active("t-b", "t-c") };
  const s3 = surfaces(multi);
  assert.deepEqual([s3.lead, s3.other, s3.chief, s3.card("a"), s3.a.goals[0].jobsState, s3.a.runningCount], ["running", "running", "running", "Running", "running", 3]);

  // A goal row's Backlog job behind a Chief Backlog job behind another goal also stays running (as on c99bd1b).
  const viaChief = {
    tasks: [backlog("g-job", ["c-job"]), backlog("c-job", ["other-job"], { goalId: null }), task("other-job", { goalId: 2 })],
    live: active("t-other-job"),
  };
  const s4 = surfaces(viaChief);
  assert.deepEqual([s4.lead, s4.chief, s4.other, s4.card("g-job"), s4.card("c-job")], ["running", "idle", "running", "Running", null]);

  // A job of a goal that is no longer open is in the Chief's row.
  const closed = surfaces({ tasks: [backlog("a", ["b"], { goalId: null }), task("b", { goalId: 9 })], live: active("t-b") });
  assert.deepEqual([closed.chief, closed.card("a")], ["running", "Running"]);
});

test("a chain of Backlog jobs is idle when the work behind it is in another row, running when it is in its own", () => {
  const chain = (last, over = {}) => ({ tasks: [backlog("a", ["b"], { goalId: null }), backlog("b", ["c"], { goalId: null }), backlog("c", [last], { goalId: null }), task("d", { goalId: 2, ...over })], live: active("t-d") });
  const s = surfaces(chain("d"));
  assert.deepEqual([s.chief, s.other, ...["a", "b", "c", "d"].map(s.card)], ["idle", "running", null, null, null, "Running"]);
  const own = surfaces(chain("d", { goalId: null }));
  assert.deepEqual([own.chief, ...["a", "b", "c", "d"].map(own.card)], ["running", "Running", "Running", "Running", "Running"]);
  // Only the Backlog jobs change: one that is Ready, or watches the chain, reads as before.
  const cut = chain("d"), [a, ...rest] = cut.tasks;
  assert.equal(surfaces({ ...cut, tasks: [{ ...a, status: "ready" }, ...rest] }).chief, "running", "a Ready job at the head");
  assert.equal(surfaces({ ...cut, tasks: [task("a", { goalId: null }), ...rest], watches: [watch({ kind: "task", target: "b" })] }).chief, "running", "a running job that watches it");
  assert.equal(surfaces({ ...cut, tasks: rest, watches: [watch({ taskId: null, threadId: CHIEF, kind: "task", target: "b" })] }).chief, "running", "the Chief itself watches it");
});

test("what a Chief Backlog job behind a goal leaves as it was", () => {
  const chiefWord = (over) => surfaces(over).chief;
  const own = [task("b", { goalId: null }), task("c", { goalId: 2 })];
  for (const status of ["backlog", "ready"]) {
    const a = (...blockedBy) => task("a", { goalId: null, status, threadId: null, blockedBy });
    assert.equal(chiefWord({ tasks: [a("b"), ...own], live: active("t-b") }), "running", `${status}, same row`);
    assert.equal(chiefWord({ tasks: [a("b", "c"), ...own], live: active("t-b", "t-c") }), "running", `${status}, both`);
    assert.equal(chiefWord({ tasks: [a("b"), task("b", { goalId: null })] }), "idle", `${status}, same row at rest`);
    assert.equal(chiefWord({ tasks: [a("b"), task("b", { goalId: 2, ...held })] }), "waiting", `${status}, behind blocked work elsewhere`);
    assert.equal(chiefWord({ tasks: [a("b", "c"), task("b", { goalId: 2, ...held }), own[1]], live: active("t-c") }), "waiting", `${status}, one of two blocked`);
    const ask = { approvals: [{ id: 1, taskId: null, createdAt: NOW, question: { text: "Go ahead?", threadId: CHIEF } }] };
    assert.equal(chiefWord({ tasks: [a("c"), own[1]], live: active("t-c"), ...ask }), "needs-you", `${status}, a question`);
    assert.equal(chiefWord({ tasks: [a("c"), own[1], task("z", { goalId: null })], live: { "t-c": "active", "t-z": "error" } }), "failed", `${status}, a failure`);
    assert.equal(chiefWord({ tasks: [a("c"), own[1], task("z", { goalId: null })], live: active("t-c"), answerers: { z: { threadIds: [OTHER], jobIds: [], since: NOW - hour } } }), status === "ready" ? "running" : "stalled", `${status}, an unanswered question`);
    assert.equal(chiefWord({ tasks: [{ ...a("c"), heldBy: "the Chief" }, own[1]], live: active("t-c") }), "waiting", `${status}, held`);
    assert.equal(chiefWord({ tasks: [a("c"), own[1]], live: active("t-c"), jobChangedAt: { a: NOW - 1 } }), "running", `${status}, just changed`);
  }
  assert.equal(chiefWord({ tasks: [task("a", { goalId: null, status: "ready", threadId: null, blockedBy: ["c"] }), own[1]], live: active("t-c") }), "running", "Ready, another goal");
  // On a goal's row, Backlog behind another goal keeps running over leadWaitReason and an unanswered question, as on c99bd1b.
  const goalWord = (over) => surfaces(over).lead;
  const gBacklog = task("a", { goalId: 1, status: "backlog", threadId: null, blockedBy: ["c"] });
  assert.equal(goalWord({ tasks: [gBacklog, own[1]], live: active("t-c"), goal: { leadWaitReason: "Outage" } }), "running", "goal backlog beats leadWaitReason");
  assert.equal(goalWord({ tasks: [gBacklog, own[1], task("z")], live: active("t-c"), answerers: { z: { threadIds: [OTHER], jobIds: [], since: NOW - hour } } }), "running", "goal backlog beats unanswered question");
});

test("waiting needs a recorded block; a user's hold and a mere record stay idle", () => {
  assert.equal(row({ tasks: [task("a", held)] }), "waiting");
  const goals = (over) => ({ goals: picture().goals && [{ id: 1, title: "demo", leadTitle: "demo", leadThreadId: LEAD, planTaskId: plan, status: "open", userHoldReason: null, leadWaitReason: null, updatedAt: NOW, note: null, ...over }] });
  assert.equal(row(goals({ leadWaitReason: "Outage" })), "waiting");
  assert.equal(row(goals({ leadWaitReason: "Outage", userHoldReason: "Pause" })), "idle");
  assert.equal(row({ ...goals({ leadWaitReason: "Outage" }), tasks: [task("a")], live: active("t-a") }), "running");
});

test("each cause alone, under a state that ranks higher, and removed in either order", () => {
  const higher = {
    "needs-you": { approvals: [{ id: 1, taskId: null, createdAt: NOW, question: { text: "Go ahead?", threadId: LEAD } }] },
    stalled: { tasks: [task("z", { status: "needs_you", threadId: null, attention: "Needs a new owner" })] },
    failed: { tasks: [task("z")], live: { "t-z": "error" } },
  };
  const merge = (a, b) => ({ ...a, ...b, tasks: [...(a.tasks ?? []), ...(b.tasks ?? [])], live: { ...a.live, ...b.live } });
  for (const [name, { moving }] of Object.entries(CASES)) for (const cause of moving) for (const [state, over] of Object.entries(higher)) {
    // A free slot moves a queued job, so the extra job must not take it.
    const c = { ...cause, slots: (cause.slots ?? 1) + (over.tasks && state === "failed" ? 1 : 0) };
    assert.equal(row(merge(c, over)), state, `${name} with ${state}`);
    assert.equal(row(c), "running", `${name} after ${state} clears`);
    assert.equal(row(over), state, `${state} after ${name} ends`);
  }
  assert.equal(row({}), "idle", "both gone");
});

test("a lead's own turn beats a late step, never a question or a failure", () => {
  const late = { tasks: [task("a")], watches: [lateWatch()] };
  const goal = (over) => picture(over).goals[0];
  assert.deepEqual([goal(late).jobsState, goal(late).state], ["stalled", "stalled"]);
  assert.deepEqual([goal({ ...late, live: active(LEAD) }).jobsState, goal({ ...late, live: active(LEAD) }).state], ["stalled", "running"]);
  assert.equal(goal({ tasks: [task("a")], live: { "t-a": "error", [LEAD]: "active" } }).state, "failed");
});

test("an unanswered question or sign-off turns the row red only when nothing else in it moves", () => {
  const late = { tasks: [task("a")], answerers: asked(NOW - hour) };
  const other = { ...late, tasks: [task("a"), task("b")], live: active("t-b") };
  const card = (over) => jobWord({ id: "a", kind: "task" }, picture(over)).label;
  assert.deepEqual([row(late), card(late)], ["stalled", "Stalled"]);
  assert.deepEqual([row(other), card(other)], ["running", "Stalled"], "another job works: only the job's own card is red");
  assert.equal(row({ ...late, live: active(LEAD) }), "running", "the lead is mid-turn");
  assert.equal(row({ ...late, live: active(CHIEF) }), "running", "the answerer is at work");
  const sign = { tasks: [signOff(NOW - hour)] };
  assert.equal(row(sign), "stalled");
  // Both use the sentence a stalled chip already shows; no new words.
  const words = (over) => picture(over).stuck.map((s) => s.text);
  assert.deepEqual(words(late), ["demo: Job a: Taking longer than usual with no recent activity"]);
  assert.deepEqual(words(sign), ["demo: Taking longer than usual with no recent activity"]);
  assert.equal(row({ tasks: [...sign.tasks, task("b")], live: active("t-b") }), "running");
  assert.equal(row({ ...other, watches: [lateWatch()] }), "stalled", "a late watched step is red when 15m late and quiet");
  // The same for the Chief's own jobs.
  const chief = (over) => stateOf(picture(over), CHIEF), mine = [task("a", { goalId: null }), task("b", { goalId: null })];
  assert.equal(chief({ tasks: mine.slice(0, 1), answerers: asked(NOW - hour, { threadIds: [OTHER] }) }), "stalled");
  assert.equal(chief({ tasks: mine, answerers: asked(NOW - hour, { threadIds: [OTHER] }), live: active("t-b") }), "running");
});

test("a late answer or sign-off never turns a held or waiting goal red", () => {
  const cases = { answer: { tasks: [task("a")], answerers: asked(NOW - hour) }, "sign-off": { tasks: [signOff(NOW - hour)] } };
  for (const [what, late] of Object.entries(cases)) {
    for (const [name, goal, line] of [
      ["plain", {}, "stalled"],
      ["held", { userHoldReason: "Not before Monday" }, "idle"],
      ["waiting", { leadWaitReason: "Waiting for the new image" }, "waiting"],
      ["held and waiting", { userHoldReason: "Not before Monday", leadWaitReason: "Waiting for the new image" }, "idle"],
    ]) {
      const a = picture({ ...late, goal });
      assert.deepEqual([stateOf(a, LEAD), a.stuck.length], [line, line === "stalled" ? 1 : 0], `${name} goal, late ${what}`);
      if (what === "answer") assert.equal(jobWord({ id: "a", kind: "task" }, a).label, "Stalled", `${name} goal: the job's own card is judged alone`);
      // What is red today stays red, and real work still shows.
      assert.equal(row({ ...late, goal, watches: [lateWatch({ taskId: plan })] }), "stalled", `${name} goal: a late watched step`);
      assert.equal(row({ ...late, goal, tasks: [...late.tasks, task("b")], live: active("t-b") }), "running", `${name} goal: another job works`);
      const long = { ...late, goal, tasks: [...late.tasks, task("a")].slice(-1), estimate: () => ({ expectedAt: null, pastMedian: true, basis: "similar" }) };
      assert.equal(row(long), "stalled", `${name} goal: a quiet job past every similar one`);
      const both = picture({ ...long, tasks: [...long.tasks, task("b")], live: active("t-b") });
      assert.equal(stateOf(both, LEAD), "stalled", `${name} goal: the same while another job works, as before`);
      assert.deepEqual(both.stuck.map((s) => s.text), ["demo: Job a has run 6 h, longer than any similar job, with no recent activity"]);
    }
  }
});

test("the grace keeps a hand-off running and then ends on time", () => {
  const ended = (ms) => ({ tasks: [task("a")], turnEndedAt: { "t-a": NOW - ms } });
  assert.equal(row(ended(GRACE_MS - 1)), "running");
  assert.equal(row(ended(GRACE_MS)), "idle");
  assert.equal(row({ turnEndedAt: { [LEAD]: NOW - GRACE_MS + 1 } }), "running", "a lead between turns");
  const finished = (ms) => ({ doneTasks: [task("b", { status: "done", finishedAt: NOW - ms })], jobChangedAt: { b: NOW - ms } });
  assert.equal(row(finished(100)), "running", "a finished job is about to wake its lead");
  assert.equal(row(finished(GRACE_MS)), "idle");
  assert.ok(GRACE_MS < 2000, "idle shows within two seconds");
});

test("a free slot counts for one dispatcher interval, or while the dispatcher is starting jobs", () => {
  const cases = [
    { tasks: [task("a", { status: "ready", threadId: null })] },
    { tasks: [task("a", { status: "review" })] },
  ];
  for (const c of cases) {
    const at = (since, over = {}) => row({ ...c, startableSince: { a: since }, ...over });
    assert.equal(at(NOW - DISPATCH_EVERY_MS + 1), "running");
    assert.equal(at(NOW - DISPATCH_EVERY_MS), "idle", "the start never came");
    assert.equal(at(NOW - hour, { dispatcherBusy: true }), "running", "a slow start is ahead of it in the same pass");
    assert.equal(at(NOW, { startableSince: {} }), "idle", "the dispatcher would not start it");
  }
});

test("a late outside step moves nothing, also for a job that depends on it or watches it", () => {
  for (const stuck of [false, true]) {
    const behind = { watches: [stuck ? lateWatch({ taskId: "b" }) : watch({ taskId: "b" })] };
    const line = stuck ? "idle" : "running";
    assert.equal(row({ tasks: [task("a", { status: "ready", blockedBy: ["b"] }), task("b", { goalId: 2 })], ...behind }), line);
    assert.equal(row({ tasks: [task("a"), task("b", { goalId: 2 })], watches: [...behind.watches, watch({ id: "w2", kind: "task", target: "b" })] }), line);
  }
});

test("late watch counts as stuck only when >= 15 min late, agent not mid-turn, and >= 15 min without agent activity", () => {
  // 1) Watch only 14 min past estimate -> NOT stuck (still running).
  const barelyLate = picture({
    tasks: [task("a")],
    watches: [watch({ overdue: true, etaAt: NOW - 14 * min, label: "Slurm 8725026" })],
    jobActivity: { a: { status: "idle", at: NOW - 30 * min, pending: false } },
  });
  assert.deepEqual([barelyLate.goals[0].state, barelyLate.stuck.length, jobWord({ id: "a", kind: "task" }, barelyLate).label], ["running", 0, "Running"]);

  // 2) Watch 20 min past estimate, but agent is mid-turn -> NOT stuck.
  const midTurn = picture({
    tasks: [task("a")],
    live: active("t-a"),
    watches: [watch({ overdue: true, etaAt: NOW - 20 * min, label: "Slurm 8725026" })],
    jobActivity: { a: { status: "active", at: NOW - 30 * min, pending: false } },
  });
  assert.deepEqual([midTurn.goals[0].state, midTurn.stuck.length, jobWord({ id: "a", kind: "task" }, midTurn).label], ["running", 0, "Running"]);

  // 3) Watch 20 min past estimate, agent idle, but agent had activity 10 min ago -> NOT stuck.
  const recentAct = picture({
    tasks: [task("a")],
    watches: [watch({ overdue: true, etaAt: NOW - 20 * min, label: "Slurm 8725026" })],
    jobActivity: { a: { status: "idle", at: NOW - 10 * min, pending: false } },
  });
  assert.deepEqual([recentAct.goals[0].state, recentAct.stuck.length, jobWord({ id: "a", kind: "task" }, recentAct).label], ["running", 0, "Running"]);

  // 4) Watch 20 min past estimate, agent idle, and 18 min since last activity -> STUCK with plain-word reason (no job numbers, file paths, or repo refs).
  const stalled = picture({
    tasks: [task("a")],
    watches: [watch({ kind: "slurm", overdue: true, etaAt: NOW - 20 * min, label: "Slurm 8725026" })],
    jobActivity: { a: { status: "idle", at: NOW - 18 * min, pending: false } },
  });
  assert.deepEqual([stalled.goals[0].state, stalled.stuck.length, jobWord({ id: "a", kind: "task" }, stalled).label], ["stalled", 1, "Stalled"]);
  assert.match(stalled.stuck[0].text, /a test run is 20 min past its estimate with no activity for 18 min/);
  assert.doesNotMatch(stalled.stuck[0].text, /8725026/);

  const fileStalled = picture({
    tasks: [task("a")],
    watches: [watch({ kind: "files", overdue: true, etaAt: NOW - 20 * min, label: "/srv/runs/demo/POINT_DONE on host-a" })],
    jobActivity: { a: { status: "idle", at: NOW - 18 * min, pending: false } },
  });
  assert.match(fileStalled.stuck[0].text, /a file it waits for is 20 min past its estimate with no activity for 18 min/);
  assert.doesNotMatch(fileStalled.stuck[0].text, /POINT_DONE|\/srv\//);

  const pipeStalled = picture({
    tasks: [task("a")],
    watches: [watch({ kind: "pipeline", overdue: true, etaAt: NOW - 20 * min, label: "team/repo!1234" })],
    jobActivity: { a: { status: "idle", at: NOW - 18 * min, pending: false } },
  });
  assert.match(pipeStalled.stuck[0].text, /a build pipeline is 20 min past its estimate with no activity for 18 min/);
  assert.doesNotMatch(pipeStalled.stuck[0].text, /team\/repo|1234/);

  const plainStalled = picture({
    tasks: [task("a")],
    watches: [watch({ kind: "slurm", overdue: true, etaAt: NOW - 20 * min, label: "nightly benchmark" })],
    jobActivity: { a: { status: "idle", at: NOW - 18 * min, pending: false } },
  });
  assert.match(plainStalled.stuck[0].text, /watch for nightly benchmark is 20 min past its estimate with no activity for 18 min/);
});

test("a job watching a blocked job elsewhere reads waiting on its card, as its goal does", () => {
  const a = picture({ tasks: [task("a"), task("b", { goalId: 2, ...held })], watches: [watch({ kind: "task", target: "b" })] });
  assert.deepEqual([stateOf(a, LEAD), jobWord({ id: "a", kind: "task" }, a).state], ["waiting", "waiting"]);
});

test("a job at rest reads Idle on every surface and is not counted as running", () => {
  const a = picture({ tasks: [task("a")] });
  assert.deepEqual([a.runningCount, a.waitingCount, a.goals[0].running, a.idleTaskIds], [0, 0, [], ["a"]]);
  assert.equal(jobWord({ id: "a", kind: "task" }, a).label, "Idle");
  const b = picture({ tasks: [task("a")], live: active("t-a") });
  assert.deepEqual([b.runningCount, b.idleTaskIds, jobWord({ id: "a", kind: "task" }, b).label], [1, [], "Running"]);
});

test("the picture is rebuilt at the moment time alone changes it", () => {
  const base = { now: NOW, watches: [], pendingSteps: [], reviews: [], progress: [], tasks: [] };
  assert.equal(nextChangeAt(base), null);
  assert.equal(nextChangeAt({ ...base, turnEndedAt: { x: NOW - 1000, y: NOW - 200 }, jobChangedAt: { z: NOW - hour } }), NOW - 1000 + GRACE_MS, "the soonest grace");
  assert.equal(nextChangeAt({ ...base, watches: [watch({ etaAt: NOW + min })] }), NOW + min + WATCH_STALL_MS, "a watched step becomes stuck 15 min past its estimate");
  assert.equal(
    nextChangeAt({ ...base, tasks: [task("a")], watches: [watch({ etaAt: NOW - 20 * min })], jobActivity: { a: { status: "idle", at: NOW - 10 * min, pending: false } } }),
    NOW + 5 * min,
    "a late watch with recent agent activity wakes when 15 min of quiet elapses",
  );
  assert.equal(nextChangeAt({ ...base, answerers: asked(NOW - min) }), NOW - min + CHASE_MS + 1, "a question passes its reminder time");
  assert.equal(nextChangeAt({ ...base, reviews: [{ task: signOff(NOW - min), queued: false }] }), NOW - min + CHASE_MS + 1);
  assert.equal(nextChangeAt({ ...base, progress: [{ id: 1, lastUpdateAt: null, nextDueAt: NOW + hour, active: true }] }), NOW + hour, "a lead update becomes late");
  assert.equal(nextChangeAt({ ...base, startableSince: { a: NOW - 10 } }), NOW - 10 + DISPATCH_EVERY_MS, "a start that never came");
  // A quiet job turns red once it has run longer than every similar one and done nothing for an hour.
  const quiet = (longestAt, at) => ({ ...base, tasks: [task("a")], jobActivity: { a: { status: "idle", at } }, estimate: () => ({ expectedAt: null, pastMedian: true, basis: "similar", longestAt }) });
  assert.equal(nextChangeAt(quiet(NOW - hour, NOW - 59 * min)), NOW + min, "the hour is up");
  assert.equal(nextChangeAt(quiet(NOW + 5 * min, NOW - 2 * hour)), NOW + 5 * min, "it outlasts the longest similar job");
  assert.equal(nextChangeAt(quiet(null, NOW - min)), null);
});

test("a page that missed a change signal catches up within about two seconds, with one cheap check per page", async () => {
  let clock = 0, hidden = false, asked = 0, fetched = 0, server = "boot:1", shown, fail = false;
  const check = createVersionCheck(() => clock, () => hidden);
  const current = async () => { asked++; if (fail) throw new Error("offline"); return server; };
  // Three rows and cards on one page each have a timer.
  const beat = async () => { clock += VERSION_CHECK_MS; for (let i = 0; i < 3; i++) await check(current, () => shown, () => { fetched++; shown = server; }); };
  await beat();
  assert.deepEqual([asked, fetched, shown], [1, 1, "boot:1"], "the first load failed: the next check loads the picture");
  asked = fetched = 0;
  await beat();
  assert.deepEqual([asked, fetched], [1, 0], "nothing changed: one question, no picture");
  for (const next of ["boot:2", "boot:3", "after-reload:0"]) { server = next; await beat(); assert.equal(shown, next); }
  assert.deepEqual([asked, fetched], [4, 3]);
  hidden = true; server = "after-reload:1"; await beat();
  assert.deepEqual([asked, fetched], [4, 3], "a hidden page asks nothing");
  hidden = false; fail = true; await beat();
  assert.equal(fetched, 3, "a failed check changes nothing");
  fail = false; await beat();
  assert.equal(shown, "after-reload:1");
});

test("what was never read blanks only the cards that depend on it, never a question", () => {
  const see = (over, { threads = [], queues = [] }) => {
    let input;
    picture({ ...over, capture: (x) => { input = x; } });
    const a = buildPicture(input, { threads: new Set(threads), queues: new Set(queues) });
    return { a, card: (id) => jobWord({ id, kind: "task" }, a)?.state ?? null };
  };
  const board = { tasks: [task("a"), task("b", { goalId: 2 }), task("c", { goalId: 2 })], live: active("t-b") };
  let p = see(board, { threads: ["t-a"] });
  assert.deepEqual([p.card("a"), p.card("b"), p.card("c")], [null, "running", "idle"]);
  p = see(board, { threads: ["t-c"] });
  assert.deepEqual([p.card("b"), p.card("c")], ["running", null], "another job works: its card is known, the unread one is not");
  p = see({ ...board, decisions: [{ id: 1, threadId: LEAD, taskId: null, text: "Which image?", shownAt: NOW }] }, { threads: ["t-a", LEAD] });
  assert.equal(p.a.asks.length, 1);
  p = see(board, {});
  assert.equal(stateOf(p.a, LEAD), "idle");
});
