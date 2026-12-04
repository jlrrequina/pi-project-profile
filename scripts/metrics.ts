/**
 * Dev CLI: what the extension did in your real π sessions, per area — the instrument that turns
 * "better" into a before/after number for each release. It reads π's session logs and the
 * extension's own state (profiles, gate history) and changes nothing. It prints counts, percentiles
 * and session files with entry ids, never message text or tool output; `--detail` adds the
 * recurring shell-error signatures, with credentials masked.
 *
 *   node scripts/metrics.ts [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--repo <dir>] [--agent-dir <dir>] [--sessions <dir>] [--json] [--detail]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { agentDir } from "../config.ts";
import { tildify } from "../fs-utils.ts";
import { formatUsage } from "../profile/dream.ts";
import { readHistory, type HistoryEvent } from "../profile/history.ts";
import { MAX_AGENT_NOTES } from "../profile/memory.ts";
import { loadStored, profilesDir } from "../profile/store.ts";
import { VERIFY_MSG, type Note } from "../types.ts";
import { redactSecrets } from "../verify/findings.ts";

/** The parts of a π session entry (session format v3) that the metrics read. */
export interface LogEntry {
  type?: string;
  id?: string;
  timestamp?: string;
  cwd?: string;
  customType?: string;
  content?: unknown;
  details?: { kind?: string; headline?: string };
  message?: { role?: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean; sections?: Record<string, unknown> };
}

