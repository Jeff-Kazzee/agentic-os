// Shared core for the board: paths, config, the SQLite bus, and the brain mirror.
// Every process (CLI, server, channel) opens the same database file.
// The database is the message bus. The server is only needed for the side panel.

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------- paths ----------

export const HOME = process.env.AOS_HOME || join(homedir(), "agentic-os");
export const DATA_DIR = join(HOME, ".aos");
export const DB_PATH = join(DATA_DIR, "board.db");
export const CONFIG_PATH = join(HOME, "aos.config.json");
export const BRAIN_DIR = join(HOME, "brain");
export const SKILL_DIR = join(import.meta.dir, "..");

// ---------- config ----------

export type WakeSpec = { cmd: string[]; cwd?: string };
export type AgentSpec = {
  name: string;
  runtime?: string;
  role?: string;
  model?: string;
  lanes?: string[];
  code?: string; // one or two letters on the agent's badge in the panel
  color?: string; // badge ring color, hex
  wake?: WakeSpec;
};
export type QuickAction = { label: string; to: string; text: string; channel?: string };
export type Config = {
  human: string;
  port: number;
  channels: string[];
  agents: AgentSpec[];
  routing: string[];
  quickActions: QuickAction[];
  retentionDays: number;
  wake: { enabled: boolean; allowAgentTriggered: boolean; maxConcurrent: number };
  panel: { width: number; height: number };
};

const DEFAULT_CONFIG: Config = {
  human: "me",
  port: 4319,
  channels: ["general"],
  agents: [],
  routing: [],
  quickActions: [],
  retentionDays: 60,
  wake: { enabled: false, allowAgentTriggered: false, maxConcurrent: 2 },
  panel: { width: 400, height: 1000 },
};

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG };
  const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  const cfg = { ...DEFAULT_CONFIG, ...raw } as Config;
  cfg.wake = { ...DEFAULT_CONFIG.wake, ...(raw.wake ?? {}) };
  cfg.panel = { ...DEFAULT_CONFIG.panel, ...(raw.panel ?? {}) };
  cfg.human = String(cfg.human).toLowerCase();
  if (!cfg.channels.includes("general")) cfg.channels.unshift("general");
  return cfg;
}

export function agentSpec(cfg: Config, name: string): AgentSpec | undefined {
  return cfg.agents.find((a) => a.name === name);
}

export function knownName(cfg: Config, name: string): boolean {
  return name === cfg.human || cfg.agents.some((a) => a.name === name);
}

// ---------- database ----------

let _db: Database | null = null;

