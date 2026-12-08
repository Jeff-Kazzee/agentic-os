# Brain schema

This file tells agents how the brain is organised and how to maintain it. Jeff and the agents revise it together. When a convention changes, change it here first.

The pattern is Karpathy's LLM Wiki: sources go in once, an agent compiles them into linked pages, and every useful answer gets filed back. Knowledge accumulates instead of being re-derived each session.

## Layout

```
brain/
  AGENTS.md        this file
  raw/             source material. Append-only. Agents read it and never edit it.
    inbox/         drop zone for new sources (clips, transcripts, exports, notes)
    board/         daily board logs, written automatically by aos
  wiki/            agent-maintained pages. Jeff reads these.
    index.md       catalog of every page, one line each, grouped by type
    log.md         append-only record of ingests, filed answers, lint passes, decisions
    overview.md    the current big picture: what Jeff is doing and why
    entities/      products, tools, companies, platforms
    concepts/      ideas, techniques, patterns
    projects/      one page per project: state, decisions, open questions
    people/        relationship context, not dossiers
    decisions/     one page per decision that should not be re-litigated
    sources/       one summary page per ingested source
  outputs/         deliverables built from the wiki: decks, posts, pages, reports
```

## Page format

Every wiki page starts with frontmatter:

```
---
title: Human readable title
type: entity | concept | project | person | decision | source
created: YYYY-MM-DD
updated: YYYY-MM-DD
sources: [raw/inbox/2026-12-08-chase-agentic-os.md]
---
```

- File names are lowercase slugs. Links use `[[slug]]` so Obsidian resolves them.
- Every claim that came from a source names it, either in `sources:` or inline as `(source: [[source-slug]])`.
- When a new source contradicts a page, keep both claims, date them, and add a line that starts with `Conflict:`. Jeff decides.
- Bump `updated:` on every edit.
- Prefer editing an existing page over creating a near-duplicate. Search first.

`aos wiki new <type> <slug> <title>` creates a page with this frontmatter and adds it to the index.

## Operations

### Ingest

Trigger: a file lands in `raw/inbox/`, or Jeff says "ingest X".

1. Read the source in full.
2. Tell Jeff the three to five takeaways that matter to his work, if he is present. If he is not, continue.
3. Create `wiki/sources/<slug>.md`: summary, key claims, which pages you updated, path to the raw file.
4. Update or create the entity, concept, project, and people pages the source touches. A typical source touches 5 to 15 pages.
5. Add new pages to `index.md`. Update `overview.md` if the big picture moved.
6. `aos wiki log ingest "<source title>"`.

One source at a time unless Jeff asks for a batch.

### Query

1. Read `wiki/index.md`. Then run `aos wiki search <terms>`. If GBrain is installed, `gbrain query "<question>"` as well.
2. Open the pages that look relevant. Follow their links one hop.
3. Answer with citations to the pages you used.
4. If the answer took real synthesis and will be useful again, file it back as a page and log it: `aos wiki log query "<question>"`.

### Decision record

When Jeff settles something on the board or in a session, write `wiki/decisions/<slug>.md` with context, the decision, consequences, and a link to the board message (`raw/board/<date>.md`, message id). Link it from the project page. Log it.

### Lint

Run weekly or when asked.

1. `aos wiki lint` for the mechanical checks: broken links, orphans, pages missing from the index, missing frontmatter, stale pages.
2. Fix those directly.
3. Then read for the judgment checks: contradictions, claims superseded by newer sources, concepts mentioned on three or more pages without a page of their own, gaps a web search could fill.
4. Post the judgment items to the board in #brain as one message. Do not resolve contradictions on your own.
5. `aos wiki log lint "<one line summary>"`.

## Boundaries

- The brain is private. Nothing in it goes public without an approved ask.
- `raw/` is never edited or deleted by an agent.
- Health, money, and family details are filed only when Jeff states them, and only on pages about him.
- Git: `brain/` is its own repo. Commit after an ingest or lint with a message that names the operation.