interface Block {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

type ToolStats = Record<string, { calls: number; errors: Record<string, number> }>;

/** What one session file contributes: counts, ids and timings only. */
export interface SessionScan {
  file: string;
  cwd: string;
  /** Verification messages, and whether one is the stop after a turn that changed nothing. */
  verify: Array<{ kind: string; noChange: boolean }>;
  /** Review findings, and whether the agent then edited a file the finding names (before the next user message). */
  findings: Array<{ id: string; acted: boolean }>;
  /** Calls of the extension's tools, and their errors by normalised first line. */
  tools: ToolStats;
  /** Runs that ended after a green `run_checks` with no file-changing call since: when the run ended and how long those checks took. */
  checkedBeforeSettle: Array<{ settledAt: number; checksMs: number; id: string }>;
  /** Failed shell commands as "command head → first error line" (numbers, paths and hashes normalised). */
  bashErrors: Array<{ sig: string; id: string }>;
  /** Check tools that the agent's shell commands start (tsc, eslint, vitest, …). */
  checkTools: string[];
  /** Characters of searchable text: messages, thinking, tool arguments and results (no images). */
  textChars: number;
  /** Characters of each `<project_profile>` section in the session's system messages. */
  profileSections: number[];
}

const EXT_TOOLS = new Set(["run_checks", "remember", "forget_note"]);
const CHECK_TOOLS = new Set(["tsc", "tsgo", "eslint", "biome", "oxlint", "prettier", "vitest", "jest", "mocha", "playwright", "cypress", "pytest", "ruff", "mypy", "pyright", "flake8", "black", "rubocop", "rspec", "phpunit", "phpstan", "swiftlint", "golangci-lint"]);
const RUNNER = /^(?:npx|bunx|bun x|pnpm (?:exec|dlx)|yarn (?:dlx|exec)|npm exec|uv run|poetry run|pipenv run|python3? -m|time)\s+/;
/** First lines that say nothing about the cause. */
const GENERIC_LINE = /^(?:command (?:aborted|timed out|exited with code)|\(no output\)|exit code|#$)/i;

/** Tools that may change files; the gate treats shell tools the same way. */
function mayChangeFiles(name: string): boolean {
  return /^(bash|powershell|codemode|interactive_shell|hypa_shell)$/.test(name) || (/edit|write|patch|apply|replace|insert|move|rename|delete|create/i.test(name) && !/read|grep|find|search|list|ls|describe|status/i.test(name));
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[]).map((b) => (b?.type === "text" ? (b.text ?? "") : "")).join("\n");
}

const errKey = (text: string) => (text.split("\n").find((l) => l.trim()) ?? "").replace(/\b[0-9a-f]{6}\b/g, "<id>").replace(/\d+/g, "#").slice(0, 80);
const normWords = (s: string) =>
  s
    .trim()
    .split(/\s+/)
    .map((t) => (/[\\/]/.test(t) ? "<path>" : t.replace(/\b[0-9a-f]{7,}\b/gi, "<hex>").replace(/\d+/g, "#")))
    .join(" ");

/** "pnpm exec tsc" in `cd web && pnpm exec tsc --noEmit | tail` → the first three words of the first real command. */
export function commandHead(cmd: string): string {
  for (const seg of cmd.split(/&&|\|\||;|\n/)) {
    const toks = seg.split("|")[0]!.trim().replace(/^(?:\w+=\S*\s+)+/, "").split(/\s+/).filter(Boolean);
    if (toks.length === 0 || /^(cd|set|export|source|echo|printf|true|:)$/.test(toks[0]!)) continue;
    return normWords(toks.slice(0, 3).map((t) => t.replace(/^['"]|['"]$/g, "")).join(" "));
  }
  return "";
}

/** The first line of an error output that names a cause, normalised. */
export function errorLine(text: string): string | undefined {
  for (const raw of text.split("\n")) {
    const l = normWords(raw);
    if (l && !GENERIC_LINE.test(l)) return l.slice(0, 120);
  }
  return undefined;
}

/** Check tools started by a shell command: `npx vitest run` → vitest, `cargo test -p x` → cargo test. */
export function checkToolsOf(cmd: string): string[] {
  const out: string[] = [];
  for (const seg of cmd.split(/&&|\|\||;|\n|\|/)) {
    let s = seg.trim().replace(/^(?:\w+=\S*\s+)+/, "");
    for (let i = 0; i < 3; i++) {
      const r = RUNNER.exec(s);
      if (!r) break;
      s = s.slice(r[0].length).replace(/^(?:-\S+\s+)*/, "");
    }
    const toks = s.split(/\s+/);
    const head = basename(toks[0] ?? "");
    const two = `${head} ${toks[1] ?? ""}`;
    if (/^(cargo (check|test|clippy|fmt)|go (test|vet|build))$/.test(two)) out.push(two);
    else if (CHECK_TOOLS.has(head)) out.push(head);
  }
  return out;
}

/** Files that a review finding names: `- a check suppression: src/a.ts:3 — …`, `- possible key in .env (…)`. */
export function findingFiles(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^- possible .+? in (\S+?)(?::[\d,…]+)? \(/.exec(line) ?? /^- [^:]+?(?: ×\d+)?: (\S+?)(?::[\d,…]+)?(?: —|$)/.exec(line);
    if (m) out.push(m[1]!);
  }
  return out;
}

function samePath(a: string, b: string): boolean {
  const x = a.split("\\").join("/");
  const y = b.split("\\").join("/");
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

/** One session file → its contribution. `entries[0]` must be the session header. */
export function scanSession(file: string, entries: LogEntry[]): SessionScan | undefined {
  const header = entries[0];
  if (header?.type !== "session") return undefined;
  const out: SessionScan = { file, cwd: typeof header.cwd === "string" ? header.cwd : "", verify: [], findings: [], tools: {}, checkedBeforeSettle: [], bashErrors: [], checkTools: [], textChars: 0, profileSections: [] };
  const calls = new Map<string, { name: string; at: number; args: Record<string, unknown> }>();
  /** The last green run_checks result with no file-changing result after it. */
  let green: { at: number; ms: number; id: string } | undefined;
  let lastAssistant = 0;
  let open: Array<{ id: string; files: string[]; acted: boolean }> = [];
  // The gate runs when a run settles: after its last assistant message, before the next user message or verification message.
  const settle = () => {
    if (green && lastAssistant >= green.at) out.checkedBeforeSettle.push({ settledAt: lastAssistant, checksMs: green.ms, id: green.id });
    green = undefined;
  };
  const closeFindings = () => {
    for (const f of open) out.findings.push({ id: f.id, acted: f.acted });
    open = [];
  };
  for (const e of entries.slice(1)) {
    const at = e.timestamp ? Date.parse(e.timestamp) : NaN;
    const ref = `${file}#${e.id ?? "?"}`;
    if (e.type === "custom_message" && e.customType === VERIFY_MSG) {
      const kind = e.details?.kind ?? "?";
      const headline = e.details?.headline ?? "";
      out.verify.push({ kind, noChange: kind === "giveup" && /no changes since last failure/.test(headline) });
      if (kind === "finding") open.push({ id: ref, files: findingFiles(textOf(e.content)), acted: false });
      if (!/^manual \/verify/.test(headline)) settle();
      continue;
    }
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    if (m.role === "system") {
      const pp = m.sections?.project_profile;
      if (typeof pp === "string") out.profileSections.push(pp.length);
      continue;
    }
    const blocks: Block[] = Array.isArray(m.content) ? (m.content as Block[]) : typeof m.content === "string" ? [{ type: "text", text: m.content }] : [];
    for (const b of blocks) {
      if (b?.type === "text") out.textChars += (b.text ?? "").length;
      else if (b?.type === "thinking") out.textChars += (b.thinking ?? "").length;
      else if (b?.type === "toolCall") out.textChars += JSON.stringify(b.arguments ?? {}).length;
    }
    if (m.role === "user") {
      settle();
      closeFindings();
    } else if (m.role === "assistant") {
      lastAssistant = at;
      for (const b of blocks) {
        if (b?.type !== "toolCall" || !b.id) continue;
        const name = b.name ?? "";
        const args = b.arguments ?? {};
        calls.set(b.id, { name, at, args });
        if ((name === "edit" || name === "write") && typeof args.path === "string") for (const f of open) if (f.files.some((p) => samePath(args.path as string, p))) f.acted = true;
        if (name === "bash" && typeof args.command === "string") out.checkTools.push(...checkToolsOf(args.command));
      }
    } else if (m.role === "toolResult") {
      const call = m.toolCallId ? calls.get(m.toolCallId) : undefined;
      const name = m.toolName ?? call?.name ?? "";
      const text = textOf(m.content);
      if (EXT_TOOLS.has(name)) {
        const t = (out.tools[name] ??= { calls: 0, errors: {} });
        t.calls++;
        if (m.isError) {
          const k = errKey(text);
          t.errors[k] = (t.errors[k] ?? 0) + 1;
        }
      }
      if (name === "run_checks" && call) green = !m.isError && /^verification: green\b/.test(text) ? { at, ms: at - call.at, id: ref } : undefined;
      else if (green && mayChangeFiles(name)) green = undefined;
      if (name === "bash" && m.isError && call && typeof call.args.command === "string") {
        const head = commandHead(call.args.command);
        const line = errorLine(text);
        if (head && line) out.bashErrors.push({ sig: `${head} → ${line}`, id: ref });
      }
    }
  }
  settle();
  closeFindings();
  return out;
}

/** The session file's entries inside the window; the header always stays first. */
export function readSessionFile(path: string, since = -Infinity, until = Infinity): LogEntry[] {
  const out: LogEntry[] = [];
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const line of raw.split("\n")) {
    if (!line) continue;
    let e: LogEntry;
    try {
      e = JSON.parse(line) as LogEntry;
    } catch {
      continue; // a torn line
    }
    if (e.type === "session") {
      if (out.length === 0) out.push(e);
      continue;
    }
    const at = e.timestamp ? Date.parse(e.timestamp) : NaN;
    if (out.length && at >= since && at < until) out.push(e);
  }
  return out;
}

export interface RepoProfile {
  root: string;
  notes: Note[];
  overrides: number;
  /** Every command string the profile knows (detected commands, checks, overrides): what "the profile names a tool" means. */
  commands: string[];
}

export function loadProfiles(agent: string): RepoProfile[] {
  const dir = profilesDir(agent);
  if (!existsSync(dir)) return [];
  const out: RepoProfile[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    let root: unknown;
    try {
      root = (JSON.parse(readFileSync(join(dir, f), "utf8")) as { detected?: { root?: unknown } }).detected?.root;
    } catch {
      continue;
    }
    const stored = typeof root === "string" ? loadStored(agent, root) : undefined;
    if (!stored) continue;
    const overrides = Object.values(stored.user.overrides).filter((v): v is string => typeof v === "string");
    out.push({ root: stored.detected.root, notes: stored.user.notes, overrides: Object.keys(stored.user.overrides).length, commands: [...Object.values(stored.detected.commands).map((c) => c.cmd), ...stored.detected.checks.map((c) => c.cmd), ...overrides] });
  }
  return out;
}

/** The profiled repository a session ran in: the longest root that contains its cwd. */
export function rootOf(cwd: string, roots: string[]): string | undefined {
  let best: string | undefined;
  for (const r of roots) if ((cwd === r || cwd.startsWith(r + sep)) && (!best || r.length > best.length)) best = r;
  return best;
}

export interface RepoMetrics {
  root: string;
  sessions: number;
  /** From the gate history (1.5.0 on): tasks, first verdict green, fixed by repair rounds, stopped unresolved. */
  tasks: number;
  greenFirst: number;
  repaired: number;
  stopped: number;
  verify: Record<string, number>;
  /** Stops after a turn that changed nothing: the agent's answer to a failure that it says it did not cause. */
  noChangeStops: number;
  waitsMs: number[];
  /** Gate runs right after a green `run_checks` with no file change between them: the estimated repeated time. */
  repeated: Array<{ id: string; ms: number }>;
  findings: Array<{ id: string; acted: boolean }>;
  findingKinds: Record<string, number>;
  env: Record<string, number>;
  overrides: number;
  /** Check tools the agent started by hand that no command of the profile names. */
  uncovered: Record<string, number>;
  notes: { agent: number; user: number; chars: number };
  noteChanges: { added: number; removed: number; byDream: number };
  /** Automatic and manual dreams; tokens and cost of the automatic ones (recorded from 1.7 on). */
  dreams: { auto: number; manual: number; tokens: number; cost: number };
  tools: ToolStats;
  /** Shell errors with the same signature in two or more sessions of the repository. */
  relearn: Array<{ sig: string; sessions: number; errors: number; id: string }>;
  textChars: number;
  profileSections: number[];
}

const inc = (o: Record<string, number>, k: string, n = 1) => {
  o[k] = (o[k] ?? 0) + n;
};

/** One repository's numbers from its sessions, its profile and its gate history (already cut to the window). */
export function repoMetrics(profile: RepoProfile, scans: SessionScan[], events: HistoryEvent[]): RepoMetrics {
  const r: RepoMetrics = { root: profile.root, sessions: scans.length, tasks: 0, greenFirst: 0, repaired: 0, stopped: 0, verify: {}, noChangeStops: 0, waitsMs: [], repeated: [], findings: [], findingKinds: {}, env: {}, overrides: profile.overrides, uncovered: {}, notes: { agent: 0, user: 0, chars: 0 }, noteChanges: { added: 0, removed: 0, byDream: 0 }, dreams: { auto: 0, manual: 0, tokens: 0, cost: 0 }, tools: {}, relearn: [], textChars: 0, profileSections: [] };
  for (const n of profile.notes) {
    if (n.by === "agent") r.notes.agent++;
    else r.notes.user++;
    r.notes.chars += n.text.length + (n.evidence?.length ?? 0);
  }
  const tasks = new Map<string, { first?: string; firstRound: number; last?: string; rounds: number; stopped: boolean }>();
  const task = (e: { s: string; seq: number }) => {
    const k = `${e.s}:${e.seq}`;
    let t = tasks.get(k);
    if (!t) tasks.set(k, (t = { firstRound: Infinity, rounds: 0, stopped: false }));
    return t;
  };
  const verdicts: Array<{ start: number; ms: number; used: boolean }> = [];
  for (const e of events) {
    if (e.kind === "verdict") {
      const t = task(e);
      if (e.round < t.firstRound) {
        t.firstRound = e.round;
        t.first = e.status;
      }
      t.rounds = Math.max(t.rounds, e.round);
      t.last = e.status;
      r.waitsMs.push(e.ms);
      verdicts.push({ start: Date.parse(e.t) - e.ms, ms: e.ms, used: false });
    } else if (e.kind === "giveup") task(e).stopped = true;
    else if (e.kind === "findings") for (const k of e.kinds) inc(r.findingKinds, k);
    else if (e.kind === "env") inc(r.env, e.reason);
    else if (e.kind === "note") {
      if (e.action === "add") r.noteChanges.added++;
      else r.noteChanges.removed++;
      if (e.dream) r.noteChanges.byDream++;
    } else if (e.kind === "dream") {
      if (e.auto) r.dreams.auto++;
      else r.dreams.manual++;
      r.dreams.tokens += e.tokens ?? 0;
      r.dreams.cost += e.cost ?? 0;
    }
  }
  for (const t of tasks.values()) {
    if (t.first === undefined) continue;
    r.tasks++;
    if (t.first === "green") r.greenFirst++;
    else if (t.rounds > 0 && t.last === "green") r.repaired++;
    if (t.stopped) r.stopped++;
  }
  const sigs = new Map<string, { files: Set<string>; errors: number; id: string }>();
  for (const s of scans) {
    for (const v of s.verify) {
      inc(r.verify, v.kind);
      if (v.noChange) r.noChangeStops++;
    }
    r.findings.push(...s.findings);
    for (const c of s.checkedBeforeSettle) {
      const v = verdicts.find((x) => !x.used && Math.abs(x.start - c.settledAt) <= 90_000);
      if (!v) continue;
      v.used = true;
      r.repeated.push({ id: c.id, ms: Math.min(v.ms, c.checksMs) });
    }
    for (const tool of s.checkTools) if (!profile.commands.some((cmd) => new RegExp(`(^|[\\s/])${tool.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`).test(cmd))) inc(r.uncovered, tool);
    for (const [name, st] of Object.entries(s.tools)) {
      const t = (r.tools[name] ??= { calls: 0, errors: {} });
      t.calls += st.calls;
      for (const [k, n] of Object.entries(st.errors)) inc(t.errors, k, n);
    }
    for (const b of s.bashErrors) {
      const x = sigs.get(b.sig) ?? { files: new Set<string>(), errors: 0, id: b.id };
      x.files.add(s.file);
      x.errors++;
      sigs.set(b.sig, x);
    }
    r.textChars += s.textChars;
    r.profileSections.push(...s.profileSections);
  }
  r.relearn = Array.from(sigs.entries())
    .filter(([, x]) => x.files.size >= 2)
    .map(([sig, x]) => ({ sig, sessions: x.files.size, errors: x.errors, id: x.id }))
    .sort((a, b) => b.sessions - a.sessions || b.errors - a.errors);
  return r;
}

export function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))]!;
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const secs = (ms: number) => (ms / 1000).toFixed(ms >= 10_000 ? 0 : 1);
const pctOf = (n: number, d: number) => (d ? `${Math.round((n * 100) / d)}%` : "–");
const kv = (o: Record<string, number>, max = 4) =>
  Object.entries(o)
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([k, n]) => `${k} ${n}`)
    .join(", ") || "–";

/** Markdown report. Text from messages appears only with `detail`, masked. */
export function renderMetrics(repos: RepoMetrics[], head: { window: string; sessions: number; outside: number }, detail = false): string {
  const all = repos.slice().sort((a, b) => b.sessions - a.sessions);
  const name = (r: RepoMetrics) => tildify(r.root);
  const total = <K extends keyof RepoMetrics>(k: K) => sum(all.map((r) => r[k] as number));
  const errs = (r: RepoMetrics, tool: string, re: RegExp) => sum(Object.entries(r.tools[tool]?.errors ?? {}).filter(([k]) => re.test(k)).map(([, n]) => n));
  const out: string[] = [`# Extension metrics — ${head.window}`, "", `${head.sessions} sessions in ${all.length} profiled repositories (${head.outside} sessions outside any profiled repository are left out). Task, wait, environment, note and dream numbers come from the gate history, which starts with 1.5.0.`, ""];

  out.push("## Gate", "", "| repository | sessions | tasks | green first try | repaired | stopped | failures sent | stops after no change |", "|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of all) out.push(`| ${name(r)} | ${r.sessions} | ${r.tasks} | ${r.greenFirst} (${pctOf(r.greenFirst, r.tasks)}) | ${r.repaired} | ${r.stopped} | ${r.verify.failure ?? 0} | ${r.noChangeStops} |`);
  out.push(`| **all** | ${total("sessions")} | ${total("tasks")} | ${total("greenFirst")} (${pctOf(total("greenFirst"), total("tasks"))}) | ${total("repaired")} | ${total("stopped")} | ${sum(all.map((r) => r.verify.failure ?? 0))} | ${total("noChangeStops")} |`, "");

  const waits = all.flatMap((r) => r.waitsMs);
  const rep = all.flatMap((r) => r.repeated);
  out.push("## Wait (seconds per verification)", "", "| repository | verifications | p50 | p90 | max | gate runs after a green run_checks | seconds repeated |", "|---|---:|---:|---:|---:|---:|---:|");
  for (const r of all.filter((x) => x.waitsMs.length)) out.push(`| ${name(r)} | ${r.waitsMs.length} | ${secs(percentile(r.waitsMs, 0.5))} | ${secs(percentile(r.waitsMs, 0.9))} | ${secs(Math.max(...r.waitsMs))} | ${r.repeated.length} | ${secs(sum(r.repeated.map((x) => x.ms)))} |`);
  out.push(`| **all** | ${waits.length} | ${secs(percentile(waits, 0.5))} | ${secs(percentile(waits, 0.9))} | ${secs(waits.length ? Math.max(...waits) : 0)} | ${rep.length} | ${secs(sum(rep.map((x) => x.ms)))} |`, "");

  const fs = all.flatMap((r) => r.findings);
  out.push("## Review", "", "| repository | findings | agent edited the file after | kinds (history) |", "|---|---:|---:|---|");
  for (const r of all.filter((x) => x.findings.length || Object.keys(x.findingKinds).length)) out.push(`| ${name(r)} | ${r.findings.length} | ${r.findings.filter((f) => f.acted).length} | ${kv(r.findingKinds, 6)} |`);
  out.push(`| **all** | ${fs.length} | ${fs.filter((f) => f.acted).length} | |`, "");

  out.push("## Detection", "", "| repository | overrides | environment failures | check tools the agent started that no profile command names |", "|---|---:|---|---|");
  for (const r of all) out.push(`| ${name(r)} | ${r.overrides} | ${kv(r.env, 2)} | ${kv(r.uncovered, 5)} |`);
  out.push("");

  out.push("## Memory", "", "| repository | notes agent/user | remember calls (limit) | forget_note calls (unknown id) | notes added/removed (by dreams) | dreams auto/manual | shell errors recurring in ≥2 sessions | notes : searchable text |", "|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of all) {
    const ratio = r.notes.chars && r.textChars ? `1 : ${Math.round(r.textChars / r.notes.chars).toLocaleString("en-US")}` : "–";
    out.push(`| ${name(r)} | ${r.notes.agent}${r.notes.agent >= MAX_AGENT_NOTES ? " (full)" : ""}/${r.notes.user} | ${r.tools.remember?.calls ?? 0} (${errs(r, "remember", /^limit reached/)}) | ${r.tools.forget_note?.calls ?? 0} (${errs(r, "forget_note", /^no note with id/)}) | ${r.noteChanges.added}/${r.noteChanges.removed} (${r.noteChanges.byDream}) | ${r.dreams.auto}/${r.dreams.manual}${r.dreams.tokens ? ` (${formatUsage(r.dreams.tokens, r.dreams.cost)})` : ""} | ${r.relearn.length} signatures, ${sum(r.relearn.map((x) => x.errors))} errors | ${ratio} |`);
  }
  out.push("");

  const pp = all.flatMap((r) => r.profileSections);
  out.push("## Prompt", "", `- \`<project_profile>\` section: p50 ${percentile(pp, 0.5)}, p90 ${percentile(pp, 0.9)}, max ${pp.length ? Math.max(...pp) : 0} characters (${pp.length} system messages)`);
  const rc = sum(all.map((r) => r.tools.run_checks?.calls ?? 0));
  out.push(`- \`run_checks\` calls: ${rc} (${sum(all.map((r) => sum(Object.values(r.tools.run_checks?.errors ?? {}))))} errors)`, "");

  if (detail) {
    out.push("## Detail (masked)", "");
    for (const r of all.filter((x) => x.relearn.length || x.repeated.length || x.findings.length)) {
      out.push(`### ${name(r)}`, "");
      for (const x of r.relearn.slice(0, 12)) out.push(`- recurring (${x.sessions} sessions, ${x.errors}×): \`${redactSecrets(x.sig).replace(/`/g, "'")}\` — ${x.id}`);
      for (const x of r.repeated) out.push(`- gate after green run_checks (${secs(x.ms)} s): ${x.id}`);
      for (const f of r.findings) out.push(`- finding (${f.acted ? "file edited after" : "kept"}): ${f.id}`);
      out.push("");
    }
  }
  return out.join("\n");
}

