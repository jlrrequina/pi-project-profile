/**
 * project-profile — a global, project-agnostic Pi extension.
 *
 *  v1  Profile: detect stack / commands / conventions / instruction files for the
 *      current project at session start, cache it under ~/.pi/agent/project-profile
 *      (never inside the repo) and inject a static <project_profile> section into
 *      the system prompt. `/profile` inspects and corrects it.
 *
 *  v2  Verify: when the agent finishes a run that changed files, run the project's
 *      own read-only checks (typecheck/lint) automatically, tests/builds only after
 *      a one-time per-repo confirmation, never installs or migrations. Red results
 *      are pruned and sent back to the agent for a bounded number of repair rounds;
 *      environment failures go to the user instead. `/verify` and the `run_checks`
 *      tool run the same machinery on demand.
 */
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { agentDir, configPath, loadConfig, writeDefaultConfig } from "./config.ts";
import { findProjectRoot, nearestProjectDir } from "./detect/index.ts";
import { exists, ext, readText, realpath, tildify, tryLock, uniq } from "./fs-utils.ts";
import { availability, effectiveChecks, effectiveCommands, renderPromptSection, renderReport, tierAllowed } from "./profile/render.ts";
import { dreamLockPath, loadOrDetect, profilePath, updateUser } from "./profile/store.ts";
import { forgetRepo, pruneStorage, renderStorage, storageReport } from "./profile/storage.ts";
import { checkKey, VERIFY_MSG, type Check, type GateVerdict, type ProfileConfig, type StoredProfile, type Tier } from "./types.ts";
import { collectChanges, displayPath, newTracker, peekChanges, snapshotStart, toolPath, type ChangeTracker } from "./verify/changes.ts";
import { describeRuns, runGate, type GateHooks } from "./verify/gate.ts";
import { buildPlan, isIgnoredPath, TIER_ORDER, type PlannedCheck } from "./verify/plan.ts";
import { logDir, pruneLogs } from "./verify/run.ts";
import { diagCount } from "./verify/baseline.ts";
import { baselinePath, gitHead, loadBaseline, saveBaseline, treeFingerprint } from "./verify/baseline-cache.ts";
import { collectFindings, formatFinding, headContent, isWeakening, mustFix, readForDiff, SKIP, type Before, type Finding } from "./verify/findings.ts";
import { fixHint } from "./verify/hints.ts";
import { doctorReport } from "./profile/doctor.ts";
import { duplicateOf, findNote, listNotes, makeNote, MAX_AGENT_NOTES, MAX_EVIDENCE_CHARS, MAX_NOTE_CHARS, noteLengthError, redundantOverrides, validateNotes } from "./profile/memory.ts";
import { appendHistory, historyForDream, historyPath, readHistory, renderHistory, summarizeHistory, type HistoryInput } from "./profile/history.ts";
import { describeDream, DREAM_LOCK_STALE_MS, dreamDue, dreamPrompt, dreamRead, dreamSearch, formatUsage, planChanges, runDream, type DreamModel, type DreamOutcome, type DreamRun } from "./profile/dream.ts";
import { discoverRules, generatedPatterns, generatedReason, matchingRules, nestedInstructionFiles, readInstruction, renderInjection, type InjectionPart, type ScopedRule } from "./profile/scoped.ts";
import { appendFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { spawnSync } from "node:child_process";

/** The request type of an extension model call (π's Context), without a dependency on pi-ai. */
type ModelContext = Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>[1];

/** The custom message that starts a `/profile dream` run (see SessionState.dreaming). */
const DREAM_MSG = "project-profile/dream";
const DEBUG = !!process.env.PI_PROJECT_PROFILE_DEBUG;
function debug(event: string, data: Record<string, unknown> = {}): void {
  if (!DEBUG) return;
  try {
    appendFileSync(join(logDir(), "debug.jsonl"), JSON.stringify({ t: new Date().toISOString(), pid: process.pid, event, ...data }) + "\n");
  } catch {
    /* ignore */
  }
}
const REPORT_ENTRY = "project-profile/report";
/** Ends every follow-up that continues the agent: its next final message is the last message, which is what the user reads (end of the TUI transcript, `pi -p` output, /copy), and its summary is now above it. */
const SUMMARY_REQUEST = "The user reads your last message as the result of this task, and your earlier summary is no longer the last message. End your turn with a complete summary of the whole task: what you changed, how it was verified, and what is left, updated with what happened since (fixes, this verification result). Do not reply only to this message.";
const STATUS_KEY = "verify";
/** Project dirs whose checks get a baseline run per session (bounds the background work in monorepos). */
const MAX_BASELINES = 4;

interface PromptState {
  seq: number;
  /** When the prompt started (ms): the review counts a lockfile written since then as updated. */
  started: number;
  repairRound: number;
  pendingRepair: boolean;
  finalized: boolean;
  lastSignature?: string;
  mustRun: PlannedCheck[];
  /** Content of files right before the agent's first write to them in this prompt (null = did not exist). */
  orig: Map<string, Before>;
  /** Every file changed during this prompt (absolute). */
  files: Set<string>;
  /** Git status when the prompt started (files dirty then are never attributed to the agent). */
  startSnapshot?: Map<string, string>;
  /** Diff-guard findings already shown in this prompt. */
  reported: Set<string>;
  /** The diff guard already used its one follow-up turn. */
  findingsContinued: boolean;
  /** Mutation tool calls so far in this prompt (a baseline that finishes after one is discarded). */
  mutations: number;
  /** Tiers that failed in this prompt: weakening that can hide one of them looks like gaming the check. */
  failedTiers: Set<Tier>;
}

function newPrompt(seq: number): PromptState {
  return { seq, started: Date.now(), repairRound: 0, pendingRepair: false, finalized: false, mustRun: [], orig: new Map(), files: new Set(), reported: new Set(), findingsContinued: false, mutations: 0, failedTiers: new Set() };
}

interface SessionState {
  config: ProfileConfig;
  root: string;
  gitRoot?: string;
  stored?: StoredProfile;
  profiles: Map<string, StoredProfile>;
  tracker: ChangeTracker;
  /** Files written by tools during the current turn (verify.perTurn). */
  turnFiles: Set<string>;
  /** A shell tool ran during the current turn: files may have changed outside tool tracking. */
  turnBash: boolean;
  broken: Map<string, string>;
  notifiedBroken: Set<string>;
  askedThisSession: Set<Tier>;
  prompt: PromptState;
  gateRunning: boolean;
  abort: AbortController;
  renderedSection?: string;
  renderedKey?: string;
  lastVerdict?: string;
  supersededIds: Set<string>;
  /** Last full-run diagnostics per check (id@cwd): the source of the pre-existing-failure baseline. */
  lastDiag: Map<string, Map<string, number>>;
  /** Label and directory of each lastDiag entry (the persisted baseline names checks to the user). */
  diagMeta: Map<string, { label: string; cwd: string }>;
  /** lastDiag frozen when the current prompt started. */
  promptBaseline: Map<string, Map<string, number>>;
  /** Checks whose pre-existing failures were already reported to the user this session. */
  notifiedKnown: Set<string>;
  /** Baseline runs (project-wide auto checks on the untouched tree) per project dir, started by the agent's first read there. */
  baselines: Map<string, { promise: Promise<void>; done: boolean; abort: AbortController }>;
  /** Status line text outside of check runs. */
  idleStatus?: string;
  /** Glob-scoped / always-on rule files (.cursor/rules, .github/instructions, .windsurf/rules). */
  rules: ScopedRule[];
  /** Instruction files (abs paths and "#"+content hashes) already delivered this session. */
  injected: Set<string>;
  /** linguist-generated patterns (relative to the git root, else the project root). */
  genPatterns: string[];
  /** Generated files already warned about this session. */
  generatedWarned: Set<string>;
  /** Sleep pass over the notes at session start: note id → why it may be stale. Recomputed on refresh. */
  stale: Map<string, string>;
  /** Short random id that groups this session's history events (prompt seq restarts per session). */
  sessionId: string;
  /** The test/build permission question on screen, if any: the next question waits for it, so the user sees one at a time. */
  question: Promise<void>;
  /**
   * A `/profile dream` run is in progress: the agent consolidates notes and may remove the user's. Set by the
   * command; cleared by the next user-started run and at the run's first settle boundary. Session-level because
   * a run started by a custom message emits before_agent_start only in newer π versions.
   */
  dreaming: boolean;
  /** The automatic dream of this session: started at most once, after a settled run; aborted at shutdown. */
  autoDream?: AbortController;
  mode: string;
  hasUI: boolean;
}


export default function projectProfile(pi: ExtensionAPI) {
  let s: SessionState | undefined;

  // ------------------------------------------------------------------ helpers
  const dir = agentDir();

  function verifyEnabled(): boolean {
    if (!s) return false;
    if (s.stored?.user.verify !== undefined) return s.stored.user.verify;
    if (!s.config.verify.enabled) return false;
    if (!s.hasUI && !s.config.verify.headless) return false;
    return true;
  }

  function profileFor(root: string): StoredProfile | undefined {
    if (!s) return undefined;
    if (root === s.root) return s.stored;
    const cached = s.profiles.get(root);
    if (cached) return cached;
    try {
      const { stored } = loadOrDetect(dir, root, s.config, s.gitRoot);
      s.profiles.set(root, stored);
      return stored;
    } catch {
      return undefined;
    }
  }

  function setStatus(ctx: ExtensionContext, text: string | undefined) {
    try {
      ctx.ui.setStatus(STATUS_KEY, text);
    } catch {
      /* no UI */
    }
  }

  function notify(ctx: ExtensionContext, msg: string, type: "info" | "warning" | "error" = "info") {
    try {
      ctx.ui.notify(msg, type);
    } catch {
      /* no UI */
    }
  }

  /**
   * Ask whether a confirm tier (tests, builds) may run in this repository, and keep a Yes or Never. One question at a
   * time; the end of the session dismisses an open one. `later`: nobody waits for the answer, so a Yes says that it
   * applies from the next verification on.
   */
  function askPermission(ctx: ExtensionContext, stored: StoredProfile, tier: Tier, planned: PlannedCheck[], later: boolean): Promise<"allow" | "deny" | "skip"> {
    const st = s!;
    const cmds = uniq(planned.map((p) => p.check.cmd.replace(" <files>", "")));
    const name = stored.detected.name ?? basename(st.root);
    const label = tier === "test" ? "tests" : "builds";
    const answer = st.question.then(async (): Promise<"allow" | "deny" | "skip"> => {
      let choice: string | undefined;
      try {
        choice = await ctx.ui.select(`project-profile: run ${label} in ${name} after the agent's changes?`, [`Yes, always for this repo — ${cmds.join(" · ")}`, "Not now (ask again next session)", `Never for this repo`], { timeout: 90_000, signal: st.abort.signal });
      } catch {
        choice = undefined;
      }
      if (!choice?.startsWith("Yes") && !choice?.startsWith("Never")) return "skip";
      const decision = choice.startsWith("Yes") ? "allow" : "deny";
      updateUser(dir, stored, (u) => {
        u.permissions[tier === "test" ? "tests" : "build"] = decision;
      });
      invalidateSection();
      if (later && decision === "allow") notify(ctx, `project-profile: ${label} run in ${name} from the next verification on — /verify ${tier} runs them now`, "info");
      return decision;
    }).catch((): "skip" => "skip"); // nobody may await it: a failed write must not reject the chain of later questions
    st.question = answer.then(() => undefined);
    return answer;
  }

  /**
   * `ask`: what a confirm tier whose permission is still open does. `wait` asks and waits for the answer (`/verify`: the
   * user typed it, so the user is there). `background` asks and goes on without the tier: the gate and `run_checks` run
   * while the user may be away, and a dialog that nobody answers held the agent's run for its whole timeout, once for
   * tests and once for builds. `never` does not ask (background runs and per-turn checks).
   */
  function makeHooks(ctx: ExtensionContext, signal: AbortSignal, opts: { ask: "wait" | "background" | "never"; baseline?: boolean }): GateHooks {
    return {
      broken: s!.broken,
      baseline: opts.baseline === false ? undefined : (check) => s!.promptBaseline.get(checkKey(check)),
      signal,
      progress: (t) => setStatus(ctx, `⏳ ${t}`),
      permission: async (tier, planned) => {
        const st = s!;
        const stored = st.stored;
        if (!stored) return "skip";
        const cur = tierAllowed(tier, stored, st.config);
        if (cur !== "ask") return cur;
        if (!ctx.hasUI || opts.ask === "never") return "skip";
        if (st.askedThisSession.has(tier)) return "skip";
        st.askedThisSession.add(tier);
        const answer = askPermission(ctx, stored, tier, planned, opts.ask === "background");
        if (opts.ask === "background") return "skip";
        setStatus(ctx, `? ${tier} permission`);
        return answer;
      },
    };
  }

  function invalidateSection() {
    if (s) {
      s.renderedSection = undefined;
      s.renderedKey = undefined;
    }
  }

  /** Append to this repository's gate history (dates, labels, rounds, reasons — never code or output). */
  function record(ev: HistoryInput): void {
    if (s?.stored) appendHistory(dir, s.root, s.sessionId, ev);
  }

  /** A fix hint without its file arguments, so the same hint counts as one across tasks. */
  function hintShape(hint: string): string {
    return hint
      .split(" ")
      .filter((t) => !(t.includes("/") && !t.startsWith("-")) && !/^['"]/.test(t) && !/\.\w{1,5}$/.test(t))
      .join(" ");
  }

  /**
   * Sleep pass: validate memory against ground truth without a model call. Notes that name paths
   * that no longer exist and overrides that detection now reproduces are flagged to the user (and the
   * stale notes in the prompt), never removed: the user or a dream decides.
   */
  function sleepPass(ctx: ExtensionContext, stored: StoredProfile, announce: boolean): void {
    const st = s!;
    st.stale = validateNotes(stored.user.notes, uniq([st.root, st.gitRoot ?? st.root]));
    invalidateSection();
    if (!announce) return;
    if (st.stale.size) notify(ctx, `project-profile: ${st.stale.size} note${st.stale.size === 1 ? "" : "s"} may be stale (a path it names no longer exists) — /profile notes`, "info");
    const redundant = redundantOverrides(stored);
    if (redundant.length) notify(ctx, `project-profile: detection now gives the same ${redundant.length === 1 ? "command" : "commands"} as your override${redundant.length === 1 ? "" : "s"} for ${redundant.join(", ")} — ${redundant.map((k) => `/profile set ${k} default`).join("; ")} removes ${redundant.length === 1 ? "it" : "them"}`, "info");
  }

  /** Checks that cannot run: told once per check and session, one message per cause (a missing pnpm stops every pnpm check). */
  function reportEnvFailures(ctx: ExtensionContext, verdict: GateVerdict) {
    const byReason = new Map<string, GateVerdict["runs"]>();
    for (const r of verdict.runs) {
      if (r.status !== "env") continue;
      const key = checkKey(r.check);
      if (s!.notifiedBroken.has(key)) continue;
      s!.notifiedBroken.add(key);
      const reason = r.reason ?? "environment failure";
      byReason.set(reason, [...(byReason.get(reason) ?? []), r]);
    }
    for (const [reason, runs] of byReason) {
      const one = runs.length === 1;
      const dirs = uniq(runs.map((r) => whereOf(r.check.cwd)));
      const where = dirs.length === 1 ? dirs[0]! : "";
      const names = runs.map((r) => `${r.check.label} (\`${r.check.cmd.replace(" <files>", "")}\`)${where ? "" : whereOf(r.check.cwd)}`);
      const list = one ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
      const labels = uniq(runs.map((r) => r.check.label)).join(", ");
      const logs = runs.flatMap((r) => (r.logPath ? [tildify(r.logPath)] : []));
      const log = logs.length ? ` · log${logs.length > 1 ? "s" : ""}: ${logs.join(", ")}` : "";
      record({ kind: "env", seq: s!.prompt.seq, reason, checks: uniq(runs.map((r) => r.check.label)) });
      notify(ctx, `verify: ${list}${where} disabled this session — ${reason}${log}. Fix it, then /profile refresh.`, "warning");
      pi.sendMessage(
        { customType: VERIFY_MSG, content: `[verification] ${list}${where} could not run and ${one ? "is" : "are"} disabled for this session — ${reason}${log}. Nothing verified ${one ? runs[0]!.check.label : "them"} for you: do not assume ${one ? "it passes" : "they pass"}.`, display: true, details: { seq: -1, kind: "env", headline: `${labels}${where} unavailable: ${reason}` } },
        { triggerTurn: false },
      );
    }
  }

  /** Remember full-run diagnostics of project-wide checks (scoped runs only cover part of the output). */
  function recordDiag(verdict: GateVerdict) {
    for (const r of verdict.runs) {
      if (!r.diag || r.scoped) continue;
      if (r.status === "pass" || r.status === "fail" || r.status === "preexisting") {
        s!.lastDiag.set(checkKey(r.check), r.diag);
        s!.diagMeta.set(checkKey(r.check), { label: r.check.label, cwd: r.check.cwd });
      }
    }
  }

  /** The tree state the current lastDiag describes, or undefined when it cannot be known (no git, no status). */
  async function fingerprintNow(dirs: string[]): Promise<string | undefined> {
    const st = s!;
    if (!st.stored || !st.gitRoot || !st.tracker.snapshot) return undefined;
    const head = await gitHead(st.gitRoot);
    return treeFingerprint({ head, snapshot: st.tracker.snapshot, manifests: st.stored.detected.fingerprint, dirs: uniq([st.root, st.gitRoot, ...dirs]) });
  }

  /** Keep the baseline for the next session on the same tree (verify.baselineCache). */
  async function persistBaseline(): Promise<void> {
    const st = s!;
    if (!st.config.verify.baselineCache || !st.stored || st.lastDiag.size === 0) return;
    const entries = new Map<string, { label: string; cwd: string; diag: Map<string, number> }>();
    for (const [key, diag] of st.lastDiag) {
      const meta = st.diagMeta.get(key);
      if (meta) entries.set(key, { ...meta, diag });
    }
    const fp = await fingerprintNow(Array.from(entries.values()).map((e) => e.cwd));
    if (!fp) return;
    const ok = saveBaseline(dir, st.root, fp, entries);
    debug("baseline-save", { ok, checks: Array.from(entries.keys()) });
  }

  /** Start the session with the last session's baseline when the tree has not changed since (first prompt only). */
  async function restoreBaseline(ctx: ExtensionContext): Promise<void> {
    const st = s!;
    if (!st.config.verify.baselineCache || !st.stored || !st.gitRoot || !st.tracker.snapshot || st.lastDiag.size > 0) return;
    if (!exists(baselinePath(dir, st.root))) return; // nothing cached: no git call
    const head = await gitHead(st.gitRoot);
    if (!head) return;
    const snapshot = st.tracker.snapshot;
    const manifests = st.stored.detected.fingerprint;
    const found = loadBaseline(dir, st.root, (dirs) => treeFingerprint({ head, snapshot, manifests, dirs: uniq([st.root, st.gitRoot!, ...dirs]) }));
    if (!found) return;
    const ageDays = Math.max(0, Math.round((Date.now() - Date.parse(found.at)) / 86_400_000));
    for (const [key, e] of found.checks) {
      st.lastDiag.set(key, e.diag);
      st.diagMeta.set(key, { label: e.label, cwd: e.cwd });
      const n = diagCount(e.diag);
      if (n === 0 || st.notifiedKnown.has(key)) continue;
      st.notifiedKnown.add(key);
      notify(ctx, `verify: ${e.label}${whereOf(e.cwd)} already fails on the untouched tree (${n} diagnostic${n === 1 ? "" : "s"}, baseline from ${ageDays === 0 ? "earlier today" : ageDays === 1 ? "yesterday" : `${ageDays} days ago`}, tree unchanged) — only new failures are sent to the agent`, "info");
    }
    debug("baseline-restore", { at: found.at, checks: Array.from(found.checks.keys()) });
  }

  /**
   * Pre-existing failures must not cost repair rounds in the first prompt either: run a project dir's project-wide
   * auto checks once on the untouched tree, in the background, and record their diagnostics as the baseline. The agent
   * reads before it writes, so its first read in a project dir is the trigger; the run is discarded when anything
   * changed before it finished, because its output could then include the agent's own work.
   */
  function startBaseline(ctx: ExtensionContext, projectDir: string): void {
    const st = s!;
    if (st.baselines.has(projectDir) || st.baselines.size >= MAX_BASELINES) return;
    if (!verifyEnabled() || !ctx.isProjectTrusted() || st.prompt.mutations > 0) return;
    const stored = profileFor(projectDir);
    if (!stored) return;
    // Workspace-wide runs (turbo, pnpm -r) fan out over every package: too much background work for a guess.
    const eligible = (c: Check) => (c.tier === "fast" || c.tier === "lint") && !c.appendFiles && !c.coversWorkspace && !st.lastDiag.has(checkKey(c));
    const plan = buildPlan([], { projectRoot: projectDir, gitRoot: st.gitRoot, ignoreDirs: st.config.ignoreDirs, profileFor, checksFor: (p) => effectiveChecks(p).filter(eligible), unscoped: true });
    if (TIER_ORDER.every((t) => (plan.byTier.get(t)?.length ?? 0) === 0)) return;
    const seq = st.prompt.seq;
    const abort = new AbortController();
    st.abort.signal.addEventListener("abort", () => abort.abort(), { once: true });
    const entry = { promise: Promise.resolve(), done: false, abort };
    entry.promise = (async () => {
      const hooks = makeHooks(ctx, abort.signal, { ask: "never", baseline: false });
      hooks.stopOnRed = false;
      hooks.broken = new Map(); // an aborted or discarded run must not disable checks for the session
      hooks.progress = (t) => setStatus(ctx, `\u23f3 baseline ${t}`);
      const verdict = await runGate(plan, st.config, hooks);
      const peeked = st.gitRoot && !abort.signal.aborted ? await peekChanges(st.tracker) : undefined;
      const changed = abort.signal.aborted || st.prompt.mutations > 0 || st.prompt.seq !== seq || (st.gitRoot ? (peeked ?? ["?"]).length > 0 : st.tracker.bashRan);
      debug("baseline", { seq, dir: displayPath(st.root, projectDir) || ".", discarded: changed, status: verdict.status, ms: verdict.durationMs, runs: verdict.runs.map((r) => ({ id: r.check.id, status: r.status, code: r.exitCode, lines: r.diag ? diagCount(r.diag) : undefined })) });
      if (changed) {
        st.baselines.delete(projectDir); // a later read may try again on a quiet tree
        return;
      }
      for (const [k, v] of hooks.broken) st.broken.set(k, v);
      reportEnvFailures(ctx, verdict);
      recordDiag(verdict);
      await persistBaseline();
      const failed: Array<{ label: string; count: number }> = [];
      for (const r of verdict.runs) {
        if (!r.diag || r.scoped) continue;
        const key = checkKey(r.check);
        st.promptBaseline.set(key, r.diag);
        if (r.status !== "fail") continue;
        failed.push({ label: r.check.label, count: diagCount(r.diag) });
        if (st.notifiedKnown.has(key)) continue;
        st.notifiedKnown.add(key);
        notify(ctx, `verify: ${r.check.label}${whereOf(r.check.cwd)} already fails on the untouched tree (${diagCount(r.diag)} diagnostic${diagCount(r.diag) === 1 ? "" : "s"}) \u2014 only new failures are sent to the agent`, "info");
      }
      if (failed.length) record({ kind: "baseline", dir: displayPath(st.root, projectDir) || ".", failed });
    })()
      .catch((err: Error) => debug("baseline-error", { dir: projectDir, error: err.message }))
      .finally(() => {
        entry.done = true;
        if (!st.gateRunning) setStatus(ctx, st.idleStatus);
      });
    st.baselines.set(projectDir, entry);
  }

  /** The tree is about to be checked for real: a baseline still running would be discarded anyway, so stop it now. */
  async function stopBaselines(): Promise<void> {
    const pending = Array.from(s!.baselines.values()).filter((b) => !b.done);
    for (const b of pending) b.abort.abort();
    await Promise.all(pending.map((b) => b.promise));
  }

  function baselinePending(): boolean {
    return Array.from(s!.baselines.values()).some((b) => !b.done);
  }

  /** Fix hint for a failing run; project-wide checks get the agent's changed files under their cwd so the hint stays file-scoped. */
  function hintFor(r: GateVerdict["runs"][number], changed: string[] = []): string | undefined {
    const prof = profileFor(r.check.cwd) ?? s!.stored;
    const own = changed.filter((f) => f.startsWith(r.check.cwd + sep) && (!r.check.exts?.length || r.check.exts.includes(ext(f)))).map((f) => relative(r.check.cwd, f).split(sep).join("/"));
    return fixHint(r.check, r.files ?? own, prof ? effectiveCommands(prof) : {});
  }

  /** A project script rewrites everything it covers, not only the agent's files: say so. */
  function hintLine(hint: string, then: string): string {
    const wide = /^(npm|pnpm|yarn|bun) (run )?\S+$/.test(hint) || /^(make|just|task) \S+$/.test(hint);
    return wide ? `Auto-fix available: \`${hint}\` — it rewrites every file the script covers: run it, check \`git status\`, revert files outside your change${then}` : `Auto-fix available: \`${hint}\`${then}`;
  }

  /** Content of a file when the prompt started: captured before the first tool write, else git HEAD for files that were clean then. */
  function beforeContent(abs: string): Before {
    const st = s!;
    if (st.prompt.orig.has(abs)) return st.prompt.orig.get(abs)!;
    if (!st.gitRoot || !st.prompt.startSnapshot) return SKIP;
    const rel = relative(st.gitRoot, abs).split(sep).join("/");
    if (rel.startsWith("..") || st.prompt.startSnapshot.has(rel)) return SKIP; // outside the repo, or already dirty when the task began
    return headContent(st.gitRoot, rel);
  }

  function gitIgnored(abs: string): boolean | undefined {
    const g = s!.gitRoot;
    if (!g) return undefined;
    const r = spawnSync("git", ["check-ignore", "-q", "--", relative(g, abs).split(sep).join("/")], { cwd: g, timeout: 5000 });
    return r.status === 0 ? true : r.status === 1 ? false : undefined;
  }

  /** New diff-guard findings for everything this prompt changed so far. */
  function freshFindings(): Finding[] {
    const st = s!;
    if (!st.config.verify.guard || st.prompt.files.size === 0) return [];
    // node_modules, build output, …: not the project's code, never committed
    const files = Array.from(st.prompt.files).filter((f) => !isIgnoredPath(f, st.config.ignoreDirs)).sort();
    const all = collectFindings({ root: st.root, gitRoot: st.gitRoot, files, before: beforeContent, ignored: gitIgnored, since: st.prompt.started });
    const fresh = all.filter((f) => !st.prompt.reported.has(f.key));
    for (const f of fresh) st.prompt.reported.add(f.key);
    return fresh;
  }

  function summarizeKinds(fs: Finding[]): string {
    const n = (k: Finding["kind"][]) => fs.filter((f) => k.includes(f.kind)).reduce((a, f) => a + Math.max(1, f.lines.length), 0);
    const parts: string[] = [];
    const add = (count: number, one: string, many: string) => count && parts.push(count === 1 ? one : `${count} ${many}`);
    add(n(["secret"]), "a possible secret", "possible secrets");
    add(n(["env-file"]), "an unignored .env file", "unignored .env files");
    add(n(["lockfile"]), "a stale lockfile", "stale lockfiles");
    add(n(["focus"]), "a focused test (.only)", "focused tests");
    add(n(["suppression"]), "a check suppression", "check suppressions");
    add(n(["skip"]), "a skipped test", "skipped tests");
    add(n(["stub"]), "a stub", "stubs");
    add(n(["loosen"]), "a loosened check config", "loosened check configs");
    add(n(["deleted-test", "removed-tests"]), "removed tests", "removals of tests");
    return parts.join(", ");
  }

  /** Report findings: secrets/lockfile/.only always get one follow-up turn; weakening only when it can hide a check that failed in this prompt. */
  function findingsDraft(ctx: ExtensionContext, found: Finding[]): { draft: SessionBoundaryDraft; cont: boolean } | undefined {
    const st = s!;
    if (found.length === 0) return undefined;
    const fix = found.some(mustFix);
    const gamed = found.some((f) => isWeakening(f) && f.hides.some((t) => st.prompt.failedTiers.has(t)));
    const cont = (fix || gamed) && !st.prompt.findingsContinued;
    if (cont) st.prompt.findingsContinued = true;
    const summary = summarizeKinds(found);
    const secrets = found.filter((f) => f.kind === "secret" || f.kind === "env-file");
    notify(ctx, `verify: this task's changes include ${summary}${secrets.length ? ` — check ${uniq(secrets.map((f) => f.file)).join(", ")} before committing` : ""}`, secrets.length ? "warning" : "info");
    debug("findings", { seq: st.prompt.seq, cont, found: found.map((f) => ({ kind: f.kind, file: f.file, lines: f.lines })) });
    record({ kind: "findings", seq: st.prompt.seq, kinds: uniq(found.map((f) => f.kind)), cont });
    const lines = ["[verification] review of this task's changes:", ...found.map(formatFinding), ""];
    if (gamed) lines.push("This task made these changes while verification was failing. Undo them and fix the underlying problem; if one is genuinely needed, keep it and justify it in your final message to the user.");
    else if (cont) {
      const todo: string[] = [];
      if (found.some((f) => f.kind === "lockfile")) todo.push("run the lockfile command shown");
      if (found.some((f) => f.kind === "focus")) todo.push("remove the `.only`/focus marker");
      if (found.some((f) => f.kind === "secret")) todo.push("move credentials into environment variables or untracked config");
      lines.push(`Before finishing: ${todo.join("; ")} — unless the user explicitly asked for it, in which case say so in your final message.`);
    }
    else lines.push("(Shown to the user. No automatic follow-up.)");
    return { draft: { type: "custom_message", customType: VERIFY_MSG, content: lines.join("\n"), display: true, details: { seq: st.prompt.seq, kind: "finding", headline: `review: ${summary}` } }, cont };
  }

  /** Assemble a boundary result: earlier handlers' entries + ours (+ findings), continuing when any part asks to. A continuation ends with SUMMARY_REQUEST, once, after everything it asks for. */
  function boundary(prior: SessionBoundaryDraft[], drafts: SessionBoundaryDraft[], cont: boolean, f?: { draft: SessionBoundaryDraft; cont: boolean }) {
    if (f) {
      drafts.push(f.draft);
      cont = cont || f.cont;
    }
    if (drafts.length === 0) return undefined;
    if (!cont) return { entries: [...prior, ...drafts] };
    const last = drafts[drafts.length - 1];
    if (last.type === "custom_message" && typeof last.content === "string") drafts[drafts.length - 1] = { ...last, content: `${last.content}\n\n${SUMMARY_REQUEST}` };
    return { entries: [...prior, ...drafts], continue: true };
  }

  function whereOf(cwd: string): string {
    return cwd === s!.root ? "" : ` in ${displayPath(s!.root, cwd)}`;
  }

  /** Failures that pre-date the task: the user hears about them once per session; the agent gets a one-line note, never a repair round. */
  function knownNote(ctx: ExtensionContext, verdict: GateVerdict): SessionBoundaryDraft | undefined {
    const known = verdict.runs.filter((r) => r.status === "preexisting");
    if (known.length === 0) return undefined;
    const parts = known.map((r) => `${r.check.label}${whereOf(r.check.cwd)} (${r.preexisting} known)`);
    for (const r of known) {
      const key = checkKey(r.check);
      if (s!.notifiedKnown.has(key)) continue;
      s!.notifiedKnown.add(key);
      notify(ctx, `verify: ${r.check.label}${whereOf(r.check.cwd)} still reports ${r.preexisting} failure${r.preexisting === 1 ? "" : "s"} that existed before this task — not sent to the agent`, "info");
    }
    return { type: "custom_message", customType: VERIFY_MSG, content: `[verification] no new failures from this task. Already failing before it and left alone: ${parts.join(", ")}. Mention it if you report on verification; do not try to fix it unless the user asks.`, display: true, details: { seq: s!.prompt.seq, kind: "info", headline: `no new failures · known: ${parts.join(", ")}` } };
  }

  function failureMessage(verdict: GateVerdict, round: number, max: number): string {
    const st = s!;
    const failing = verdict.runs.filter((r) => r.status === "fail");
    const passed = verdict.runs.filter((r) => r.status === "pass").map((r) => r.check.label);
    const lines: string[] = [];
    for (const r of failing) {
      const where = r.check.cwd === st.root ? "" : ` (in ${displayPath(st.root, r.check.cwd)})`;
      lines.push(`[verification] ✗ ${r.check.label} — \`${r.check.cmd.replace(" <files>", "")}\` exited ${r.exitCode ?? "?"} in ${(r.durationMs / 1000).toFixed(1)}s${where} — repair round ${round} of ${max}`);
      lines.push("```");
      lines.push(...r.summary);
      lines.push("```");
      const shown = r.summary.length;
      if (r.totalLines > shown) lines.push(`(${r.totalLines - shown} more lines${r.logPath ? `; full log: ${r.logPath}` : ""})`);
      else if (r.logPath) lines.push(`(full log: ${r.logPath})`);
      const hint = hintFor(r, verdict.changedFiles);
      if (hint) lines.push(hintLine(hint, " — run it, then end your turn (verification re-runs)."));
      if (r.preexisting) lines.push(`(${r.preexisting} other diagnostic line${r.preexisting === 1 ? "" : "s"} of this check already failed before this task and ${r.preexisting === 1 ? "is" : "are"} hidden — leave ${r.preexisting === 1 ? "it" : "them"} alone unless asked.)`);
    }
    if (passed.length) lines.push(`Passed: ${uniq(passed).join(", ")}.`);
    const changed = verdict.changedFiles.map((f) => displayPath(st.root, f));
    if (changed.length) lines.push(`Files changed this run: ${changed.slice(0, 12).join(", ")}${changed.length > 12 ? ` (+${changed.length - 12})` : ""}.`);
    lines.push("");
    lines.push("Fix the underlying cause in the code, then end your turn; verification re-runs automatically. Do not skip, disable, or loosen the check, do not add ignore/suppress comments to silence it, and do not claim success while it fails. If the failure is pre-existing and unrelated to your change, say so explicitly and stop.");
    // The learning loop: a failure whose cause was a project fact the profile does not show is worth a note, with how it was verified.
    if (st.config.profile.agentNotes) lines.push("If the cause turns out to be a fact about this project that the profile did not tell you (a command that must run first, an environment variable, a convention no check enforces), save it with `remember` once you have confirmed the fix, with the evidence. Skip that when the cause was in your own change.");
    return lines.join("\n");
  }

  function giveUpMessage(verdict: GateVerdict, reason: string, summarize: boolean): string {
    const failing = verdict.runs.filter((r) => r.status === "fail").map((r) => `${r.check.label} (\`${r.check.cmd.replace(" <files>", "")}\`)`);
    const head = `[verification] automatic repair stopped: ${reason}. Still failing: ${failing.join(", ")}.`;
    if (!summarize) return `${head} The user has been notified. Do not claim the task is complete.`;
    return `${head}\nDo not make further code changes now, and do not claim the task is complete. In your final message, say what is still failing, what you tried, your best hypothesis, and what you recommend next.`;
  }

  /** Replace earlier failure / per-turn messages from this prompt with a one-liner to save context. */
  function supersedeDrafts(ctx: ExtensionContext, kinds: string[] = ["failure", "perturn"]): SessionBoundaryDraft[] {
    const st = s!;
    const drafts: SessionBoundaryDraft[] = [];
    try {
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type !== "custom_message" || entry.customType !== VERIFY_MSG) continue;
        const det = entry.details as { seq?: number; kind?: string } | undefined;
        if (det?.seq !== st.prompt.seq || !kinds.includes(det.kind ?? "")) continue;
        if (st.supersededIds.has(entry.id)) continue;
        st.supersededIds.add(entry.id);
        drafts.push({ type: "context_edit", targetId: entry.id, replacement: { content: [{ type: "text", text: "[verification] an earlier check failure in this task was superseded by a later verification run." }] } });
      }
    } catch {
      /* ignore */
    }
    return drafts;
  }

  async function buildGatePlan(files: string[], opts: { unscoped: boolean; mustRun?: PlannedCheck[]; roots?: string[] }) {
    const st = s!;
    return buildPlan(files, {
      projectRoot: st.root,
      gitRoot: st.gitRoot,
      ignoreDirs: st.config.ignoreDirs,
      profileFor,
      checksFor: (stored) => effectiveChecks(stored),
      mustRun: opts.mustRun,
      unscoped: opts.unscoped,
      roots: opts.roots,
    });
  }

  function verdictLine(v: GateVerdict): string {
    const icon = v.status === "green" ? "✓" : v.status === "red" ? "✗" : v.status === "env" ? "⚠" : "–";
    return `${icon} ${describeRuns(v.runs)}`;
  }

  /** Short footer text: "✓ typecheck·test 1.5s" / "✗ lint" / "⚠ typecheck unavailable". */
  function statusText(v: GateVerdict): string {
    const labels = (status: string) => uniq(v.runs.filter((r) => r.status === status && r.check.tier !== "syntax").map((r) => r.check.label));
    const secs = `${(v.durationMs / 1000).toFixed(1)}s`;
    if (v.status === "red") return `✗ ${labels("fail").join("·")}`;
    const known = v.runs.reduce((n, r) => n + (r.status === "preexisting" ? (r.preexisting ?? 0) : 0), 0);
    if (v.status === "green") return `✓ ${uniq([...labels("pass"), ...labels("preexisting")]).join("·") || "syntax"} ${secs}${known ? ` (${known} known)` : ""}`;
    if (v.status === "env") return `⚠ ${labels("env").join("·")} unavailable`;
    return "– nothing to verify";
  }

  // ------------------------------------------------------------------ renderers
  pi.registerMessageRenderer(VERIFY_MSG, (message, { expanded, outputPad }, theme) => {
    const details = message.details as { kind?: string; headline?: string } | undefined;
    const kind = details?.kind ?? "info";
    const color = kind === "failure" ? "error" : kind === "giveup" || kind === "perturn" || kind === "finding" || kind === "env" ? "warning" : "success";
    const head = `${theme.fg(color, "[verify]")} ${details?.headline ?? ""}`;
    const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
    box.addChild(new Text(head, 0, 0));
    if (expanded) {
      const body = typeof message.content === "string" ? message.content : message.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
      box.addChild(new Markdown(body, 0, 0, getMarkdownTheme()));
    } else box.addChild(new Text(theme.fg("dim", "  (ctrl+o to expand)"), 0, 0));
    return box;
  });

  pi.registerMessageRenderer(DREAM_MSG, (message, { expanded, outputPad }, theme) => {
    const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
    box.addChild(new Text(`${theme.fg("accent", "[profile]")} dream: consolidate this project's notes`, 0, 0));
    if (expanded) box.addChild(new Markdown(typeof message.content === "string" ? message.content : "", 0, 0, getMarkdownTheme()));
    else box.addChild(new Text(theme.fg("dim", "  (ctrl+o to expand)"), 0, 0));
    return box;
  });

  pi.registerEntryRenderer<{ markdown: string }>(REPORT_ENTRY, (entry, { expanded }, theme) => {
    const box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));
    const md = entry.data?.markdown ?? "";
    box.addChild(new Markdown(expanded ? md : md.split("\n").slice(0, 14).join("\n") + (md.split("\n").length > 14 ? "\n\n_(ctrl+o to expand)_" : ""), 0, 0, getMarkdownTheme()));
    return box;
  });

  function showReport(markdown: string) {
    pi.appendEntry(REPORT_ENTRY, { markdown });
  }

  // ------------------------------------------------------------------ session lifecycle
  pi.on("session_start", async (_event, ctx) => {
    const { config, issues } = loadConfig(dir);
    const { root, gitRoot } = findProjectRoot(ctx.cwd);
    s = {
      config,
      root,
      gitRoot,
      profiles: new Map(),
      tracker: newTracker(gitRoot),
      turnFiles: new Set(),
      turnBash: false,
      broken: new Map(),
      notifiedBroken: new Set(),
      askedThisSession: new Set(),
      prompt: newPrompt(0),
      gateRunning: false,
      abort: new AbortController(),
      supersededIds: new Set(),
      lastDiag: new Map(),
      diagMeta: new Map(),
      promptBaseline: new Map(),
      notifiedKnown: new Set(),
      baselines: new Map(),
      rules: discoverRules(uniq([root, gitRoot ?? root])),
      injected: new Set(),
      genPatterns: generatedPatterns(readText(join(gitRoot ?? root, ".gitattributes"))),
      generatedWarned: new Set(),
      stale: new Map(),
      sessionId: Math.random().toString(36).slice(2, 8),
      question: Promise.resolve(),
      dreaming: false,
      mode: ctx.mode,
      hasUI: ctx.hasUI,
    };
    for (const i of issues) notify(ctx, `project-profile config: ${i}`, "warning");
    pruneLogs();
    const pruned = pruneStorage(dir);
    if (pruned.length) debug("prune", { removed: pruned.map(tildify) });
    // The home directory is not a project: profiling it would put its private layout into the prompt and run nothing useful.
    if (root === realpath(homedir())) {
      setStatus(ctx, "no project (home directory)");
      return;
    }
    try {
      const { stored, refreshed } = loadOrDetect(dir, root, config, gitRoot);
      s.stored = stored;
      sleepPass(ctx, stored, true);
      debug("session_start", { cwd: ctx.cwd, root, gitRoot, refreshed, mode: ctx.mode, hasUI: ctx.hasUI, checks: effectiveChecks(stored).map((c) => `${c.tier}:${c.cmd}`), stale: Array.from(s.stale.keys()) });
      const checks = effectiveChecks(stored);
      const auto = checks.filter((c) => (c.tier === "fast" || c.tier === "lint") && !availability(c)).length;
      const langs = stored.detected.languages.slice(0, 3).join("/") || "unknown stack";
      const trusted = ctx.isProjectTrusted();
      s.idleStatus = !trusted ? `${langs} · verify off (untrusted project)` : verifyEnabled() ? `${langs} · ${auto} auto-check${auto === 1 ? "" : "s"}` : `${langs} · verify off`;
      setStatus(ctx, s.idleStatus);
      if (refreshed && ctx.hasUI && ctx.mode === "tui") {
        const cmds = Object.entries(stored.detected.commands)
          .filter(([k]) => ["typecheck", "lint", "test", "build"].includes(k))
          .map(([k, v]) => `${k} \`${v.cmd}\``);
        notify(ctx, `project-profile: ${stored.detected.name ?? basename(root)} — ${langs}${cmds.length ? " · " + cmds.join(" · ") : ""} (/profile for details)`, "info");
      }
    } catch (err) {
      notify(ctx, `project-profile: detection failed — ${(err as Error).message}`, "warning");
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    s?.abort.abort();
    s?.autoDream?.abort();
    setStatus(ctx, undefined);
  });

  // ------------------------------------------------------------------ prompt injection + per-prompt reset
  pi.on("before_agent_start", async (event, ctx) => {
    if (!s) return;
    // new user prompt → new repair budget
    s.prompt = newPrompt(s.prompt.seq + 1);
    if ((event as { messageType?: string }).messageType !== "custom") s.dreaming = false;
    s.turnFiles.clear();
    s.turnBash = false;
    if (verifyEnabled()) {
      await snapshotStart(s.tracker);
      s.prompt.startSnapshot = s.tracker.snapshot ? new Map(s.tracker.snapshot) : undefined;
      if (s.prompt.seq === 1) await restoreBaseline(ctx);
    }
    // Failures recorded before this prompt (in this session, or in the last one on the same tree) are pre-existing for the whole prompt.
    s.promptBaseline = new Map(s.lastDiag);
    if (verifyEnabled() && s.stored) startBaseline(ctx, s.root);
    if (!s.config.profile.inject || !s.stored) return;
    const loaded = event.systemPromptOptions.contextFiles.map((f) => f.path);
    const key = `${s.stored.updatedAt}|${verifyEnabled()}|${loaded.join(",")}`;
    if (s.renderedKey !== key || !s.renderedSection) {
      s.renderedSection = renderPromptSection(s.stored, s.config, { verifyEnabled: verifyEnabled(), piLoadedContextFiles: loaded, stale: s.stale, notesPath: tildify(profilePath(dir, s.root)) });
      s.renderedKey = key;
    }
    event.systemPromptOptions.sections["project_profile"] = s.renderedSection;
  });

  // ------------------------------------------------------------------ change tracking
  const isMutationTool = (name: string) => name === "write" || name === "edit" || (/edit|write|patch|apply|replace|insert|move|rename|delete|create/i.test(name) && !/read|grep|find|search|list|ls|describe|status/i.test(name));
  pi.on("tool_call", async (event, ctx) => {
    if (!s || !isMutationTool(event.toolName)) return;
    s.prompt.mutations++;
    if (!s.config.verify.guard) return;
    const input = event.input as Record<string, unknown>;
    const p = toolPath(ctx.cwd, input.path ?? input.file ?? input.filePath);
    if (p && !s.prompt.orig.has(p)) s.prompt.orig.set(p, readForDiff(p));
  });

  pi.on("tool_result", async (event, ctx) => {
    if (!s) return;
    const st = s;
    const name = event.toolName;
    const track = (path: unknown) => {
      const p = toolPath(ctx.cwd, path);
      if (!p) return;
      st.tracker.tracked.add(p);
      st.turnFiles.add(p);
    };
    if (name === "write" || name === "edit") {
      if (!event.isError) track(event.input.path);
      return;
    }
    const shell = () => {
      st.tracker.bashRan = true;
      st.turnBash = true;
    };
    if (name === "bash" || name === "powershell" || name === "hypa_shell" || name === "interactive_shell") shell();
    else if (/edit|write|patch|apply|replace|insert|move|rename|delete|create/i.test(name) && !/read|grep|find|search|list|ls|describe|status/i.test(name)) {
      // third-party mutation tools (hashline editors etc.): path arg if present, else assume unknown changes
      if (typeof event.input.path === "string") track(event.input.path);
      else if (typeof event.input.file === "string") track(event.input.file);
      else shell();
    }
  });

  // ------------------------------------------------------------------ notes on tool results: scoped instructions, generated files
  pi.on("tool_result", async (event, ctx) => {
    if (!s || event.isError || event.toolName === "bash" || event.toolName === "powershell") return;
    const st = s;
    const input = event.input as Record<string, unknown>;
    const given = toolPath(ctx.cwd, input.path ?? input.file ?? input.filePath);
    if (!given) return;
    const abs = realpath(given);
    const top = st.gitRoot ?? st.root;
    if (!(abs === top || abs.startsWith(top + sep))) return;
    const display = (p: string) => relative(top, p).split(sep).join("/") || ".";
    const notes: string[] = [];
    const mutation = isMutationTool(event.toolName);
    // A read is the earliest sign of where the agent will write: baseline that project's checks while the tree is untouched.
    if (!mutation && st.stored && !isIgnoredPath(abs, st.config.ignoreDirs)) startBaseline(ctx, nearestProjectDir(abs, top));
    // Generated files: hand edits are overwritten on regeneration.
    if (mutation && st.config.verify.guard && !st.generatedWarned.has(abs)) {
      const orig = st.prompt.orig.get(given) ?? st.prompt.orig.get(abs);
      const head = typeof orig === "string" && orig !== SKIP ? orig.slice(0, 2000) : readText(abs, 2000);
      const reason = generatedReason(display(abs), head, st.genPatterns);
      if (reason) {
        st.generatedWarned.add(abs);
        const prof = profileFor(dirname(abs)) ?? st.stored;
        const gen = prof ? effectiveCommands(prof)["generate"]?.cmd : undefined;
        notes.push(`[project-profile] ${display(abs)} is a generated file (${reason}): hand edits are overwritten the next time it is regenerated. Change the source it is generated from and regenerate${gen ? ` (\`${gen}\`)` : ""}, unless the user explicitly asked for a hand edit.`);
        debug("generated", { file: display(abs), reason });
      }
    }
    // Instructions that apply here but that π did not load (nested AGENTS.md, glob-scoped rules).
    if (st.config.profile.scopedInstructions) {
      let isDirectory = false;
      try {
        isDirectory = statSync(abs).isDirectory();
      } catch {
        /* new file */
      }
      const targetDir = isDirectory ? abs : dirname(abs);
      const maxFile = st.config.profile.maxInstructionFileChars;
      let budget = st.config.profile.maxInstructionTotalChars;
      const parts: InjectionPart[] = [];
      const deliver = (file: string, scope?: string) => {
        if (st.injected.has(file)) return;
        st.injected.add(file);
        const part = readInstruction(file, display(file), maxFile, scope);
        if (part.hash) {
          if (st.injected.has("#" + part.hash)) return; // same content already delivered (CLAUDE.md → AGENTS.md symlinks)
          st.injected.add("#" + part.hash);
        }
        if (part.content !== undefined) {
          if (part.content.length > budget) {
            part.note = `${Math.round(part.content.length / 1024) || 1} KB — read it before changing files here`;
            delete part.content;
          } else budget -= part.content.length;
        }
        parts.push(part);
      };
      for (const f of nestedInstructionFiles(targetDir, realpath(ctx.cwd), top)) deliver(f);
      if (!isDirectory) for (const r of matchingRules(abs, st.rules)) deliver(r.abs, r.always ? "all files" : r.patterns.join(", "));
      if (parts.length) {
        notes.push(renderInjection(display(abs), parts));
        debug("scoped", { target: display(abs), files: parts.map((p) => p.path) });
      }
    }
    if (notes.length === 0) return;
    return { content: [...event.content, { type: "text" as const, text: notes.join("\n\n") }] };
  });

  // Compaction may summarise delivered instructions away: deliver again on the next touch.
  pi.on("session_compact", async () => {
    if (!s) return;
    s.injected.clear();
    s.generatedWarned.clear();
  });

  // ------------------------------------------------------------------ the gate
  pi.on("agent_before_settle", async (event, ctx) => {
    if (!s) return;
    s.dreaming = false;
    if (!s.stored || !verifyEnabled()) return;
    if (event.outcome !== "completed") return;
    if (s.gateRunning) return;
    if (!ctx.isProjectTrusted()) return;
    const st = s;
    st.gateRunning = true;
    try {
      const { files, unknownChanges, gitDetected } = await collectChanges(st.tracker);
      for (const f of files) st.prompt.files.add(f);
      const found = files.length ? freshFindings() : [];
      debug("settle", { seq: st.prompt.seq, round: st.prompt.repairRound, files, gitDetected, unknownChanges, pendingRepair: st.prompt.pendingRepair, finalized: st.prompt.finalized });
      if (files.length === 0 && !unknownChanges) {
        if (st.prompt.pendingRepair && !st.prompt.finalized) {
          // The agent ended its turn without changing anything: no progress.
          st.prompt.pendingRepair = false;
          st.prompt.finalized = true;
          setStatus(ctx, "✗ unresolved");
          notify(ctx, "verify: agent made no changes after the last failure — stopping automatic repair", "warning");
          return { entries: [...event.entries, { type: "custom_message", customType: VERIFY_MSG, content: "[verification] the previous check failure is still unresolved and no files were changed in the last turn; automatic repair stopped. If you explained that the failure is not caused by this task, nothing more is needed; otherwise do not claim the task is complete.", display: true, details: { seq: st.prompt.seq, kind: "giveup", headline: "no changes since last failure — stopped" } }] };
        }
        return;
      }
      const plan = await buildGatePlan(files, { unscoped: unknownChanges && files.length === 0, mustRun: st.prompt.mustRun });
      const total = TIER_ORDER.reduce((n, t) => n + (plan.byTier.get(t)?.length ?? 0), 0);
      if (total === 0) return boundary(event.entries, [], false, findingsDraft(ctx, found));
      await stopBaselines();
      const hooks = makeHooks(ctx, st.abort.signal, { ask: "background" });
      setStatus(ctx, "⏳ verifying…");
      const verdict = await runGate(plan, st.config, hooks);
      recordDiag(verdict);
      await persistBaseline();
      st.lastVerdict = verdictLine(verdict);
      debug("verdict", { seq: st.prompt.seq, status: verdict.status, ms: verdict.durationMs, runs: verdict.runs.map((r) => ({ id: r.check.id, status: r.status, code: r.exitCode, ms: r.durationMs, reason: r.reason, lines: r.summary.length, known: r.preexisting })) });
      reportEnvFailures(ctx, verdict);
      {
        const failing = verdict.runs.filter((r) => r.status === "fail");
        const hints = uniq(failing.map((r) => hintFor(r, verdict.changedFiles)).filter((h): h is string => !!h).map(hintShape));
        record({ kind: "verdict", seq: st.prompt.seq, status: verdict.status, round: st.prompt.repairRound, failed: uniq(failing.map((r) => r.check.label)), known: verdict.runs.reduce((n, r) => n + (r.preexisting ?? 0), 0), ms: verdict.durationMs, ...(hints.length ? { hints } : {}) });
      }
      const max = st.config.verify.maxRepairRounds;
      if (verdict.status === "green") {
        setStatus(ctx, statusText(verdict));
        const drafts = supersedeDrafts(ctx);
        if (st.prompt.pendingRepair) {
          notify(ctx, `verify: checks pass after ${st.prompt.repairRound} repair round${st.prompt.repairRound === 1 ? "" : "s"} (${describeRuns(verdict.runs)})`, "info");
          drafts.push({ type: "custom_message", customType: VERIFY_MSG, content: `[verification] ✓ all checks pass now: ${describeRuns(verdict.runs)}.`, display: true, details: { seq: st.prompt.seq, kind: "pass", headline: `passed — ${describeRuns(verdict.runs)}` } });
        }
        const known = knownNote(ctx, verdict);
        if (known) drafts.push(known);
        st.prompt.pendingRepair = false;
        st.prompt.mustRun = [];
        // Boundary results replace the draft chain: always carry earlier handlers' entries.
        return boundary(event.entries, drafts, false, findingsDraft(ctx, found));
      }
      if (verdict.status === "red") {
        for (const r of verdict.runs) if (r.status === "fail") st.prompt.failedTiers.add(r.check.tier);
        const failingPlanned: PlannedCheck[] = [];
        for (const t of TIER_ORDER) for (const p of plan.byTier.get(t) ?? []) if (verdict.runs.some((r) => r.status === "fail" && r.check.id === p.check.id && r.check.cwd === p.check.cwd)) failingPlanned.push(p);
        const failingLabels = uniq(verdict.runs.filter((r) => r.status === "fail").map((r) => r.check.label)).join(", ");
        setStatus(ctx, `✗ ${failingLabels}`);
        if (st.prompt.finalized) {
          notify(ctx, `verify: still failing (${failingLabels}); automatic repair already stopped for this prompt`, "warning");
          return boundary(event.entries, [], false, findingsDraft(ctx, found));
        }
        const drafts = supersedeDrafts(ctx);
        const round = st.prompt.repairRound + 1;
        let stopReason: string | undefined;
        if (round > max) stopReason = `${max} repair rounds exhausted`;
        else if (st.prompt.lastSignature && st.prompt.lastSignature === verdict.signature) stopReason = "the same failure repeated with no progress";
        if (stopReason) {
          debug("giveup", { seq: st.prompt.seq, stopReason });
          record({ kind: "giveup", seq: st.prompt.seq, reason: stopReason, failed: failingLabels.split(", ") });
          st.prompt.finalized = true;
          st.prompt.pendingRepair = false;
          st.prompt.mustRun = [];
          notify(ctx, `verify: ${stopReason} — ${failingLabels} still failing; see the transcript`, "warning");
          const summarize = st.config.verify.summarizeOnGiveUp;
          drafts.push({ type: "custom_message", customType: VERIFY_MSG, content: giveUpMessage(verdict, stopReason, summarize), display: true, details: { seq: st.prompt.seq, kind: "giveup", headline: `stopped — ${stopReason} (${failingLabels})` } });
          return boundary(event.entries, drafts, summarize, findingsDraft(ctx, found));
        }
        st.prompt.repairRound = round;
        st.prompt.lastSignature = verdict.signature;
        st.prompt.pendingRepair = true;
        st.prompt.mustRun = failingPlanned;
        debug("repair", { seq: st.prompt.seq, round, failing: failingLabels });
        notify(ctx, `verify: ${failingLabels} failed — sending the agent back (round ${round}/${max})`, "info");
        drafts.push({ type: "custom_message", customType: VERIFY_MSG, content: failureMessage(verdict, round, max), display: true, details: { seq: st.prompt.seq, kind: "failure", headline: `${failingLabels} failed — round ${round}/${max}` } });
        return boundary(event.entries, drafts, true, findingsDraft(ctx, found));
      }
      // env / skipped
      setStatus(ctx, verdict.status === "env" ? "⚠ checks unavailable" : "– nothing to verify");
      return boundary(event.entries, [], false, findingsDraft(ctx, found));
    } catch (err) {
      notify(ctx, `verify: internal error — ${(err as Error).message}`, "error");
      return;
    } finally {
      st.gateRunning = false;
    }
  });

  // ------------------------------------------------------------------ optional per-turn fast check
  function perTurnMessage(verdict: GateVerdict): string {
    const st = s!;
    const lines: string[] = [];
    for (const r of verdict.runs.filter((x) => x.status === "fail")) {
      const where = r.check.cwd === st.root ? "" : ` (in ${displayPath(st.root, r.check.cwd)})`;
      lines.push(`[verification] fast check after this turn: ✗ ${r.check.label} — \`${r.check.cmd.replace(" <files>", "")}\` exited ${r.exitCode ?? "?"}${where}`);
      lines.push("```");
      lines.push(...r.summary.slice(0, Math.max(8, Math.floor(st.config.verify.maxOutputLines / 2))));
      lines.push("```");
      if (r.totalLines > r.summary.length && r.logPath) lines.push(`(full log: ${r.logPath})`);
      const hint = hintFor(r, verdict.changedFiles);
      if (hint) lines.push(hintLine(hint, ""));
    }
    lines.push("Informational: you are mid-task, so failures from work still in progress are expected. Address them as you continue; the full verification runs when you finish and will send a repair request if anything still fails.");
    return lines.join("\n");
  }

  pi.on("turn_end", async (event, ctx) => {
    if (!s || !s.stored || !s.config.verify.perTurn || !verifyEnabled()) return;
    const st = s;
    const files = new Set(st.turnFiles);
    const bash = st.turnBash;
    st.turnFiles.clear();
    st.turnBash = false;
    if (event.outcome !== "completed" || st.gateRunning || baselinePending() || !ctx.isProjectTrusted()) return;
    if (files.size === 0 && !bash) return;
    st.gateRunning = true;
    try {
      // Shell tools may have edited files: peek at git (everything changed since the prompt started) without moving the settle snapshot.
      if (bash) for (const f of (await peekChanges(st.tracker)) ?? []) files.add(f);
      if (files.size === 0) return;
      const plan = await buildGatePlan(Array.from(files).sort(), { unscoped: false });
      for (const t of TIER_ORDER) if (t !== "syntax" && t !== "fast") plan.byTier.set(t, []);
      if ((plan.byTier.get("syntax")?.length ?? 0) + (plan.byTier.get("fast")?.length ?? 0) === 0) return;
      const hooks = makeHooks(ctx, st.abort.signal, { ask: "never" });
      setStatus(ctx, "⏳ fast check…");
      const verdict = await runGate(plan, st.config, hooks);
      recordDiag(verdict);
      debug("perturn", { seq: st.prompt.seq, turn: event.turnIndex, files: Array.from(files).sort(), bash, status: verdict.status, ms: verdict.durationMs, runs: verdict.runs.map((r) => ({ id: r.check.id, status: r.status, code: r.exitCode })) });
      reportEnvFailures(ctx, verdict);
      if (verdict.status !== "red") {
        setStatus(ctx, statusText(verdict));
        return;
      }
      const failingLabels = uniq(verdict.runs.filter((r) => r.status === "fail").map((r) => r.check.label)).join(", ");
      setStatus(ctx, `✗ ${failingLabels} (mid-task)`);
      const drafts = supersedeDrafts(ctx, ["perturn"]);
      drafts.push({ type: "custom_message", customType: VERIFY_MSG, content: perTurnMessage(verdict), display: true, details: { seq: st.prompt.seq, kind: "perturn", headline: `${failingLabels} failing after this turn (fast check, informational)` } });
      // Never `continue` here: the agent is still working and gets the note with its next model request.
      return { entries: [...event.entries, ...drafts] };
    } catch (err) {
      notify(ctx, `verify: per-turn check error — ${(err as Error).message}`, "warning");
      return;
    } finally {
      st.gateRunning = false;
    }
  });

  // ------------------------------------------------------------------ manual verification (command + tool)
  async function manualVerify(ctx: ExtensionContext, opts: { tiers?: Tier[]; files?: string[]; ask: "wait" | "background"; baseline: boolean }): Promise<GateVerdict | undefined> {
    if (!s || !s.stored) return undefined;
    const st = s;
    if (st.gateRunning) {
      notify(ctx, "verify: a verification run is already in progress", "warning");
      return undefined;
    }
    st.gateRunning = true;
    try {
      const files = (opts.files ?? []).map((f) => (isAbsolute(f) ? f : join(ctx.cwd, f))).map(realpath);
      let plan = await buildGatePlan(files, { unscoped: files.length === 0 });
      const planned = () => TIER_ORDER.reduce((n, t) => n + (plan.byTier.get(t)?.length ?? 0), 0);
      // An umbrella root (no manifest) has nothing to run itself: one nested project is unambiguous, so run that one.
      const nested = st.stored?.detected.monorepo?.dirs ?? [];
      if (files.length === 0 && planned() === 0 && nested.length === 1) plan = await buildGatePlan([], { unscoped: true, roots: [join(st.root, nested[0]!)] });
      if (opts.tiers) for (const t of TIER_ORDER) if (!opts.tiers.includes(t)) plan.byTier.set(t, []);
      await stopBaselines();
      const hooks = makeHooks(ctx, st.abort.signal, { ask: opts.ask, baseline: opts.baseline });
      hooks.stopOnRed = false;
      setStatus(ctx, "⏳ verifying…");
      const verdict = await runGate(plan, st.config, hooks);
      recordDiag(verdict);
      st.lastVerdict = verdictLine(verdict);
      reportEnvFailures(ctx, verdict);
      setStatus(ctx, statusText(verdict));
      return verdict;
    } finally {
      st.gateRunning = false;
    }
  }

  function verdictReport(verdict: GateVerdict): string {
    const out: string[] = [];
    for (const r of verdict.runs) {
      const icon = r.status === "pass" ? "✓" : r.status === "fail" ? "✗" : r.status === "env" ? "⚠" : r.status === "preexisting" ? "≈" : "–";
      out.push(`${icon} **${r.check.label}** \`${r.check.cmd.replace(" <files>", "")}\` — ${r.status}${r.reason ? ` (${r.reason})` : ""} · ${(r.durationMs / 1000).toFixed(1)}s${r.check.cwd !== s!.root ? ` · ${displayPath(s!.root, r.check.cwd)}` : ""}`);
      if (r.summary.length) out.push("```\n" + r.summary.join("\n") + "\n```" + (r.logPath ? `\n(full log: ${r.logPath})` : ""));
    }
    if (verdict.runs.length === 0) out.push(noChecksNote());
    return out.join("\n");
  }

  /** Why an unscoped run had nothing to do, and what would: name the nested projects of an umbrella root. */
  function noChecksNote(): string {
    const dirs = s!.stored?.detected.monorepo?.dirs ?? [];
    if (dirs.length > 1) return `(no checks at ${basename(s!.root)} itself; nested projects: ${dirs.join(", ")} \u2014 pass files inside one of them, or run from inside it)`;
    return "(no applicable checks)";
  }

  pi.registerCommand("verify", {
    description: "Run the project's checks now: /verify [fast|lint|test|build|all] [file…]",
    getArgumentCompletions: (prefix) => ["fast", "lint", "test", "build", "all", "cancel"].filter((x) => x.startsWith(prefix)).map((x) => ({ value: x, label: x })),
    handler: async (args, ctx) => {
      if (!s) return;
      const parts = args.trim().split(/\s+/).filter(Boolean);
      if (parts[0] === "cancel") {
        s.abort.abort();
        s.abort = new AbortController();
        notify(ctx, "verify: cancelled", "info");
        return;
      }
      let tiers: Tier[] | undefined;
      if (parts[0] && ["fast", "lint", "test", "build"].includes(parts[0])) tiers = ["syntax", parts.shift() as Tier];
      else if (parts[0] === "all") {
        parts.shift();
        tiers = undefined;
      } else if (!parts[0]) tiers = ["syntax", "fast", "lint"];
      const files = parts;
      const verdict = await manualVerify(ctx, { tiers, files, ask: "wait", baseline: false });
      if (!verdict) return;
      const md = `## /verify — ${verdict.status} (${(verdict.durationMs / 1000).toFixed(1)}s)\n\n${verdictReport(verdict)}`;
      showReport(md);
      if (verdict.status === "red") {
        // make the failure visible to the model on its next turn without triggering one
        pi.sendMessage({ customType: VERIFY_MSG, content: `[verification] manual /verify found failures:\n${verdictReport(verdict)}`, display: false, details: { seq: -1, kind: "failure", headline: "manual /verify failed" } }, { triggerTurn: false });
      }
    },
  });

  const RUN_CHECKS_OUTPUT = Type.Object({
    status: Type.Union([Type.Literal("green"), Type.Literal("red"), Type.Literal("env"), Type.Literal("skipped")]),
    runs: Type.Array(
      Type.Object({
        id: Type.String(),
        label: Type.String(),
        status: Type.Union([Type.Literal("pass"), Type.Literal("fail"), Type.Literal("env"), Type.Literal("skipped"), Type.Literal("preexisting")]),
        exitCode: Type.Union([Type.Number(), Type.Null()]),
        durationMs: Type.Number(),
        summary: Type.Array(Type.String(), { description: "Pruned diagnostic lines of a failing run." }),
      }),
    ),
  });
  pi.registerTool({
    name: "run_checks",
    label: "Run project checks",
    // runs the project's own commands, which may write caches or build output, so not read-only; repeating it changes nothing further
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    outputSchema: RUN_CHECKS_OUTPUT,
    description: "Run this project's own verification checks (typecheck/lint automatically; tests/build only if the user has allowed them for this repo). Returns pruned diagnostics. Use it after substantial changes instead of guessing commands.",
    promptSnippet: "Run the project's typecheck/lint/tests and get pruned diagnostics",
    promptGuidelines: ["Prefer run_checks over ad-hoc test/lint commands when you want to verify your changes; it knows the project's tooling."],
    parameters: Type.Object({
      tier: Type.Optional(Type.Union([Type.Literal("fast"), Type.Literal("lint"), Type.Literal("test"), Type.Literal("build"), Type.Literal("all")], { description: "Which tier to run. Default: fast+lint. 'all' includes tests/build when permitted." })),
      files: Type.Optional(Type.Array(Type.String(), { description: "Limit per-file checks to these paths (relative to cwd). Omit to run project-wide." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const tiers: Tier[] | undefined = params.tier === "all" ? undefined : params.tier ? ["syntax", params.tier] : ["syntax", "fast", "lint"];
      const verdict = await manualVerify(ctx, { tiers, files: params.files, ask: "background", baseline: true });
      if (!verdict) return { content: [{ type: "text", text: "verification unavailable (no profile or a run is already in progress)" }], details: undefined, isError: true };
      const text = `verification: ${verdict.status} (${(verdict.durationMs / 1000).toFixed(1)}s)\n${verdictReport(verdict).replace(/\*\*/g, "")}`;
      const data = { status: verdict.status, runs: verdict.runs.map((r) => ({ id: r.check.id, label: r.check.label, status: r.status, exitCode: r.exitCode, durationMs: r.durationMs, summary: r.summary })) };
      return { content: [{ type: "text", text }], structuredContent: data, details: data };
    },
  });

  // ------------------------------------------------------------------ memory tools (the agent's channel to the notes)
  const short = (t: string) => (t.length > 60 ? t.slice(0, 57) + "…" : t);
  const bootConfig = loadConfig(dir).config;
  if (bootConfig.profile.agentNotes) {
    pi.registerTool({
      name: "remember",
      label: "Remember a project note",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: `Save a note about this project for future sessions. It is kept outside the repository and shown under Notes in <project_profile>. Use it for a fact the project's files do not show and that cost effort to learn: a command that must run before another, an environment variable the tests need, a convention no check enforces, a trap you fell into. Not for what the repository, its instruction files or the profile already state, and not for task progress. Say how you know it is true in evidence. At most ${MAX_AGENT_NOTES} agent notes per project: merge or remove (forget_note) before adding more.`,
      promptSnippet: "Save a fact about this project for future sessions (one the repository does not show)",
      parameters: Type.Object({
        text: Type.String({ description: `The note, one or two sentences (max ${MAX_NOTE_CHARS} characters). Put paths and commands in backticks.` }),
        evidence: Type.Optional(Type.String({ description: `How you verified it: what you ran or read (max ${MAX_EVIDENCE_CHARS} characters).` })),
      }),
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined, isError: true });
        if (!s?.stored) return fail("no project profile for this directory: nothing to attach a note to");
        if (!s.config.profile.agentNotes) return fail("agent notes are disabled (profile.agentNotes); tell the user what you wanted to note");
        const stored = s.stored;
        const text = params.text.trim();
        if (!text) return fail("the note is empty");
        const tooLong = noteLengthError(text, params.evidence);
        if (tooLong) return fail(`nothing saved: ${tooLong}. Shorten it and call remember again.`);
        const dup = duplicateOf(stored.user.notes, text);
        if (dup) return { content: [{ type: "text" as const, text: `already noted as [${dup.id}] (${dup.by}); nothing saved` }], details: undefined };
        const agentNotes = stored.user.notes.filter((n) => n.by === "agent").length;
        if (agentNotes >= MAX_AGENT_NOTES) return fail(`limit reached: ${MAX_AGENT_NOTES} agent notes exist for this project. Remove or merge one with forget_note first, or ask the user to run /profile dream.`);
        let id = "";
        updateUser(dir, stored, (u) => {
          const n = makeNote(u.notes, "agent", text, params.evidence);
          u.notes.push(n);
          id = n.id;
          record({ kind: "note", action: "add", by: "agent", id: n.id, text: n.text.slice(0, 80), ...(s?.dreaming ? { dream: true as const } : {}) });
        });
        invalidateSection();
        notify(ctx, `project-profile: the agent noted [${id}] “${short(text)}” — /profile notes rm ${id} removes it`, "info");
        debug("note-add", { id, by: "agent", seq: s.prompt.seq });
        return { content: [{ type: "text" as const, text: `saved note [${id}]; it appears under Notes in <project_profile> from the next prompt on. ${stored.user.notes.length} note${stored.user.notes.length === 1 ? "" : "s"} for this project.` }], details: undefined };
      },
    });
    pi.registerTool({
      name: "forget_note",
      label: "Forget a project note",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: "Remove one of this project's notes by its id (shown next to each note in <project_profile>). Use it when a note proved wrong, duplicates another, or the repository now states it. Notes written by the user can be removed only during /profile dream; otherwise tell the user which note to remove.",
      promptSnippet: "Remove a project note that proved wrong or redundant",
      parameters: Type.Object({
        id: Type.String({ description: "The note id, six hex characters." }),
        reason: Type.Optional(Type.String({ description: "Why it goes (shown to the user)." })),
      }),
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined, isError: true });
        if (!s?.stored) return fail("no project profile for this directory");
        if (!s.config.profile.agentNotes) return fail("agent notes are disabled (profile.agentNotes)");
        const stored = s.stored;
        const target = findNote(stored.user.notes, params.id);
        if (!target || target.id !== params.id.trim()) return fail(`no note with id ${params.id}; ids are shown in <project_profile> under Notes`);
        if (target.by === "user" && !s.dreaming) return fail(`note [${target.id}] was written by the user; only the user can remove it (/profile notes rm ${target.id}), or a /profile dream run. Explain to the user why it should go.`);
        updateUser(dir, stored, (u) => {
          u.notes = u.notes.filter((n) => n.id !== target.id);
        });
        record({ kind: "note", action: "remove", by: "agent", id: target.id, text: target.text.slice(0, 80), ...(s.dreaming ? { dream: true as const } : {}) });
        s.stale.delete(target.id);
        invalidateSection();
        notify(ctx, `project-profile: the agent removed note [${target.id}] “${short(target.text)}”${params.reason ? ` — ${params.reason}` : ""}`, "info");
        debug("note-remove", { id: target.id, by: target.by, seq: s.prompt.seq, dreaming: s.dreaming });
        return { content: [{ type: "text" as const, text: `removed note [${target.id}] (${target.by}). ${stored.user.notes.length} note${stored.user.notes.length === 1 ? "" : "s"} left.` }], details: undefined };
      },
    });
  }

  /** The dream message: everything the agent needs to consolidate memory, and what memory is for. */
  function dreamMessage(stored: StoredProfile): string {
    const st = s!;
    const lines: string[] = ["[project-profile] Dream: consolidate this project's memory. There is no task now; this run is about the notes.", ""];
    lines.push("Notes (id, author, date; ⚠ = the sleep pass found that a path the note names no longer exists):");
    lines.push(...(stored.user.notes.length ? listNotes(stored.user.notes, st.stale) : ["(none)"]));
    const overrides = Object.entries(stored.user.overrides);
    if (overrides.length) {
      const redundant = new Set(redundantOverrides(stored));
      lines.push("");
      lines.push("Command overrides set by the user (not yours to change; mention one that looks wrong):");
      for (const [k, v] of overrides) lines.push(`- ${k} = ${v === null ? "(disabled)" : `\`${v}\``}${redundant.has(k) ? " — detection now gives the same command; the user can drop it with `/profile set " + k + " default`" : ""}`);
    }
    const dream = historyForDream(summarizeHistory(readHistory(dir, st.root)));
    lines.push("");
    lines.push("Verification history (what the gate observed in this repository):");
    lines.push(...(dream.length ? dream.map((l) => `- ${l}`) : ["- nothing recorded yet"]));
    lines.push("");
    lines.push("Memory is for what a future session cannot read off the repository and would otherwise learn the hard way again. Check each note against the repository: read what it names, run read-only commands when that settles it. Remove a note that is wrong, that duplicates another, or that the repository's own files or instruction files now state (`forget_note`). Merge overlapping notes into one with evidence (`remember` the merged note, then `forget_note` the parts). Add evidence to a note that has none when you can verify it. A recurring failure above deserves a note only when its cause is a project fact the profile does not show. Keep the set small: a note earns its place only if a future session would act differently because of it. Do not change any file in the repository and do not fix the failures listed. End with a short summary of what you kept, changed and removed, and why.");
    return lines.join("\n");
  }

  // ------------------------------------------------------------------ the automatic dream (profile/dream.ts)
  pi.on("agent_settled", async (event, ctx) => {
    if (!s || event.aborted) return;
    maybeAutoDream(ctx);
  });

  /**
   * Start the automatic dream in the background when `dreamDue` says so: interactive sessions in trusted
   * projects only, once per session, and one π process per repository at a time (a lock file).
   */
  function maybeAutoDream(ctx: ExtensionContext): void {
    const st = s!;
    const stored = st.stored;
    if (!stored || st.autoDream || st.dreaming) return;
    if (!st.config.profile.autoDream || !st.config.profile.agentNotes) return;
    if (ctx.mode !== "tui" || !ctx.isProjectTrusted()) return;
    const registry = ctx.modelRegistry;
    const model = ctx.model;
    if (!model || typeof registry?.streamSimple !== "function") return; // a π without extension model calls
    const events = readHistory(dir, st.root);
    const due = dreamDue({ notes: stored.user.notes, stale: st.stale, events, session: st.sessionId, now: Date.now() });
    debug("auto-dream-gate", { due: due.due, why: due.why });
    if (!due.due) return;
    let release: (() => void) | undefined;
    try {
      release = tryLock(dreamLockPath(dir, st.root), DREAM_LOCK_STALE_MS);
    } catch {
      /* the state directory is not writable */
    }
    if (!release) return;
    const abort = new AbortController();
    st.autoDream = abort;
    const profile = renderPromptSection({ ...stored, user: { ...stored.user, notes: [] } }, st.config, { verifyEnabled: verifyEnabled(), piLoadedContextFiles: [] });
    const prompt = dreamPrompt({ notes: stored.user.notes, stale: st.stale, history: historyForDream(summarizeHistory(events)), profile, instructionFiles: stored.detected.instructionFiles.map((f) => f.path) });
    const roots = uniq([st.root, st.gitRoot ?? st.root]);
    const call: DreamModel = (request, signal) => registry.streamSimple(model, request as unknown as ModelContext, { signal }).result();
    debug("auto-dream-start", { model: `${model.provider}/${model.id}`, notes: stored.user.notes.length });
    void runDream(call, prompt, stored.user.notes, { read: (p, o) => dreamRead(roots, p, o), search: (t, p, signal) => dreamSearch(st.root, t, p, signal) }, abort.signal)
      .then((run) => finishAutoDream(ctx, run, abort.signal))
      .catch((err: Error) => debug("auto-dream-error", { error: err.message }))
      .finally(release);
  }

  /** Apply a finished dream to the notes as they are now (another session may have changed them meanwhile), record it and tell the user. */
  function finishAutoDream(ctx: ExtensionContext, run: DreamRun, signal: AbortSignal): void {
    const st = s!;
    debug("auto-dream", run.status === "failed" ? { status: run.status, error: run.error, steps: run.steps, calls: run.calls, tokens: run.tokens, cost: run.cost } : { status: run.status, why: run.why, steps: run.steps, calls: run.calls, tokens: run.tokens, cost: run.cost, changes: run.changes });
    if (signal.aborted || !st.stored) return; // the session ended: nothing applies, and a later session tries again
    const usage = formatUsage(run.tokens, run.cost);
    if (run.status === "failed") {
      notify(ctx, `project-profile: the automatic dream stopped (${run.error}${usage ? `; ${usage}` : ""}); a later session tries again`, "info");
      return;
    }
    let outcome: DreamOutcome;
    const touchesNotes = run.changes.remove.length + run.changes.add.length > 0;
    if (touchesNotes) {
      const plan = updateUser(dir, st.stored, (u) => {
        const p = planChanges(u.notes, run.changes);
        u.notes = p.notes;
        return p;
      });
      if (plan.errors.length) debug("auto-dream-skipped", { errors: plan.errors });
      outcome = plan.outcome;
    } else outcome = planChanges(st.stored.user.notes, run.changes).outcome; // proposals only: no write
    for (const r of outcome.removed) record({ kind: "note", action: "remove", by: "agent", id: r.note.id, text: r.note.text.slice(0, 80), dream: true });
    for (const a of outcome.added) {
      for (const n of a.replaced) record({ kind: "note", action: "remove", by: "agent", id: n.id, text: n.text.slice(0, 80), dream: true });
      record({ kind: "note", action: "add", by: "agent", id: a.note.id, text: a.note.text.slice(0, 80), dream: true });
    }
    record({ kind: "dream", auto: true, ...(run.tokens > 0 ? { tokens: run.tokens } : {}), ...(run.cost > 0 ? { cost: run.cost } : {}) });
    if (touchesNotes) sleepPass(ctx, st.stored, false);
    for (const line of describeDream(outcome, usage)) notify(ctx, `project-profile: ${line}`, "info");
  }

  // ------------------------------------------------------------------ /profile
  const SUBS = ["show", "refresh", "doctor", "set", "note", "notes", "tests", "build", "verify", "history", "dream", "storage", "forget", "config", "path", "help"];
  const USAGE = "usage: /profile [show|refresh|doctor|set <key> <cmd|-|default>|note <text>|notes [rm <id|n>|clear]|tests allow|deny|ask|build allow|deny|ask|verify on|off|history|dream|storage [prune]|forget|config|path]";
  pi.registerCommand("profile", {
    description: "Project profile: /profile [show|refresh|doctor|set <key> <cmd|-|default>|note <text>|notes [rm <id>|clear]|tests allow|deny|ask|build allow|deny|ask|verify on|off|history|dream|storage|forget|config|path]",
    getArgumentCompletions: (prefix) => SUBS.filter((x) => x.startsWith(prefix)).map((x) => ({ value: x, label: x })),
    handler: async (args, ctx) => {
      if (!s) return;
      const st = s;
      const [sub = "show", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const restStr = args.trim().slice(args.trim().indexOf(sub) + sub.length).trim();
      const requireStored = () => {
        if (!st.stored) {
          notify(ctx, "project-profile: no profile for this directory", "warning");
          return undefined;
        }
        return st.stored;
      };
      switch (sub) {
        case "show": {
          const stored = requireStored();
          if (!stored) return;
          showReport(renderReport(stored, st.config, { verifyEnabled: verifyEnabled(), cachePath: profilePath(dir, st.root), brokenChecks: st.broken, lastVerdict: st.lastVerdict, stale: st.stale }));
          return;
        }
        case "doctor": {
          const stored = requireStored();
          if (!stored) return;
          showReport(doctorReport(stored, effectiveChecks(stored), st.broken));
          return;
        }
        case "refresh": {
          const { stored } = loadOrDetect(dir, st.root, st.config, st.gitRoot, true);
          st.stored = stored;
          st.profiles.clear();
          st.broken.clear();
          st.notifiedBroken.clear();
          sleepPass(ctx, stored, true);
          notify(ctx, `project-profile: re-detected (${stored.detected.languages.join("/") || "unknown"}, ${effectiveChecks(stored).length} checks)`, "info");
          showReport(renderReport(stored, st.config, { verifyEnabled: verifyEnabled(), cachePath: profilePath(dir, st.root), brokenChecks: st.broken, stale: st.stale }));
          return;
        }
        case "set": {
          const stored = requireStored();
          if (!stored) return;
          const key = rest[0];
          const cmd = restStr.slice(key?.length ?? 0).trim();
          if (!key || !cmd) {
            notify(ctx, "usage: /profile set <typecheck|lint|format|test|build|dev|…> <command>   (- disables, default removes the override)", "warning");
            return;
          }
          updateUser(dir, stored, (u) => {
            if (cmd === "default") delete u.overrides[key];
            else if (cmd === "-") u.overrides[key] = null;
            else u.overrides[key] = cmd;
          });
          invalidateSection();
          notify(ctx, cmd === "default" ? `project-profile: ${key} follows detection again` : cmd === "-" ? `project-profile: ${key} disabled for this repo` : `project-profile: ${key} = \`${cmd}\` (runs via sh -c from ${tildify(st.root)})`, "info");
          return;
        }
        case "note": {
          const stored = requireStored();
          if (!stored) return;
          if (!restStr) {
            notify(ctx, "usage: /profile note <text>", "warning");
            return;
          }
          const tooLong = noteLengthError(restStr);
          if (tooLong) {
            notify(ctx, `project-profile: nothing saved — ${tooLong}`, "warning");
            return;
          }
          let saved = "";
          updateUser(dir, stored, (u) => {
            const n = makeNote(u.notes, "user", restStr);
            u.notes.push(n);
            saved = n.id;
            record({ kind: "note", action: "add", by: "user", id: n.id, text: n.text.slice(0, 80) });
          });
          invalidateSection();
          notify(ctx, `project-profile: note [${saved}] saved (${stored.user.notes.length} total)`, "info");
          return;
        }
        case "notes": {
          const stored = requireStored();
          if (!stored) return;
          if (rest[0] === "clear") {
            updateUser(dir, stored, (u) => {
              for (const n of u.notes) record({ kind: "note", action: "remove", by: "user", id: n.id, text: n.text.slice(0, 80) });
              u.notes = [];
            });
            st.stale.clear();
            invalidateSection();
            notify(ctx, "project-profile: notes cleared", "info");
            return;
          }
          if (rest[0] === "rm") {
            const target = rest[1] ? findNote(stored.user.notes, rest[1]) : undefined;
            if (!target) {
              notify(ctx, rest[1] ? `project-profile: no note ${rest[1]} (\`/profile notes\` lists ids)` : "usage: /profile notes rm <id|n>", "warning");
              return;
            }
            updateUser(dir, stored, (u) => {
              u.notes = u.notes.filter((n) => n.id !== target.id);
            });
            record({ kind: "note", action: "remove", by: "user", id: target.id, text: target.text.slice(0, 80) });
            st.stale.delete(target.id);
            invalidateSection();
            notify(ctx, `project-profile: removed note [${target.id}] “${target.text.length > 60 ? target.text.slice(0, 57) + "…" : target.text}”`, "info");
            return;
          }
          if (stored.user.notes.length === 0) {
            notify(ctx, "no notes — /profile note <text> adds one", "info");
            return;
          }
          showReport([`# Notes for ${stored.detected.name ?? basename(st.root)}`, "", ...listNotes(stored.user.notes, st.stale), "", "`/profile notes rm <id|n>` removes one · `/profile notes clear` removes all"].join("\n"));
          return;
        }
        case "tests":
        case "build": {
          const stored = requireStored();
          if (!stored) return;
          const v = rest[0];
          if (!v || !["allow", "deny", "ask"].includes(v)) {
            notify(ctx, `usage: /profile ${sub} allow|deny|ask`, "warning");
            return;
          }
          updateUser(dir, stored, (u) => {
            if (v === "ask") delete u.permissions[sub];
            else u.permissions[sub] = v as "allow" | "deny";
          });
          st.askedThisSession.delete(sub === "tests" ? "test" : "build");
          invalidateSection();
          notify(ctx, `project-profile: ${sub} → ${v}`, "info");
          return;
        }
        case "verify": {
          const stored = requireStored();
          if (!stored) return;
          const v = rest[0];
          if (!v || !["on", "off", "default"].includes(v)) {
            notify(ctx, `verify is ${verifyEnabled() ? "on" : "off"} — usage: /profile verify on|off|default`, "info");
            return;
          }
          updateUser(dir, stored, (u) => {
            if (v === "default") delete u.verify;
            else u.verify = v === "on";
          });
          invalidateSection();
          notify(ctx, `project-profile: verify ${v} for this repo`, "info");
          return;
        }
        case "storage": {
          if (rest[0] === "prune") {
            const removed = pruneStorage(dir);
            pruneLogs();
            notify(ctx, removed.length ? `project-profile: removed ${removed.length} file${removed.length === 1 ? "" : "s"}: ${removed.map((p) => basename(p)).slice(0, 6).join(", ")}${removed.length > 6 ? ", …" : ""}` : "project-profile: nothing to prune", "info");
          }
          showReport(renderStorage(storageReport(dir, st.stored ? st.root : undefined, logDir()), dir));
          return;
        }
        case "forget": {
          const ok = forgetRepo(dir, st.root).length > 0;
          st.lastDiag.clear();
          st.diagMeta.clear();
          st.stored = undefined;
          const { stored } = loadOrDetect(dir, st.root, st.config, st.gitRoot, true);
          st.stored = stored;
          sleepPass(ctx, stored, false);
          notify(ctx, ok ? "project-profile: profile, notes, history and baseline removed; re-detected fresh" : "project-profile: nothing cached; re-detected", "info");
          return;
        }
        case "config": {
          const p = configPath(dir);
          try {
            const { issues } = loadConfig(dir);
            const present = exists(p);
            const created = present ? p : writeDefaultConfig(dir);
            notify(ctx, `${present ? "config" : "created default config"}: ${tildify(created)}${issues.length ? ` — issues: ${issues.join("; ")}` : ""}`, "info");
          } catch (err) {
            notify(ctx, `project-profile: ${(err as Error).message}`, "error");
          }
          return;
        }
        case "dream": {
          const stored = requireStored();
          if (!stored) return;
          if (!st.config.profile.agentNotes || !bootConfig.profile.agentNotes) {
            notify(ctx, "project-profile: dreaming needs the agent's note tools — set profile.agentNotes to true in config.json and restart", "warning");
            return;
          }
          if (stored.user.notes.length === 0 && readHistory(dir, st.root).length === 0) {
            notify(ctx, "project-profile: nothing to dream about yet — no notes and no verification history for this repository", "info");
            return;
          }
          record({ kind: "dream" });
          st.dreaming = true;
          pi.sendMessage({ customType: DREAM_MSG, content: dreamMessage(stored), display: true, details: { kind: "dream", headline: "dream: consolidate notes" } }, { triggerTurn: true });
          notify(ctx, "project-profile: dreaming — the agent checks the notes against the repository and the verification history", "info");
          return;
        }
        case "history": {
          const stored = requireStored();
          if (!stored) return;
          const events = readHistory(dir, st.root);
          const p = historyPath(dir, st.root);
          let bytes = 0;
          try {
            bytes = statSync(p).size;
          } catch {
            /* no file yet */
          }
          showReport(renderHistory(stored.detected.name ?? basename(st.root), summarizeHistory(events), { path: p, bytes, events: events.length }));
          return;
        }
        case "path": {
          notify(ctx, `root ${tildify(st.root)}${st.gitRoot ? ` · git ${tildify(st.gitRoot)}` : ""} · cache ${tildify(profilePath(dir, st.root))} · history ${tildify(historyPath(dir, st.root))} · config ${tildify(configPath(dir))}`, "info");
          return;
        }
        default:
          notify(ctx, USAGE, "info");
      }
    },
  });
}
