/**
 * One search across everything anvc holds: every depth of every record, and
 * the private raw log.
 *
 * Keyword search, on purpose. The one benchmark available favours it, and
 * Claude Code and Cursor both dropped vector search. What makes it work for
 * errors is the signature: line numbers, hex addresses, ids and temp paths
 * are stripped from both the query and the text, so the same error from
 * another run, another day or another machine still matches.
 */
import type { Database } from "bun:sqlite";
import { ftsQuery, hitsById, ownWords, type Hit } from "./query";
import { captureRows } from "./rawlog";

/** An error or command with the parts that change between runs taken out. */
export function signature(text: string): string {
  return text.toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, " ")
    .replace(/\b0x[0-9a-f]+\b/g, " ")
    .replace(/\b[0-9a-f]{12,}\b/g, " ")
    .replace(/(?:\/tmp|\/var\/folders|\/private\/var)\/\S+/g, " ")
    .replace(/:\d+(?::\d+)?\b/g, " ")
    .replace(/\b\d+(?:\.\d+)*(?:ms|s|m|h|kb|mb|gb|b)?\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The words of a query worth matching: its signature, split, no punctuation-only tokens. */
export function terms(query: string): string[] {
  return [...new Set(signature(query).split(" ").map((t) => t.replace(/^[^\w/.-]+|[^\w/.-]+$/g, "")).filter((t) => t.length > 1))];
}

export type Depth = "goal" | "error" | "output" | "file";

export interface RecordHit extends Hit { matched: Depth[] }

const DATE = /\b\d{4}-\d{2}(?:-\d{2})?\b/g;

/**
 * The dates in a query, "2026-10-07" or "2026-10", and the query without
 * them. The signature strips every number, so a search for a day's work
 * matched nothing.
 */
export function datesIn(query: string): { rest: string; dates: string[] } {
  return { rest: query.replace(DATE, " "), dates: query.match(DATE) ?? [] };
}

/** A timestamp's day on this computer's calendar, as 2026-10-07. */
export function localDay(ts: string): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Whether a timestamp falls on one of the dates, on this computer's calendar. With no dates, every one does. */
export function onDates(ts: string, dates: string[]): boolean {
  return !dates.length || dates.some((date) => localDay(ts).startsWith(date));
}

/**
 * Records matching every term, best first: a match in the goal outranks one
 * in the output. A date in the query keeps the records made then, and a date
 * alone lists them, newest first.
 */
export function searchRecords(db: Database, query: string, limit = 10): RecordHit[] {
  const { rest, dates } = datesIn(query);
  const words = terms(rest);
  const match = ftsQuery(words.join(" "));
  if (!match && !dates.length) return [];
  const rows = (match
    ? db.prepare(`SELECT s.id AS id, s.prompt AS prompt, s.errors AS errors, s.detail AS detail, s.files AS files,
        bm25(search, 0, 10, 6, 2, 4) AS rank
      FROM search s WHERE search MATCH ? ORDER BY rank LIMIT ?`).all(match, dates.length ? 2000 : limit)
    : (db.prepare(`SELECT id, ts FROM records ORDER BY ts DESC`).all() as Array<{ id: string; ts: string }>)
      .filter((r) => onDates(r.ts, dates)).slice(0, limit)) as Array<Record<string, string>>;
  if (!rows.length) return [];
  const byId = new Map(hitsById(db, rows.map((r) => r.id!)).map((h) => [h.id, h]));
  const has = (text: string | undefined) => {
    const sig = signature(text ?? "");
    return words.some((w) => sig.includes(w));
  };
  return rows.flatMap((r) => {
    const hit = byId.get(r.id!);
    if (!hit) return [];
    const matched: Depth[] = [];
    if (has(r.prompt)) matched.push("goal");
    if (has(r.errors)) matched.push("error");
    if (has(r.files)) matched.push("file");
    if (has(r.detail)) matched.push("output");
    return onDates(hit.ts, dates) ? [{ ...hit, matched }] : [];
  }).slice(0, limit);
}

export interface RawHit {
  ts: string;
  session: string | null;
  agent: string;
  command: string | null;
  /** The line of output that matched, or the command when the command did. */
  line: string;
  ok: boolean | null;
  /** The line is from what the person said, not a command or its output. */
  prompt?: boolean;
  /** How many other times the same thing appears, collapsed into this one. */
  more: number;
}

/**
 * Commands, output and the person's prompts in this repository's raw log matching every term, and
 * from the dates in the query if it names any, newest first, with repeats of
 * the same error collapsed.
 */
export function searchRaw(root: string, query: string, limit = 10, captureDir?: string, asking?: string): RawHit[] {
  const { rest, dates } = datesIn(query);
  const words = terms(rest);
  if (!words.length && !dates.length) return [];
  const found = new Map<string, RawHit>();
  const rows = captureRows(root, captureDir);
  // The prompt the searching session is answering is the question, not
  // something said earlier: in a live run it was the only prompt found. A
  // subagent's report or a task notification after it isn't the person's.
  const current = asking ? rows.filter((r) => r.session_id === asking && r.event === "UserPromptSubmit" && r.prompt && ownWords(r.prompt).trim())
    .sort((a, b) => a.ts.localeCompare(b.ts)).at(-1) : undefined;
  for (const row of rows) {
    if (row === current) continue;
    // What the person said, without what they pasted or the harness put in
    // their turn: an idea from an earlier session was in the log and never found.
    const said = row.event === "UserPromptSubmit" && row.prompt ? ownWords(row.prompt).trim() : "";
    if ((!row.command && !row.output && !said) || !onDates(row.ts, dates)) continue;
    const whole = signature(said || `${row.command ?? ""}\n${row.output ?? ""}`);
    if (!words.every((w) => whole.includes(w))) continue;
    const match = (said || row.output || "").split("\n").find((l) => words.some((w) => signature(l).includes(w)))?.trim();
    // A dictated prompt is one long line, so it's cut around the word.
    const line = said ? around(match ?? said, words) : match ?? row.command ?? "";
    const key = signature(`${row.command ?? ""}|${line}`);
    const seen = found.get(key);
    if (seen) {
      seen.more++;
      if (row.ts > seen.ts) Object.assign(seen, { ts: row.ts, session: row.session_id, ok: row.ok });
      continue;
    }
    found.set(key, {
      ts: row.ts, session: row.session_id, agent: row.agent ?? "claude-code",
      command: row.command, line: line.slice(0, 240), ok: row.ok, more: 0, ...(said ? { prompt: true } : {}),
    });
  }
  // The person's words first, and never more than half: newer command output
  // that named the same word filled every place, and the prompt went unseen.
  const hits = [...found.values()].sort((a, b) => b.ts.localeCompare(a.ts));
  const spoken = hits.filter((h) => h.prompt).slice(0, Math.ceil(limit / 2));
  return [...spoken, ...hits.filter((h) => !h.prompt)].slice(0, limit);
}

/** Up to 200 characters of `text` around the first of `words` in it. */
function around(text: string, words: string[]): string {
  if (text.length <= 200) return text;
  const lower = text.toLowerCase();
  const places = words.map((w) => lower.indexOf(w)).filter((i) => i >= 0);
  const at = places.length ? Math.min(...places) : 0;
  const from = Math.max(0, at - 80), to = Math.min(text.length, from + 200);
  return `${from ? "…" : ""}${text.slice(from, to).trim()}${to < text.length ? "…" : ""}`;
}

/**
 * Records whose errors or output look like this error line.
 *
 * Looser than `searchRecords`, which needs every word: a real error carries
 * a few words of its own each run (a source file, a column, a count), so
 * this asks for most of the distinctive words rather than all of them.
 */
export function similarErrors(db: Database, line: string, limit = 3): RecordHit[] {
  const words = terms(line).filter((w) => w.length > 2);
  if (words.length < 2) return [];
  const match = words.map((w) => `"${w.replace(/"/g, '""')}"`).join(" OR ");
  const rows = db.prepare(`SELECT s.id AS id, s.errors AS errors, s.detail AS detail FROM search s
    WHERE search MATCH ? ORDER BY bm25(search, 0, 1, 8, 4, 0) LIMIT 20`)
    .all(`{errors detail} : (${match})`) as Array<Record<string, string>>;
  const close = rows.filter((r) => {
    const sig = signature(`${r.errors ?? ""}\n${r.detail ?? ""}`);
    return words.filter((w) => sig.includes(w)).length / words.length >= 0.6;
  }).slice(0, limit);
  if (!close.length) return [];
  const byId = new Map(hitsById(db, close.map((r) => r.id!)).map((h) => [h.id, h]));
  return close.flatMap((r) => {
    const hit = byId.get(r.id!);
    return hit ? [{ ...hit, matched: ["error" as Depth] }] : [];
  });
}

/**
 * The line of a command's output that says what went wrong.
 *
 * The last line was used, and test runners end with a summary: in a live run
 * `bun test` ended "Ran 1 test across 1 file.", which matched nothing, while
 * the lines that mattered were "Expected: 3" and "Received: 6" above it. So
 * the last lines that read like an error win, and the last line only when
 * none does.
 *
 * An exception line wins over both. A Python traceback ends with it, and the
 * header and frames above it say where, not what: read by words alone, a
 * failed fetch was summed up as "Traceback (most recent call last):", since
 * `\berror` can't match inside "JSONDecodeError".
 */
export function errorLine(output: string): string {
  const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
  const exception = lines.findLast((l) => EXCEPTION.test(l));
  if (exception) return exception.slice(0, 300);
  const shaped = /(?:error|exception)\b|\b(failed|fail:|expected|received|cannot|could not|not found|no such|denied|refused|timed? ?out|traceback|panic|fatal|undefined is not|assert)/i;
  const noise = /^(ran \d+ tests?|\d+ (pass|fail)|\d+ expect\(\) calls|exit code \d+$)/i;
  // The last few error lines together, since one alone ("Received: 6") says
  // too little to match on and runners split an error across lines.
  const errors = lines.filter((l) => shaped.test(l) && !noise.test(l)).slice(-3);
  return (errors.length ? errors.join(" ") : lines.at(-1) ?? "").slice(0, 300);
}

/** "json.decoder.JSONDecodeError: Expecting value", "TypeError: x is undefined". */
const EXCEPTION = /^(?:[\w.]+\.)?[A-Z]\w*(?:Error|Exception)(?::\s|$)/;

/** A command that goes over the network: a fetch, a clone, an install. */
const FETCHES = /https?:\/\/|\b(?:curl|wget|httpie|requests|urllib|aiohttp|fetch|axios|ssh|scp|rsync)\b|\bgit\s+(?:clone|fetch|pull|push|ls-remote)\b|\b(?:pip3?|uv|npm|pnpm|yarn|bun)\s+(?:install|add)\b|\bgh\s+api\b/i;

const CAUSES: Array<[RegExp, string]> = [
  [/HTTP\/[\d.]+\s+429|HTTP Error 429|\b429 Too Many Requests|Too Many Requests|status(?:\s*code)?\s*[:=]?\s*429\b|rate.?limit/i, "rate limited (HTTP 429)"],
  [/HTTP\/[\d.]+\s+403|HTTP Error 403|\b403 Forbidden|status(?:\s*code)?\s*[:=]?\s*403\b|captcha|cf-chl|Just a moment\.\.\.|Attention Required!/i, "blocked (HTTP 403 or a bot check)"],
  [/HTTP\/[\d.]+\s+50[234]|HTTP Error 50[234]|\b50[234] (?:Bad Gateway|Service Unavailable|Gateway Time-?out)|status(?:\s*code)?\s*[:=]?\s*50[234]\b/i, "server unavailable (HTTP 5xx)"],
  [/Could not resolve host|ENOTFOUND|EAI_AGAIN|Name or service not known|Temporary failure in name resolution/i, "host not found"],
  [/Connection reset|ECONNRESET|ConnectionResetError|Recv failure|Empty reply from server|RemoteDisconnected/i, "connection reset"],
  [/Connection refused|ECONNREFUSED|Failed to connect|ConnectionRefusedError/i, "connection refused"],
  [/\btimed out\b|ETIMEDOUT|ReadTimeout|ConnectTimeout|socket\.timeout/i, "timed out"],
  // `curl -s` hides the status: a refusal reaches the parser as an empty
  // reply, or as an HTML page where JSON was expected.
  [/Expecting value: line 1 column 1 \(char 0\)|Unexpected end of JSON input|Unexpected token '?<'?|is not valid JSON/i, "empty or non-JSON reply, likely refused"],
];

/**
 * Why a command that goes over the network failed, when the network is the
 * reason: "network: rate limited (HTTP 429) from dblp.org". Null for anything
 * else.
 *
 * Such a failure can pass with time, so it isn't a dead end. Read as one, a
 * fetch DBLP rate-limited was stopped the next session as an approach that
 * didn't work, and its summary said only "Traceback".
 */
export function networkCause(command: string, output: string): string | null {
  if (!FETCHES.test(command)) return null;
  const cause = CAUSES.find(([pattern]) => pattern.test(output))?.[1];
  if (!cause) return null;
  const host = /https?:\/\/([^/\s"'?#]+)/.exec(command)?.[1];
  return `network: ${cause}${host ? ` from ${host}` : ""}`;
}

/** What failed, in one line: the network cause when there is one, else the error line. */
export const failureLine = (command: string, output: string): string => networkCause(command, output) ?? errorLine(output);