function arg(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const agent = resolve(arg(args, "--agent-dir") ?? agentDir());
  const sessionsDir = resolve(arg(args, "--sessions") ?? join(agent, "sessions"));
  const since = arg(args, "--since") ? Date.parse(arg(args, "--since")!) : -Infinity;
  const until = arg(args, "--until") ? Date.parse(arg(args, "--until")!) : Infinity;
  if (Number.isNaN(since) || Number.isNaN(until)) {
    console.error("usage: metrics.ts [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--repo <dir>] [--agent-dir <dir>] [--sessions <dir>] [--json] [--detail]");
    process.exit(2);
  }
  const only = arg(args, "--repo") ? resolve(arg(args, "--repo")!) : undefined;
  const detail = args.includes("--detail");
  const profiles = loadProfiles(agent).filter((p) => !only || p.root === only);
  const roots = profiles.map((p) => p.root);
  const byRoot = new Map<string, SessionScan[]>();
  let sessions = 0;
  let outside = 0;
  let first = Infinity;
  let last = -Infinity;
  const dirs = existsSync(sessionsDir) ? readdirSync(sessionsDir, { withFileTypes: true }).filter((d) => d.isDirectory()) : [];
  for (const d of dirs) {
    for (const f of readdirSync(join(sessionsDir, d.name)).filter((x) => x.endsWith(".jsonl"))) {
      const entries = readSessionFile(join(sessionsDir, d.name, f), since, until);
      if (entries.length < 2) continue;
      const scan = scanSession(f, entries);
      if (!scan) continue;
      const root = rootOf(scan.cwd, roots);
      if (!root) {
        if (!only) outside++;
        continue;
      }
      sessions++;
      for (const e of entries.slice(1)) {
        const t = e.timestamp ? Date.parse(e.timestamp) : NaN;
        if (t < first) first = t;
        if (t > last) last = t;
      }
      byRoot.set(root, [...(byRoot.get(root) ?? []), scan]);
    }
  }
  const repos = profiles
    .map((p) => repoMetrics(p, byRoot.get(p.root) ?? [], readHistory(agent, p.root).filter((e) => Date.parse(e.t) >= since && Date.parse(e.t) < until)))
    .filter((r) => r.sessions > 0 || r.tasks > 0 || r.notes.agent + r.notes.user > 0);
  const day = (t: number) => (Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : "…");
  const window = `${day(Number.isFinite(since) ? since : first)} … ${day(Number.isFinite(until) ? until - 1 : last)}`;
  if (args.includes("--json")) {
    const strip = (r: RepoMetrics) => (detail ? r : { ...r, relearn: r.relearn.map(({ sig: _sig, ...x }) => x) });
    console.log(JSON.stringify({ window, sessions, outside, repos: repos.map(strip) }, null, 2));
    return;
  }
  console.log(renderMetrics(repos, { window, sessions, outside }, detail));
}

if (process.argv[1] && import.meta.url === (await import("node:url")).pathToFileURL(process.argv[1]).href) await main();
