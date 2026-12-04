/**
 * What happened since you last looked, for a person and, after a gap, for
 * the agent.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brief, briefText } from "../protocol/brief";
import { buildIndex, openIndex } from "../protocol/query";
import { appendRecord, ulid } from "../protocol/record";
import { git, gitRepo, rec, runHook, tmp, writeCapture } from "./helpers";

const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000);
const record = (goal: string, status: "kept" | "abandoned", when: Date) => rec({
  id: ulid(when.getTime()),
  intent: { goal, why: status === "abandoned" ? "goes stale after any write" : undefined },
  outcome: { status, ...(status === "abandoned" ? { recheck: null } : {}) }, ts: when.toISOString(),
});

function repo() {
  const dir = gitRepo();
  appendRecord(dir, record("Old work from last month", "kept", at(40)));
  appendRecord(dir, record("Cache the ref index in memory", "abandoned", at(10)));
  appendRecord(dir, record("Rebuild the index per request", "kept", at(9)));
  return dir;
}

test("the brief counts what happened since, and names the open dead end", async () => {
  const dir = repo();
  const db = openIndex();
  buildIndex(db, dir);
  const b = brief(db, dir, at(14).toISOString());
  expect(b).toMatchObject({ attempts: 2, abandoned: 1 });
  const text = briefText(b);
  expect(text).toContain("(14 days): 2 attempts, 1 abandoned");
  expect(text).toContain('open:   "Cache the ref index in memory"');
  expect(text).toContain("new:    Rebuild the index per request");
  expect(text).not.toContain("Old work from last month");
  db.close();
});

test("after a gap of days, the agent's session starts with what happened meanwhile", async () => {
  const dir = repo();
  const activity = tmp("anvc-brief-act-");
  const state = tmp("anvc-brief-state-");
  const root = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir").replace(/\/\.git$/, "");
  // The last session here was twelve days ago.
  writeCapture(root, [{ session_id: "earlier", event: "UserPromptSubmit", ts: at(12).toISOString(), prompt: "check the cache" }]);
  const start = (session: string, source: string) => runHook("inject", "SessionStart", { session_id: session, cwd: dir, source }, { ANVC_ACTIVITY_DIR: activity, ANVC_STATE_DIR: state })
    ?.hookSpecificOutput.additionalContext as string | undefined;
  expect(start("now", "startup")).toContain("since this repository was last worked on, 12 days ago: 2 attempts recorded, 1 abandoned");
  // A compacted session was here all along, so it has no gap to hear about.
  expect(start("now", "compact")).not.toContain("last worked on");
});

test("a session resumed after days hears what happened since it was last here, once", async () => {
  const dir = repo();
  const env = { ANVC_ACTIVITY_DIR: tmp("anvc-brief-act-"), ANVC_STATE_DIR: tmp("anvc-brief-state-") };
  const root = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir").replace(/\/\.git$/, "");
  const start = (source: string) => runHook("inject", "SessionStart", { session_id: "weeks", cwd: dir, source }, env)
    ?.hookSpecificOutput.additionalContext as string | undefined ?? "";
  start("startup");
  // Its transcript comes back, but not what others did while it was away:
  // in a research repository, sessions were resumed for weeks.
  writeCapture(root, [{ session_id: "weeks", event: "UserPromptSubmit", ts: at(12).toISOString(), prompt: "check the cache" }]);
  expect(start("resume")).toContain("since this session was last here, 12 days ago: 2 attempts recorded, 1 abandoned");
  writeCapture(root, [{ session_id: "weeks", event: "UserPromptSubmit", ts: new Date().toISOString(), prompt: "go on" }]);
  expect(start("resume")).toBe("");
});

test("the gap runs from the last thing another session did here", async () => {
  const dir = repo();
  const activity = tmp("anvc-brief-act-");
  const root = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir").replace(/\/\.git$/, "");
  // A record was last injected twelve days ago, and a session resumed for
  // weeks kept working here until yesterday: that is no gap.
  mkdirSync(activity, { recursive: true });
  writeFileSync(join(activity, `${at(12).toISOString().slice(0, 10)}.jsonl`),
    JSON.stringify({ ts: at(12).toISOString(), kind: "injected", repo: root, session: "earlier", records: [] }) + "\n");
  writeCapture(root, [{ session_id: "earlier", tool: "Edit", path: join(root, "a.ts"), ts: at(1).toISOString() }]);
  const out = runHook("inject", "SessionStart", { session_id: "now", cwd: dir, source: "startup" }, { ANVC_ACTIVITY_DIR: activity, ANVC_STATE_DIR: tmp("anvc-brief-state-") });
  expect(out!.hookSpecificOutput.additionalContext).not.toContain("last worked on");
});