export function db(): Database {
  if (_db) return _db;
  mkdirSync(DATA_DIR, { recursive: true });
  const d = new Database(DB_PATH, { create: true });
  d.exec("PRAGMA journal_mode = WAL;");
  d.exec("PRAGMA busy_timeout = 5000;");
  d.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      channel TEXT NOT NULL,
      author TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'chat',
      body TEXT NOT NULL,
      thread INTEGER,
      mentions TEXT NOT NULL DEFAULT '[]',
      state TEXT,
      answer TEXT,
      decided_by TEXT,
      decided_at INTEGER,
      meta TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_msg_channel ON messages(channel, id);
    CREATE INDEX IF NOT EXISTS idx_msg_thread ON messages(thread);
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      lane TEXT NOT NULL DEFAULT 'general',
      state TEXT NOT NULL DEFAULT 'open',
      owner TEXT,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      note TEXT
    );
    CREATE TABLE IF NOT EXISTS agents (
      name TEXT PRIMARY KEY,
      last_seen INTEGER NOT NULL,
      live_until INTEGER NOT NULL DEFAULT 0,
      status TEXT
    );
    CREATE TABLE IF NOT EXISTS cursors (
      agent TEXT PRIMARY KEY,
      last_id INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      ref TEXT NOT NULL
    );
  `);
  _db = d;
  return d;
}

function change(kind: "message" | "message_update" | "task" | "presence", ref: string | number) {
  db().query("INSERT INTO changes (ts, kind, ref) VALUES (?, ?, ?)").run(Date.now(), kind, String(ref));
}

// ---------- types ----------

export type Kind = "chat" | "status" | "ask" | "answer" | "handoff" | "done" | "permission" | "system";
export const KINDS: Kind[] = ["chat", "status", "ask", "answer", "handoff", "done", "permission", "system"];

export type Message = {
  id: number;
  ts: number;
  channel: string;
  author: string;
  kind: Kind;
  body: string;
  thread: number | null;
  mentions: string[];
  state: string | null;
  answer: string | null;
  decided_by: string | null;
  decided_at: number | null;
  meta: Record<string, string>;
  replies?: number;
};

export type Task = {
  id: number;
  title: string;
  lane: string;
  state: "open" | "claimed" | "done" | "parked";
  owner: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  note: string | null;
};

function rowToMessage(r: any): Message {
  return { ...r, mentions: JSON.parse(r.mentions || "[]"), meta: JSON.parse(r.meta || "{}") };
}

// ---------- mentions ----------

const ALL_WORDS = new Set(["all", "everyone", "here", "team"]);

export function parseMentions(body: string, cfg: Config): string[] {
  const found = new Set<string>();
  for (const m of body.matchAll(/(^|[^\w@])@([a-z0-9][a-z0-9_-]*)/gi)) {
    const name = m[2].toLowerCase();
    if (ALL_WORDS.has(name)) found.add("all");
    else if (knownName(cfg, name)) found.add(name);
  }
  return [...found];
}

// ---------- messages ----------

export type PostInput = {
  channel?: string;
  author: string;
  body: string;
  kind?: Kind;
  thread?: number | null;
  extraMentions?: string[];
  meta?: Record<string, string>;
};

export function postMessage(input: PostInput): Message {
  const cfg = loadConfig();
  const body = input.body.trim();
  if (!body) throw new Error("empty message");
  const kind = input.kind ?? "chat";
  if (!KINDS.includes(kind)) throw new Error(`unknown kind: ${kind}`);

  let channel = (input.channel ?? "general").replace(/^#/, "").toLowerCase();
  let thread = input.thread ?? null;
  if (thread) {
    const root = getMessage(thread);
    if (!root) throw new Error(`no message #${thread}`);
    thread = root.thread ?? root.id; // replies always point at the root
    channel = root.channel;
  }

  const mentions = new Set([...parseMentions(body, cfg), ...(input.extraMentions ?? [])]);
  mentions.delete(input.author);
  const state = kind === "ask" || kind === "permission" ? "open" : null;

  const r = db()
    .query(
      `INSERT INTO messages (ts, channel, author, kind, body, thread, mentions, state, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
    .get(Date.now(), channel, input.author, kind, body, thread, JSON.stringify([...mentions]), state, JSON.stringify(input.meta ?? {}));
  const msg = rowToMessage(r);
  change("message", msg.id);
  if (input.author !== "system") touch(input.author);
  mirrorToBrain(msg);
  return msg;
}

export function getMessage(id: number): Message | null {
  const r = db().query("SELECT * FROM messages WHERE id = ?").get(id);
  return r ? rowToMessage(r) : null;
}

export function threadOf(id: number): Message[] {
  const root = getMessage(id);
  if (!root) return [];
  const rootId = root.thread ?? root.id;
  return db()
    .query("SELECT * FROM messages WHERE id = ? OR thread = ? ORDER BY id")
    .all(rootId, rootId)
    .map(rowToMessage);
}

export function recentMessages(opts: { channel?: string; limit?: number; sinceId?: number } = {}): Message[] {
  const limit = opts.limit ?? 50;
  const sinceId = opts.sinceId ?? 0;
  const rows = opts.channel
    ? db().query("SELECT * FROM messages WHERE channel = ? AND id > ? ORDER BY id DESC LIMIT ?").all(opts.channel, sinceId, limit)
    : db().query("SELECT * FROM messages WHERE id > ? ORDER BY id DESC LIMIT ?").all(sinceId, limit);
  const msgs = rows.map(rowToMessage).reverse();
  return withReplyCounts(msgs);
}

function withReplyCounts(msgs: Message[]): Message[] {
  const q = db().query("SELECT COUNT(*) AS n FROM messages WHERE thread = ?");
  for (const m of msgs) if (m.thread === null) m.replies = (q.get(m.id) as any).n;
  return msgs;
}

export function searchMessages(term: string, limit = 20): Message[] {
  return db()
    .query("SELECT * FROM messages WHERE body LIKE ? ORDER BY id DESC LIMIT ?")
    .all(`%${term}%`, limit)
    .map(rowToMessage)
    .reverse();
}

// Inbox = messages addressed to this agent since its cursor:
// mentions of it or @all, replies in threads it started or joined.
export function inbox(agent: string, opts: { peek?: boolean; limit?: number } = {}): Message[] {
  const cursor = getCursor(agent);
  const like = `%"${agent}"%`;
  const rows = db()
    .query(
      `SELECT * FROM messages m
       WHERE m.id > ? AND m.author != ?
         AND (
           m.mentions LIKE ? OR m.mentions LIKE '%"all"%'
           OR (m.thread IS NOT NULL AND EXISTS (
                SELECT 1 FROM messages t WHERE (t.id = m.thread OR t.thread = m.thread) AND t.author = ? AND t.id < m.id))
         )
       ORDER BY m.id LIMIT ?`,
    )
    .all(cursor, agent, like, agent, opts.limit ?? 100)
    .map(rowToMessage);
  if (!opts.peek) markRead(agent);
  return rows;
}

// Lane activity = recent messages in the agent's lane channels that were not addressed to it.
export function laneActivity(agent: string, lanes: string[], limit = 8): Message[] {
  if (!lanes.length) return [];
  const ph = lanes.map(() => "?").join(",");
  return db()
    .query(`SELECT * FROM messages WHERE channel IN (${ph}) AND author != ? ORDER BY id DESC LIMIT ?`)
    .all(...lanes, agent, limit)
    .map(rowToMessage)
    .reverse();
}

export function getCursor(agent: string): number {
  const r = db().query("SELECT last_id FROM cursors WHERE agent = ?").get(agent) as any;
  return r ? r.last_id : 0;
}

export function markRead(agent: string) {
  const max = (db().query("SELECT COALESCE(MAX(id), 0) AS m FROM messages").get() as any).m;
  db().query("INSERT INTO cursors (agent, last_id) VALUES (?, ?) ON CONFLICT(agent) DO UPDATE SET last_id = excluded.last_id").run(agent, max);
}

export function maxMessageId(): number {
  return (db().query("SELECT COALESCE(MAX(id), 0) AS m FROM messages").get() as any).m;
}

// ---------- asks ----------

export function openAsks(author?: string): Message[] {
  const rows = author
    ? db().query("SELECT * FROM messages WHERE kind IN ('ask','permission') AND state = 'open' AND author = ? ORDER BY id").all(author)
    : db().query("SELECT * FROM messages WHERE kind IN ('ask','permission') AND state = 'open' ORDER BY id").all();
  return rows.map(rowToMessage);
}

export function recentAsksBy(author: string, limit = 10): Message[] {
  return db()
    .query("SELECT * FROM messages WHERE kind IN ('ask','permission') AND author = ? ORDER BY id DESC LIMIT ?")
    .all(author, limit)
    .map(rowToMessage)
    .reverse();
}

// Deciding an ask updates its row and posts an answer into its thread,
// so the asker sees it in the inbox like any other reply.
export function decideAsk(id: number, decision: "approved" | "denied" | "answered" | "withdrawn", by: string, answer?: string): Message {
  const ask = getMessage(id);
  if (!ask) throw new Error(`no message #${id}`);
  if (ask.kind !== "ask" && ask.kind !== "permission") throw new Error(`#${id} is not an ask`);
  if (ask.state !== "open") throw new Error(`#${id} is already ${ask.state}`);
  db()
    .query("UPDATE messages SET state = ?, answer = ?, decided_by = ?, decided_at = ? WHERE id = ?")
    .run(decision, answer ?? null, by, Date.now(), id);
  change("message_update", id);
  // Tool permission verdicts go back through the channel. Only asks get a written answer in the thread.
  if (decision !== "withdrawn" && ask.kind === "ask") {
    const verb = decision === "answered" ? "answered" : decision;
    const text = answer ? `${verb}: ${answer}` : verb;
    postMessage({ author: by, body: text, kind: "answer", thread: id, extraMentions: [ask.author] });
  }
  return getMessage(id)!;
}

