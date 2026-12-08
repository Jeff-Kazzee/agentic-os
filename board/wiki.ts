// Deterministic helpers for the brain's wiki (Karpathy's LLM Wiki layout).
// The agent does the thinking. These helpers do the bookkeeping it is bad at:
// finding pages, appending the log, creating pages with frontmatter, and checking links.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { BRAIN_DIR, localDate } from "./lib.ts";

export const WIKI_DIR = join(BRAIN_DIR, "wiki");
const SPECIAL = new Set(["index", "log", "overview"]);

export const TYPES: Record<string, string> = {
  entity: "entities",
  concept: "concepts",
  project: "projects",
  person: "people",
  decision: "decisions",
  source: "sources",
};

const INDEX_SECTIONS: Record<string, string> = {
  entity: "Entities",
  concept: "Concepts",
  project: "Projects",
  person: "People",
  decision: "Decisions",
  source: "Sources",
};

export function pages(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".")) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".md")) out.push(p);
    }
  };
  walk(WIKI_DIR);
  return out;
}

function slugOf(path: string) {
  return basename(path, ".md").toLowerCase();
}

function titleOf(text: string, path: string) {
  const fm = text.match(/^---[\s\S]*?\ntitle:\s*(.+)\n[\s\S]*?---/);
  if (fm) return fm[1].trim().replace(/^["']|["']$/g, "");
  const h = text.match(/^#\s+(.+)$/m);
  return h ? h[1].trim() : basename(path, ".md");
}

// ---------- search ----------

export type Hit = { path: string; title: string; score: number; line: string };

export function search(query: string, limit = 7): Hit[] {
  const terms = query.toLowerCase().split(/\s+/).filter((t) => t.length > 1);
  if (!terms.length) return [];
  const hits: Hit[] = [];
  for (const p of pages()) {
    if (slugOf(p) === "index" || slugOf(p) === "log") continue; // catalogs, not content
    const text = readFileSync(p, "utf8");
    const lower = text.toLowerCase();
    const title = titleOf(text, p);
    const tl = (title + " " + slugOf(p)).toLowerCase();
    let score = 0;
    let matched = 0;
    for (const t of terms) {
      const inTitle = tl.includes(t) ? 5 : 0;
      const count = lower.split(t).length - 1;
      if (inTitle || count) matched++;
      score += inTitle + Math.min(count, 10);
    }
    if (!matched) continue;
    score *= matched / terms.length; // pages that match every term float up
    const bodyText = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
    const line = bodyText.split(/\r?\n/).find((l) => terms.some((t) => l.toLowerCase().includes(t))) ?? title;
    hits.push({ path: relative(BRAIN_DIR, p), title, score, line: line.trim().slice(0, 160) });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

// ---------- log ----------

export function log(op: string, title: string, note?: string) {
  const file = join(WIKI_DIR, "log.md");
  if (!existsSync(file)) writeFileSync(file, "# Log\n\nAppend-only. One entry per ingest, query filed back, lint pass, or decision.\n\n");
  const entry = `## [${localDate()}] ${op} | ${title}\n${note ? note.trim() + "\n" : ""}\n`;
  appendFileSync(file, entry);
  return entry;
}

export function recentLog(n = 5): string[] {
  const file = join(WIKI_DIR, "log.md");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.startsWith("## [")).slice(-n);
}

// ---------- new page ----------

export function newPage(type: string, slug: string, title: string): string {
  const folder = TYPES[type];
  if (!folder) throw new Error(`type must be one of: ${Object.keys(TYPES).join(", ")}`);
  const clean = slug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
  const dir = join(WIKI_DIR, folder);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${clean}.md`);
  if (existsSync(file)) throw new Error(`exists: ${relative(BRAIN_DIR, file)}`);
  const today = localDate();
  const body =
    type === "decision"
      ? "## Context\n\n## Decision\n\n## Consequences\n\n## Sources\n"
      : type === "source"
        ? "## Summary\n\n## Key claims\n\n## Pages updated\n\n## Raw file\n"
        : type === "project"
          ? "## What it is\n\n## Current state\n\n## Decisions\n\n## Open questions\n\n## Sources\n"
          : "## Summary\n\n## Details\n\n## Related\n\n## Sources\n";
  writeFileSync(
    file,
    `---\ntitle: ${title}\ntype: ${type}\ncreated: ${today}\nupdated: ${today}\nsources: []\n---\n\n# ${title}\n\n${body}`,
  );
  addToIndex(type, clean, title);
  return relative(BRAIN_DIR, file);
}

function addToIndex(type: string, slug: string, title: string) {
  const file = join(WIKI_DIR, "index.md");
  const section = `## ${INDEX_SECTIONS[type]}`;
  const line = `- [[${slug}]] - ${title}`;
  let text = existsSync(file) ? readFileSync(file, "utf8") : "# Index\n";
  if (text.includes(`[[${slug}]]`)) return;
  if (!text.includes(section)) text = text.trimEnd() + `\n\n${section}\n`;
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim() === section);
  let end = at + 1;
  while (end < lines.length && !lines[end].startsWith("## ")) end++;
  while (end > at + 1 && lines[end - 1].trim() === "") end--;
  lines.splice(end, 0, line);
  writeFileSync(file, lines.join("\n").trimEnd() + "\n");
}

// ---------- lint ----------

export type LintReport = {
  pages: number;
  broken: { page: string; target: string }[];
  orphans: string[];
  notInIndex: string[];
  noFrontmatter: string[];
  stale: string[];
};

export function lint(staleDays = 120): LintReport {
  const all = pages();
  const bySlug = new Map(all.map((p) => [slugOf(p), p]));
  const inbound = new Map<string, number>();
  const broken: LintReport["broken"] = [];
  const noFrontmatter: string[] = [];
  const stale: string[] = [];
  const indexText = existsSync(join(WIKI_DIR, "index.md")) ? readFileSync(join(WIKI_DIR, "index.md"), "utf8").toLowerCase() : "";
  const cutoff = Date.now() - staleDays * 86400_000;

  for (const p of all) {
    const text = readFileSync(p, "utf8");
    const slug = slugOf(p);
    if (!SPECIAL.has(slug) && !/^---\n(?:[\s\S]*?\n)?title:/.test(text.replace(/\r\n/g, "\n"))) noFrontmatter.push(relative(BRAIN_DIR, p));
    const upd = text.match(/\nupdated:\s*(\d{4}-\d{2}-\d{2})/);
    if (upd && new Date(upd[1]).getTime() < cutoff) stale.push(relative(BRAIN_DIR, p));
    for (const m of text.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) {
      const target = basename(m[1].trim()).toLowerCase().replace(/\.md$/, "");
      if (target === slug) continue;
      if (!bySlug.has(target)) broken.push({ page: relative(BRAIN_DIR, p), target });
      // Links from index.md and log.md do not count: an orphan is a page no other page points to.
      else if (slug !== "index" && slug !== "log") inbound.set(target, (inbound.get(target) ?? 0) + 1);
    }
  }
  const content = all.filter((p) => !SPECIAL.has(slugOf(p)));
  return {
    pages: all.length,
    broken,
    orphans: content.filter((p) => !inbound.get(slugOf(p))).map((p) => relative(BRAIN_DIR, p)),
    notInIndex: content.filter((p) => !indexText.includes(`[[${slugOf(p)}]]`)).map((p) => relative(BRAIN_DIR, p)),
    noFrontmatter,
    stale,
  };
}
