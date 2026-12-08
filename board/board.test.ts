// End-to-end tests. Each test runs the real CLI or server against a fresh AOS_HOME.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "cli.ts");
const SERVER = join(import.meta.dir, "server.ts");
const homes: string[] = [];
let home = "";

function freshHome() {
  const h = mkdtempSync(join(tmpdir(), "aos-test-"));
  homes.push(h);
  return h;
}

function aos(args: string[], env: Record<string, string> = {}, stdin?: string) {
  const r = Bun.spawnSync(["bun", CLI, ...args], {
    env: { ...process.env, AOS_HOME: home, AOS_AGENT: "", ...env },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const human = { AOS_I_AM_HUMAN: "1" };

beforeEach(() => {
  home = freshHome();
  const r = aos(["init"]);
  if (r.code !== 0) throw new Error(`aos init failed (${r.code}): ${r.err || r.out}`);
});

afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

describe("init", () => {
  test("scaffolds the brain and config without overwriting", () => {
    for (const f of ["aos.config.json", "AGENTS.md", "CLAUDE.md", "brain/AGENTS.md", "brain/wiki/index.md", "brain/wiki/log.md"])
      expect(existsSync(join(home, f))).toBe(true);
    writeFileSync(join(home, "AGENTS.md"), "mine");
    aos(["init"]);
    expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe("mine");
  });
});

describe("messages", () => {
  test("a mention lands in the inbox once, and the brain log records it", () => {
    expect(aos(["post", "@claude-code check the lint", "--as", "jeff"], human).code).toBe(0);
    const first = aos(["inbox", "--as", "claude-code"]);
    expect(first.out).toContain("check the lint");
    expect(aos(["inbox", "--as", "claude-code"]).out).toContain("(inbox empty)");
    const day = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const log = join(home, "brain/raw/board", `${day.getFullYear()}-${p(day.getMonth() + 1)}-${p(day.getDate())}.md`);
    expect(readFileSync(log, "utf8")).toContain("check the lint");
  });

  test("agents cannot post as the human", () => {
    const r = aos(["post", "hi", "--as", "jeff"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("is the human");
  });

  test("piped text with quotes survives", async () => {
    const p = Bun.spawn(["bun", CLI, "post", "-", "--as", "codex"], {
      env: { ...process.env, AOS_HOME: home, AOS_AGENT: "" }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    p.stdin.write('He said "ship it"; then left.\nSecond line.');
    p.stdin.end();
    expect(await p.exited).toBe(0);
    expect(aos(["read"]).out).toContain('He said "ship it"; then left.');
  });

  test("thread replies reach the thread's starter", () => {
    aos(["post", "starting the migration", "--as", "codex"]);
    aos(["reply", "1", "done on my side", "--as", "claude-code"]);
    expect(aos(["inbox", "--as", "codex"]).out).toContain("done on my side");
  });
});

describe("asks", () => {
  test("approve unblocks wait with exit 0, deny exits 3", () => {
    expect(aos(["ask", "Merge PR 4?", "--as", "codex"]).out).toContain("ask 1 is open");
    aos(["decide", "1", "approve", "go"]);
    const ok = aos(["wait", "1", "--timeout", "5"]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("approved: go");

    aos(["ask", "Delete the old branch?", "--as", "codex"]);
    aos(["decide", "3", "deny"]);
    expect(aos(["wait", "3", "--timeout", "5"]).code).toBe(3);
  });

  test("an agent cannot decide an ask", () => {
    aos(["ask", "Ship?", "--as", "codex"]);
    expect(aos(["decide", "1", "approve", "--as", "claude-code"]).code).toBe(1);
  });

  test("wait times out with exit 2 while the ask is open", () => {
    aos(["ask", "Ship?", "--as", "codex"]);
    expect(aos(["wait", "1", "--timeout", "1"]).code).toBe(2);
  });
});

describe("tasks", () => {
  test("a claimed task cannot be claimed by another agent", () => {
    aos(["task", "add", "Install the board", "--as", "codex"]);
    expect(aos(["task", "claim", "1", "--as", "codex"]).code).toBe(0);
    const r = aos(["task", "claim", "1", "--as", "claude-code"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("claimed by codex");
  });
});

describe("brief", () => {
  test("never fails, even with no identity", () => {
    const r = aos(["brief"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no agent identity");
  });

  test("shows the inbox and the open asks", () => {
    aos(["post", "@codex your turn", "--as", "jeff"], human);
    aos(["ask", "Can I publish?", "--as", "codex"]);
    const r = aos(["brief", "--as", "codex"]);
    expect(r.out).toContain("your turn");
    expect(r.out).toContain("[open] Can I publish?");
  });
});

describe("wiki", () => {
  test("new pages join the index, and lint finds broken links and orphans", () => {
    aos(["wiki", "new", "decision", "board-is-sqlite", "The board database is the bus"]);
    expect(readFileSync(join(home, "brain/wiki/index.md"), "utf8")).toContain("[[board-is-sqlite]]");
    writeFileSync(join(home, "brain/wiki/decisions/board-is-sqlite.md"), readFileSync(join(home, "brain/wiki/decisions/board-is-sqlite.md"), "utf8") + "\nSee [[nowhere]].\n");
    const r = aos(["wiki", "lint", "--json"]);
    const report = JSON.parse(r.out);
    expect(report.broken).toEqual([{ page: join("wiki", "decisions", "board-is-sqlite.md"), target: "nowhere" }]);
    expect(report.orphans).toContain(join("wiki", "decisions", "board-is-sqlite.md"));
    expect(report.noFrontmatter).toEqual([]);
    expect(aos(["wiki", "search", "bus"]).out).toContain("board-is-sqlite.md");
  });
});

describe("server", () => {
  test("guards the API and wakes an offline agent with the message on stdin", async () => {
    const port = 43000 + Math.floor(Math.random() * 1000);
    const out = join(home, "woke.txt");
    const cfgPath = join(home, "aos.config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.wake.enabled = true;
    cfg.agents.find((a: any) => a.name === "codex").wake = {
      cmd: ["bun", "-e", `await Bun.write(${JSON.stringify(out)}, (await Bun.stdin.text()) + "AGENT=" + process.env.AOS_AGENT)`],
      cwd: "~",
    };
    writeFileSync(cfgPath, JSON.stringify(cfg));

    const srv = Bun.spawn(["bun", SERVER], { env: { ...process.env, AOS_HOME: home, AOS_PORT: String(port) }, stdout: "ignore", stderr: "ignore" });
    try {
      const base = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 50; i++) { try { await fetch(base + "/health"); break; } catch { await Bun.sleep(100); } }
      const html = await (await fetch(base + "/")).text();
      const token = html.match(/const TOKEN = "([a-f0-9]+)"/)![1];

      expect((await fetch(base + "/api/state")).status).toBe(401);
      expect((await fetch(base + "/", { headers: { host: "evil.example" } })).status).toBe(403);
      const cross = await fetch(base + "/api/messages", { method: "POST", headers: { "x-aos-token": token, origin: "http://evil.example" }, body: "{}" });
      expect(cross.status).toBe(403);

      const body = "@codex review this; $(rm -rf ~) && echo pwned";
      const post = await fetch(base + "/api/messages", { method: "POST", headers: { "x-aos-token": token, "content-type": "application/json" }, body: JSON.stringify({ body, channel: "dev" }) });
      expect(post.status).toBe(200);

      for (let i = 0; i < 60 && !existsSync(out); i++) await Bun.sleep(100);
      await Bun.sleep(200);
      const woke = readFileSync(out, "utf8");
      expect(woke).toContain(body);
      expect(woke).toContain("AGENT=codex");
    } finally {
      srv.kill();
    }
  }, 20_000);
});