// ---------- tasks ----------

export function addTask(title: string, lane: string, by: string): Task {
  const now = Date.now();
  const t = db()
    .query("INSERT INTO tasks (title, lane, state, created_by, created_at, updated_at) VALUES (?, ?, 'open', ?, ?, ?) RETURNING *")
    .get(title.trim(), lane.replace(/^#/, "").toLowerCase(), by, now, now) as Task;
  change("task", t.id);
  return t;
}

export function updateTask(id: number, patch: Partial<Pick<Task, "state" | "owner" | "note" | "title" | "lane">>): Task {
  const cur = db().query("SELECT * FROM tasks WHERE id = ?").get(id) as Task | null;
  if (!cur) throw new Error(`no task #${id}`);
  const next = { ...cur, ...patch, updated_at: Date.now() };
  db()
    .query("UPDATE tasks SET title = ?, lane = ?, state = ?, owner = ?, note = ?, updated_at = ? WHERE id = ?")
    .run(next.title, next.lane, next.state, next.owner, next.note, next.updated_at, id);
  change("task", id);
  return next;
}

export function claimTask(id: number, agent: string): Task {
  const cur = db().query("SELECT * FROM tasks WHERE id = ?").get(id) as Task | null;
  if (!cur) throw new Error(`no task #${id}`);
  if (cur.state === "claimed" && cur.owner && cur.owner !== agent) throw new Error(`#${id} is claimed by ${cur.owner}`);
  if (cur.state === "done") throw new Error(`#${id} is already done`);
  return updateTask(id, { state: "claimed", owner: agent });
}

export function listTasks(opts: { lane?: string; owner?: string; states?: string[] } = {}): Task[] {
  const states = opts.states ?? ["open", "claimed"];
  const where = [`state IN (${states.map(() => "?").join(",")})`];
  const args: any[] = [...states];
  if (opts.lane) { where.push("lane = ?"); args.push(opts.lane); }
  if (opts.owner) { where.push("owner = ?"); args.push(opts.owner); }
  return db().query(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY id`).all(...args) as Task[];
}

export function getTask(id: number): Task | null {
  return db().query("SELECT * FROM tasks WHERE id = ?").get(id) as Task | null;
}

// ---------- presence ----------

export function touch(agent: string, status?: string) {
  const now = Date.now();
  db()
    .query(
      `INSERT INTO agents (name, last_seen, status) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen, status = COALESCE(excluded.status, agents.status)`,
    )
    .run(agent, now, status ?? null);
  change("presence", agent);
}

export function setLive(agent: string, seconds: number) {
  const now = Date.now();
  db()
    .query(
      `INSERT INTO agents (name, last_seen, live_until) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen, live_until = excluded.live_until`,
    )
    .run(agent, now, now + seconds * 1000);
  change("presence", agent);
}

export type Presence = { name: string; last_seen: number; live_until: number; status: string | null };

export function presence(): Presence[] {
  return db().query("SELECT * FROM agents ORDER BY name").all() as Presence[];
}

export function presenceOf(agent: string): Presence | null {
  return db().query("SELECT * FROM agents WHERE name = ?").get(agent) as Presence | null;
}

// ---------- change feed (server and channel poll this) ----------

export type Change = { id: number; ts: number; kind: string; ref: string };

export function changesSince(id: number, limit = 500): Change[] {
  return db().query("SELECT * FROM changes WHERE id > ? ORDER BY id LIMIT ?").all(id, limit) as Change[];
}

export function maxChangeId(): number {
  return (db().query("SELECT COALESCE(MAX(id), 0) AS m FROM changes").get() as any).m;
}

// ---------- brain mirror ----------
// Every message is appended to brain/raw/board/YYYY-MM-DD.md.
// raw/ is append-only source material. The wiki can ingest decisions from it later.

export function mirrorToBrain(m: Message) {
  try {
    const dir = join(BRAIN_DIR, "raw", "board");
    if (!existsSync(BRAIN_DIR)) return; // OS not initialised: skip quietly
    mkdirSync(dir, { recursive: true });
    const d = new Date(m.ts);
    const day = localDate(d);
    const file = join(dir, `${day}.md`);
    if (!existsSync(file)) writeFileSync(file, `# Board log ${day}\n\n`);
    const time = d.toTimeString().slice(0, 5);
    const where = m.thread ? `#${m.channel} re:${m.thread}` : `#${m.channel}`;
    const body = m.body.replace(/\r?\n/g, "\n    ");
    appendFileSync(file, `- ${time} [${where}] ${m.author} (${m.kind} ${m.id}): ${body}\n`);
  } catch {
    // The mirror must never break posting.
  }
}

export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ---------- retention ----------

export function prune(days: number): { messages: number; archive: string | null } {
  const cutoff = Date.now() - days * 86400_000;
  const old = db().query("SELECT * FROM messages WHERE ts < ? ORDER BY id").all(cutoff);
  if (!old.length) return { messages: 0, archive: null };
  const dir = join(DATA_DIR, "archive");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `messages-before-${localDate(new Date(cutoff))}.jsonl.gz`);
  const jsonl = old.map((r) => JSON.stringify(r)).join("\n") + "\n";
  writeFileSync(file, Bun.gzipSync(new TextEncoder().encode(jsonl)));
  db().query("DELETE FROM messages WHERE ts < ?").run(cutoff);
  db().query("DELETE FROM changes WHERE ts < ?").run(cutoff);
  db().query("DELETE FROM tasks WHERE state IN ('done','parked') AND updated_at < ?").run(cutoff);
  return { messages: old.length, archive: file };
}

// ---------- formatting for terminals and agent context ----------

export function ago(ts: number): string {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function fmtMessage(m: Message): string {
  const where = m.thread ? `#${m.channel} > thread ${m.thread}` : `#${m.channel}`;
  const tag = m.kind === "chat" ? "" : ` [${m.kind}${m.state ? `:${m.state}` : ""}]`;
  const replies = m.replies ? ` (${m.replies} replies)` : "";
  const lines = m.body.split(/\r?\n/);
  const head = `${m.id}  ${ago(m.ts)}  ${where}  ${m.author}${tag}${replies}`;
  return `${head}\n    ${lines.join("\n    ")}`;
}

export function fmtTask(t: Task): string {
  const owner = t.owner ? ` @${t.owner}` : "";
  const note = t.note ? `  (${t.note})` : "";
  return `T${t.id}  [${t.state}] #${t.lane}${owner}  ${t.title}${note}`;
}
