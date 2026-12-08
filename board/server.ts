#!/usr/bin/env bun
// Side panel server. Serves the chat UI, streams board changes over SSE,
// takes the human's posts and decisions, and optionally wakes offline agents.
// Agents never need this process. They talk to the database through `aos`.

import { mkdirSync, readFileSync, createWriteStream } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  DATA_DIR, HOME, loadConfig, agentSpec,
  postMessage, getMessage, threadOf, recentMessages, decideAsk, openAsks,
  addTask, updateTask, listTasks, getTask,
  presence, presenceOf, touch, changesSince, maxChangeId, prune,
  type Message,
} from "./lib.ts";

const cfg = loadConfig();
const PORT = Number(process.env.AOS_PORT || cfg.port);
const TOKEN = crypto.randomUUID().replace(/-/g, "");
const UI_DIR = join(import.meta.dir, "ui");
const ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);

// ---------- SSE fan-out ----------

const clients = new Set<(chunk: string) => void>();
function broadcast(event: unknown) {
  const chunk = `data: ${JSON.stringify(event)}\n\n`;
  for (const send of clients) send(chunk);
}

let lastChange = maxChangeId();
setInterval(() => {
  const cs = changesSince(lastChange);
  if (!cs.length) return;
  lastChange = cs[cs.length - 1].id;
  const seen = new Set<string>();
  for (const c of cs) {
    const key = c.kind + ":" + c.ref;
    if (seen.has(key) && c.kind !== "message") continue;
    seen.add(key);
    if (c.kind === "message" || c.kind === "message_update") {
      const m = getMessage(Number(c.ref));
      if (!m) continue;
      broadcast({ type: c.kind, message: m });
      if (c.kind === "message") maybeWake(m);
    } else if (c.kind === "task") {
      const t = getTask(Number(c.ref));
      if (t) broadcast({ type: "task", task: t });
    } else if (c.kind === "presence") {
      const p = presenceOf(c.ref);
      if (p) broadcast({ type: "presence", presence: p });
    }
  }
}, 600);

// Keep-alive so proxies and the browser do not drop idle streams.
setInterval(() => { for (const send of clients) send(": ping\n\n"); }, 20_000);

// Human presence: the panel being open counts as the human being live.
setInterval(() => { if (clients.size) touch(cfg.human); }, 60_000);

// Daily retention sweep.
setInterval(() => { try { prune(cfg.retentionDays); } catch {} }, 6 * 3600_000);

// ---------- wake runner ----------
// When the human mentions an offline agent that has a wake command, run it once.
// The prompt goes in on stdin, never into argv, so message text cannot become shell syntax.

const running = new Map<string, number>(); // agent -> pid

function maybeWake(m: Message) {
  if (!cfg.wake.enabled) return;
  if (m.author !== cfg.human && !cfg.wake.allowAgentTriggered) return;
  if (m.kind === "system") return;
  const targets = m.mentions.filter((n) => n !== "all");
  for (const name of targets) {
    const spec = agentSpec(cfg, name);
    if (!spec?.wake?.cmd?.length) continue;
    if (running.has(name)) continue;
    const p = presenceOf(name);
    if (p && (p.live_until > Date.now() || Date.now() - p.last_seen < 120_000)) continue; // it will see the message
    if (running.size >= cfg.wake.maxConcurrent) {
      postMessage({ author: "system", channel: m.channel, kind: "system", body: `Did not wake ${name}: ${running.size} wake runs already going.` });
      continue;
    }
    wake(name, spec.wake.cmd, spec.wake.cwd ?? HOME, m);
  }
}

// Config paths may use ~, %VAR% (Windows) or $VAR. Expand them before spawning.
function expandPath(p: string): string {
  return p
    .replace(/^~(?=$|[\\/])/, homedir())
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (all, v) => process.env[v] ?? all)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, v) => process.env[v] ?? all);
}

function wake(name: string, cmd: string[], rawCwd: string, m: Message) {
  const cwd = expandPath(rawCwd);
  const dir = join(DATA_DIR, "wake");
  mkdirSync(dir, { recursive: true });
  const logPath = join(dir, `${name}-${Date.now()}.log`);
  const prompt =
    `You were woken by the Agentic OS board because ${m.author} messaged you (message ${m.id} in #${m.channel}).\n` +
    `Run \`aos brief --as ${name}\` first. Then handle your inbox inside the autonomy ladder.\n` +
    `Post a status when you start and a handoff when you finish.\n\nMessage:\n${m.body}\n`;
  try {
    const proc = Bun.spawn(cmd, {
      cwd,
      env: { ...process.env, AOS_AGENT: name, AOS_HOME: HOME },
      stdin: new Blob([prompt]),
      stdout: "pipe",
      stderr: "pipe",
    });
    running.set(name, proc.pid);
    const out = createWriteStream(logPath);
    (async () => { for await (const c of proc.stdout) out.write(c); })();
    (async () => { for await (const c of proc.stderr) out.write(c); })();
    postMessage({ author: "system", channel: m.channel, kind: "system", thread: m.id, body: `Woke ${name} (pid ${proc.pid}). Log: ${logPath}` });
    proc.exited.then((code) => {
      running.delete(name);
      out.end();
      postMessage({ author: "system", channel: m.channel, kind: "system", thread: m.id, body: `${name} wake run exited with code ${code}.` });
    });
  } catch (e: any) {
    running.delete(name);
    postMessage({ author: "system", channel: m.channel, kind: "system", body: `Could not wake ${name}: ${e?.message ?? e}` });
  }
}

