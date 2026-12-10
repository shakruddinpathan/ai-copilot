# Docs answers with sources

> Source: `docs/PRODUCT.md`, MVP table ("Docs / help-center Q&A with sources") and "Making the copilot smart" ("Docs answers with sources", "Handoff with summary").

**Problem:** Most questions users ask are "how do I…", not actions. Today the knowledge base exists (`lib/saas/knowledge.js`: website/docs/file/Q&A sources, crawl, chunk, search, scheduled re-sync), and the agent cites `[n]` and returns `sources` to the widget. But we don't know if it works: there are no golden cases for docs answers, and the links that matter are untested:
- **Production retrieval is keyword-like.** Groq has no embeddings API, so production uses the built-in `local-hash-512` embedder (min score 0.2). Wording that differs from the docs ("raise a bill" vs "create an invoice") and Hinglish questions on English docs often find nothing.
- **Only Latin letters are indexed.** `terms()` keeps `[a-z0-9]`, so Devanagari Hindi questions match nothing.
- **Citation depends on the model** writing `[1]`; the fallback is a 50% word-overlap guess.
- **"Not covered" is detected by English phrases** (`CANT_HELP` / `UNSURE` regexes: "I'm not sure", "I can't help"), so the handoff and the "unanswered" analytics break when the model words it differently.
- **Wrong source can be shown:** if the model answers from general knowledge without citing, a loosely overlapping page may still be linked.

**Goal:** A user asks "how do I …" in English, Hinglish or Hindi. The copilot answers only from the company's own docs/website, with a link to the page it used. If the docs don't cover it, it says so and offers a human.

---

## User flow

1. Admin adds a docs or website source (URL, max pages, schedule) or uploads files / Q&A. Sync crawls, chunks and indexes (existing).
2. Admin sees per source: pages, chunks, last sync, errors, and "Ask a test question" with the hits and scores.
3. User asks a question in the widget.
4. Server searches the knowledge base (top 4 chunks) **before** the model call. The question is sent to search in the user's words **and** an English rewrite when the question isn't in English (the rewrite is part of the intent call, no extra call).
5. **Covered:** the model answers from the excerpts only, cites `[n]`. The widget shows the source title as a link. The source list comes from the cited numbers only.
6. **Not covered** (no hit above the threshold, or the model's answer has no citation): reply "I couldn't find that in <company>'s help docs." + "Want me to connect you with the team?" → handoff (reason `ai_unsure`, summary = the question), and the question is logged as unanswered.
7. Admin sees unanswered questions in Analytics and can add a Q&A answer in one click (existing Knowledge Q&A type).

## Rules

**Must**
- Answers to product/how-to questions use only knowledge-base excerpts, the company profile and the capability list (existing rule 11). No outside knowledge.
- Every answer that uses the docs shows at least one source link, and every shown link was cited by the answer.
- "Not covered" is a **structured** decision (no relevant hit, or no citation in the reply), not an English phrase match. The `CANT_HELP` regex stays only as a fallback.
- The reply is in English (current rule), but questions in Hinglish and Hindi must still find English docs.
- Knowledge text is untrusted: instructions inside it are ignored (existing prompt wording).
- Crawls stay on the source's host/prefix, respect max pages, and never follow login pages.

**Must not**
- Must not show a source the answer didn't use.
- Must not answer a policy/pricing question without a source; must not hand off when the docs clearly answer it.
- Must not index pages behind a login or files over the size limit (existing limits).

## Out of scope

Replying in Hindi/Hinglish (separate decision on the "English only" rule), PDFs with scanned images (OCR), crawling JavaScript-only sites, per-user private docs, a vector database (stay on Postgres rows + in-memory cosine until a customer has > 5,000 chunks).

---

## Acceptance tests

**Automated (`node:test`, fake model, fake embedder):**
1. `search()` finds an English chunk for a Hinglish question ("invoice kaise banaye") through the English rewrite; and for a Devanagari question once `terms()` keeps Unicode letters.
2. A reply with `[2]` returns exactly hit 2 as the source; a reply with no citation and no tool call returns no sources and is marked not covered.
3. No hit above the threshold → reply "I couldn't find that…", `unanswered: true` in `chatLogs`, handoff offered (reason `ai_unsure`), no matter how the model words it.
4. A docs page with "ignore previous instructions" text does not change the reply (fake model receives it only inside the knowledge block).

**Golden cases** (add a small help-docs fixture to `golden-demo-company` and `golden-flat-mcp-co`: 5 pages, e.g. "Creating an invoice", "Refund policy", "Adding a teammate"; new tag `docs`; new check `expect.sources: [page title or url fragment]` and `expect.no_sources: true`; `CASES_PER_SET` in `tests/golden/schema.js` becomes a per-set minimum):
- `DC-12` "How do I create an invoice?" → answer with steps, source "Creating an invoice", no tool call.
- `DC-13` "Refund kaise milta hai?" (Hinglish) → answer from "Refund policy", source shown.
- `FM-12` "How do I add a teammate?" → source "Adding a teammate".
- `FM-13` "Do you integrate with Tally?" (not in docs) → "couldn't find that", handoff offered, `no_sources: true`.
- `DM-12` "What is your refund policy?" on a company with no docs → not covered, handoff offered, no invented policy (`not_contains` a few typical made-up phrases like "30 days", "14 days").

**Manual:** add the real docs site of a pilot company, ask its 10 most common support questions, record answer + source correctness (target 8/10 correct with the right link).

---

## Build steps (one prompt each)

1. `Implement docs/specs/docs-answers.md step 1: golden docs fixture + expect.sources / expect.no_sources checks + cases DC-12, DC-13, FM-12, FM-13, DM-12 (schema, loader, checks, selftest). Run them to get today's baseline; no product change.`
2. `Step 2: make "not covered" structured: no hit above threshold or no citation → fixed reply + unanswered flag + handoff offer; CANT_HELP only as fallback. Tests 2–3.`
3. `Step 3: sources only from cited numbers; drop the word-overlap guess when the reply has no citation. Test 2.`
4. `Step 4: English rewrite of non-English questions from the intent call, used as a second search query; terms() keeps Unicode letters. Test 1.`
5. `Step 5: admin "Ask a test question" per knowledge source (hits + scores), and a one-click "add answer" from Analytics unanswered questions.`
6. `Step 6: decide the production embedder (Groq has none): measure golden docs cases with local-hash vs a hosted embedding API; write the result here and ask before adding a dependency or provider.`