// ---------- HTTP ----------

const json = (x: unknown, status = 200) =>
  new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function guard(req: Request, url: URL): Response | null {
  // DNS rebinding: refuse any Host that is not this machine.
  const host = req.headers.get("host") ?? "";
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) return new Response("forbidden host", { status: 403 });
  // Other web pages on this machine: refuse cross-origin requests.
  const origin = req.headers.get("origin");
  if (origin && !ORIGINS.has(origin)) return new Response("forbidden origin", { status: 403 });
  if (url.pathname.startsWith("/api/")) {
    const tok = req.headers.get("x-aos-token") ?? url.searchParams.get("token");
    if (tok !== TOKEN) return new Response("bad token", { status: 401 });
  }
  return null;
}

function state() {
  const agents = [cfg.human, ...cfg.agents.map((a) => a.name)];
  return {
    human: cfg.human,
    channels: cfg.channels,
    agents: cfg.agents.map(({ wake, ...a }) => ({ ...a, wakeable: !!wake })),
    names: agents,
    presence: presence(),
    messages: recentMessages({ limit: 400 }),
    asks: openAsks(),
    tasks: listTasks({ states: ["open", "claimed", "done", "parked"] }).filter((t) => t.state !== "done" || Date.now() - t.updated_at < 3 * 86400_000),
    quickActions: cfg.quickActions,
    now: Date.now(),
  };
}

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const bad = guard(req, url);
    if (bad) return bad;
    const p = url.pathname;

    try {
      if (req.method === "GET" && p === "/health") return new Response("ok");

      if (req.method === "GET" && (p === "/" || p === "/index.html")) {
        const html = readFileSync(join(UI_DIR, "index.html"), "utf8").replace("__AOS_TOKEN__", TOKEN);
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      if (req.method === "GET" && p === "/manifest.webmanifest")
        return new Response(readFileSync(join(UI_DIR, "manifest.webmanifest")), { headers: { "content-type": "application/manifest+json" } });
      const font = p.match(/^\/fonts\/([a-z0-9-]+\.woff2)$/);
      if (req.method === "GET" && font)
        return new Response(readFileSync(join(UI_DIR, "fonts", font[1])), { headers: { "content-type": "font/woff2", "cache-control": "max-age=31536000" } });
      if (req.method === "GET" && p === "/icon.svg")
        return new Response(readFileSync(join(UI_DIR, "icon.svg")), { headers: { "content-type": "image/svg+xml" } });

      if (req.method === "GET" && p === "/api/state") return json(state());

      if (req.method === "GET" && p === "/api/events") {
        const stream = new ReadableStream({
          start(ctrl) {
            const send = (chunk: string) => { try { ctrl.enqueue(chunk); } catch {} };
            send(": connected\n\n");
            clients.add(send);
            touch(cfg.human);
            req.signal.addEventListener("abort", () => clients.delete(send));
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
      }

      if (req.method === "GET" && p.startsWith("/api/thread/")) return json(threadOf(Number(p.split("/").pop())));

      if (req.method === "POST" && p === "/api/messages") {
        const b = await req.json();
        const m = postMessage({
          author: cfg.human,
          body: String(b.body ?? ""),
          channel: b.channel,
          thread: b.thread ? Number(b.thread) : null,
          kind: b.kind ?? "chat",
        });
        return json(m);
      }

      const decide = p.match(/^\/api\/asks\/(\d+)\/decide$/);
      if (req.method === "POST" && decide) {
        const b = await req.json();
        const verdict = ["approved", "denied", "answered"].includes(b.decision) ? b.decision : null;
        if (!verdict) return json({ error: "decision must be approved, denied or answered" }, 400);
        return json(decideAsk(Number(decide[1]), verdict, cfg.human, b.answer ? String(b.answer) : undefined));
      }

      if (req.method === "POST" && p === "/api/tasks") {
        const b = await req.json();
        return json(addTask(String(b.title ?? ""), String(b.lane ?? "general"), cfg.human));
      }
      const tm = p.match(/^\/api\/tasks\/(\d+)$/);
      if (req.method === "POST" && tm) {
        const b = await req.json();
        const patch: any = {};
        for (const k of ["state", "owner", "note", "title", "lane"]) if (k in b) patch[k] = b[k];
        return json(updateTask(Number(tm[1]), patch));
      }

      return new Response("not found", { status: 404 });
    } catch (e: any) {
      return json({ error: e?.message ?? String(e) }, 400);
    }
  },
});

console.log(`Agentic OS board on http://localhost:${server.port}  (home: ${HOME})`);
console.log(`Open the side panel with: aos panel`);
if (cfg.wake.enabled) console.log(`Wake runner on. Agents with a wake command: ${cfg.agents.filter((a) => a.wake).map((a) => a.name).join(", ") || "none"}`);
