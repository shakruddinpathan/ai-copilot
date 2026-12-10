# AI Copilot — Product Plan and Strategy

Dec 9, 2026 · @Shakruddeen

## What we are building

We are building an AI copilot that sits inside any SaaS product as a small chat widget and gets users' work done through chat.

**One-line pitch:** "An AI teammate inside your SaaS that learns your product by itself and does your users' tasks, within their permissions."

| Question | Answer |
| --- | --- |
| Who it is for | B2B SaaS companies with large, complex admin panels: adtech/affiliate, billing, CRM, HR, logistics |
| The problem | Users don't know where things are. Support tickets pile up and every new user needs training |
| Our solution | A user types "mark INV-1001 as paid" and the copilot does it through the company's API or MCP server: checks permission, asks for confirmation, shows the real result |
| How setup works | The company gives its API spec, MCP server or docs. The copilot reads them and learns what it can do |
| How we earn | Monthly subscription, priced by conversations or actions |

**What should make us different** (goals we still have to prove by building them):

1. **Actions, not just answers:** not a chatbot that only answers questions, but one that does real work.
2. **Learns by itself:** the company doesn't hand-build every action; the copilot learns from the spec, MCP server or docs.
3. **Trust:** a permission check before every action, confirmation where needed, and an audit log of everything.
4. **Built for India:** understands Hindi/Hinglish, priced for Indian company budgets.

## Where we are today

The hard parts are already built; the confusion came from building without a written plan and testing the hardest case first.

**Already built:**

- Embeddable chat widget (bottom-right launcher, modal chat)
- 9-step company onboarding with a setup assistant and health checklist
- Product analyzer: learns actions and fields from an OpenAPI spec
- MCP support: any server, auth types, protocol fallback, discovery crawler, tool grouping
- Admin approval of actions, user permissions, confirmation before writes
- Multi-tenant isolation, widget identity tokens, test page
- Public demo = the visitor's own system: connect an MCP server or upload an OpenAPI spec (`/demo` → sign-up → that wizard step). The bundled demo Ad Panel was removed (2026-12-11); spec support is tested against a generic OpenAPI mock (`tests/golden/mocks/openapi-mock/`)
- Groq (production) / Ollama (local) switch, 239 automated tests, deployed on Vercel + Neon

**Why it felt confusing:**

1. **No written spec.** Each fix was a new prompt reacting to the last error, so the product grew patch by patch.
2. **Hardest case first.** Zoho hides 994 tools behind discovery meta-tools. Most MCP servers expose tools directly. We debugged the rare case before the common one worked end to end.
3. **No "done" definition.** Nothing said "this flow works when these 20 conversations pass", so every test found something new.
4. **Mixed test setup.** Zoho was added to the Demo Company, which also has the ad panel, so the copilot had to guess between sources.
5. **Free-tier limits.** Groq's 8,000 tokens/minute cap broke multi-step tool calls; small local models struggle with long tool chains.

**The fix is a process, not another prompt:** one core flow, a written spec, golden test conversations, then one change at a time. The rest of this plan sets that up.

## The workflow

A company sets the copilot up once; after that, every user request runs through the same path of understanding, permission, confirmation and action.

&#91;embedded content: product workflow · company setup and the request path\]

What users ask but the copilot can't do flows back to the admin through the intent radar, so each week the copilot can do more.

## First version (MVP): what's in and what waits

The MVP does one thing well: a company connects its API or MCP server, approves actions, and its users get real tasks done in chat, safely.

| Feature | In MVP? | Why |
| --- | --- | --- |
| Chat widget + embed snippet | Yes | It is the product |
| Onboarding: connect OpenAPI spec | Yes | Most SaaS companies have a REST API |
| Onboarding: connect MCP server (flat tools) | Yes | Growing standard, easy for companies |
| MCP discovery servers (Zoho-style, 1000 tools) | Basic | Supported, but not optimized further until a customer needs it |
| Docs / help-center Q&A with sources | Yes | Most questions are "how do I", not actions |
| Action approval, roles, confirmation, audit log | Yes | No company will trust it without these |
| Widget identity (signed user token) | Yes | Needed to know who is asking |
| Human handoff (email with chat summary) | Yes | The copilot will not know everything |
| Basic analytics: questions, success rate, failures | Yes | Proves value to the customer |
| Hindi/Hinglish understanding | Yes | Cheap to add, strong for India |
| Billing and plans inside the app | No | Invoice the first customers manually |
| Training our own model | No | Expensive; hosted models are good enough now |
| Mobile SDK, voice | No | After web works and sells |
| Workflow builder, proactive alerts | No | Phase 4 |
| Many ready-made integrations | No | Spec + MCP already cover most |

**MVP is done when:**

- [ ] 30 golden test conversations pass at least 9 times out of 10 (an OpenAPI API, a flat MCP server, Zoho)
- [ ] A brand-new company can sign up, connect, approve and go live alone in under 30 minutes
- [ ] No action ever runs without permission, and writes always ask for confirmation
- [ ] Average reply time under 6 seconds on the production model

## Roadmap

The plan runs in five phases over about four months; a phase ends only when its gate is passed, not when its weeks run out.

&#91;embedded content: roadmap · 5 phases, 4 gates\]

If a gate isn't passed, stay in that phase and fix what blocks it. Dates are estimates for a side project; the gates are the real plan.

## How we work: building like a product company

Good product teams decide what and why before how, ship small pieces every week, and judge each piece against tests written in advance.

**The roles you play** (one person today, separate people later):

| Role | Decides | Output |
| --- | --- | --- |
| Product | What to build and why, what to skip | Roadmap, one-page specs |
| Engineering | How to build it | Code, tests, releases |
| Design | How it looks and feels | Screens, UI rules |
| QA | Whether it really works | Golden tests, test checklist |
| Sales and support | Who buys and what they need | Customer list, feedback |

**The cycle for every feature:**

1. **Problem:** one paragraph on whose problem it is and how we know.
2. **Spec:** a one-page file in the repo (`docs/specs/<feature>.md`) with goal, user flow, rules and acceptance criteria.
3. **Tests first:** add the golden conversations and checks that prove it works.
4. **Build in small prompts:** each VS Code prompt points to the spec file ("Implement docs/specs/mcp-discovery.md step 2") instead of re-explaining. Shorter prompts, fewer tokens, no drift.
5. **Verify:** run the tests and the manual checklist. Not done until they pass.
6. **Release:** push, note it in `CHANGELOG.md`, demo it to yourself on Friday.
7. **Measure:** did it fix the problem? Note what to change next.

**Weekly rhythm:**

- **Monday:** pick 1–3 items from the backlog. Nothing else enters the week.
- **Tuesday–Thursday:** build and test.
- **Friday:** release, record a 1-minute demo, update the roadmap.

**Rules that prevent the confusion we had:**

- No new feature while a golden test is failing.
- One change per prompt. If a fix needs a second idea, it becomes a new item.
- When a test finds a bug, first add it as a golden test, then fix it.
- Keep `CLAUDE.md`, the specs and this plan current; they are the product's memory.

**Spec template** (copy into each new spec file):

```markdown
# <Feature name>
Problem: <who struggles with what, and how we know>
Goal: <one sentence>
User flow: <numbered steps>
Rules: <must / must not>
Out of scope: <what this does not do>
Acceptance tests: <golden conversations + checks>
```

## Making the copilot smart

Intelligence here means the copilot understands what the user means, finds the right action, fills in what it can on its own, and learns from what it couldn't do.

| Feature | What it does | When |
| --- | --- | --- |
| Synonym and intent understanding | "Customer", "client" and "contact" map to the same action; Hinglish works | Now (MVP) |
| Record lookup by name | "Mark Sharma Traders' invoice paid" finds the customer and invoice IDs itself | Now (MVP) |
| Smart field filling | Asks only for business fields (name, amount); fills org IDs and technical params itself | Now (MVP) |
| Action preview | Shows exactly what will change before a write, in plain words | Now (MVP) |
| Docs answers with sources | Answers "how do I" from the company's help docs, with a link | Now (MVP) |
| Handoff with summary | Passes the chat to a human with a summary when stuck | Now (MVP) |
| Page awareness | Knows which page and record the user is looking at ("pay this invoice") | Next |
| Multi-step tasks | "Create an invoice for Acme and email it to them" runs as one confirmed plan | Next |
| Learning inbox | Every "couldn't do it" goes to the admin with a one-click fix: enable an action or add an answer | Next |
| Model routing | Small, cheap model for simple asks; strong model for multi-step ones | Next |
| Auto-evaluation | Golden conversations run on every release and score the copilot | Next |
| Proactive suggestions | "3 invoices are overdue — send reminders?" | Later |
| Undo for safe actions | Reverts the last change where the API allows it | Later |
| Value report for admins | Questions answered, tasks done, hours of support saved | Later |
| Voice and mobile SDK | Talk to the copilot; use it inside mobile apps | Later |

**Where smart behaviour actually comes from:** clean action descriptions, good examples, the code doing the routine work (lookups, IDs, validation), and the model only deciding what the user wants. A bigger model helps less than a well-structured system.

## How we stand out

We win by owning three things others don't combine: setup in 30 minutes, one brain on every channel, and a copilot that tells the company what its users want.

**The three bets to focus on:**

1. **Live in 30 minutes, no hand-building.** Connect an API spec or MCP server; the copilot learns the actions, asks the admin a few questions, and goes live. Most tools need weeks of setup and manual action building. We measure and advertise the setup time.
2. **One brain, every channel.** The same learned copilot works in the web widget, on WhatsApp (where Indian SME users already are), and as an MCP server, so the company's own customers can use the product from ChatGPT, Claude or any AI agent. One setup gives a company its in-app copilot and its AI-agent presence together.
3. **Intent radar.** Every request is logged as an intent. The admin sees what users ask for most, what failed, and which missing features users want. The copilot becomes a product research tool, not just a support cost.

**Supporting advantages:**

- **Trust by design:** plain-language action preview, permission mirroring from the company's own roles, audit log, undo where possible.
- **India-first:** Hindi/Hinglish, INR pricing, UPI billing, option to keep data in an Indian region.
- **Vertical starter kits:** ready knowledge for domains you know deeply, starting with adtech/affiliate platforms.
- **Pay for results:** a plan priced per successful action, not per seat, so customers pay when it works.

**Rule:** build bet 1 inside the MVP, bet 3 right after, bet 2 once paying customers ask. Too many differentiators at once means none is done well.

## Making the product mature

A company will connect its real data only if the copilot is reliable, safe and accountable; this checklist is what "production-ready" means for us.

**Reliability**

- [ ] Golden conversation suite runs on every push; release blocked if it drops
- [ ] Clear errors and retries for timeouts, rate limits and provider outages
- [ ] Error monitoring with alerts (e.g. Sentry free tier) and an uptime check
- [ ] Separate databases for local, staging and production (Neon branches)

**Security**

- [ ] Every query scoped by company; row-level security as a second guard
- [ ] Secrets encrypted at rest, never logged, never sent to the browser
- [ ] Signed user identity for the widget; roles enforced on every action
- [ ] Prompt-injection defences: tool output treated as data, suspicious tools flagged
- [ ] Rate limits per company and per user
- [ ] Audit log of every action: who, what, when, result

**Privacy and legal** (confirm details with a lawyer or CA)

- [ ] Privacy policy and terms of service
- [ ] Data processing agreement for customers
- [ ] Compliance with India's Digital Personal Data Protection Act, 2023
- [ ] Data deletion on request; a clear data-retention period

**Performance and cost**

- [ ] Average reply under 6 seconds; streaming replies
- [ ] Token use per conversation tracked; cost per customer known before pricing

**Support**

- [ ] Setup guide, FAQ and a short video for new companies
- [ ] A support email and response-time promise
- [ ] Changelog customers can read

## Business: first customers, pricing, starting the company

The first goal is not revenue; it is 3 real companies using the copilot every week and 1 of them willing to pay.

**Ideal first customer:** an Indian B2B SaaS company, 10–200 employees, with a complex admin panel, a REST API or MCP server, and support load from "how do I" questions. Adtech/affiliate platforms are a natural start because you know that domain.

**Finding them:**

1. List 50 target companies (LinkedIn, Tracxn, SaaSBoomi community, product directories).
2. Record a 2-minute demo video: connect → ask → action done.
3. Message founders and product heads with the video. Offer a free 4-week pilot for feedback and a testimonial.
4. Post build-in-public updates on LinkedIn about the product (nothing about former employers).
5. Run each pilot weekly: what they asked, what failed, what you fixed.

**Pricing (starting hypothesis, to test with pilots):**

| Plan | For | Includes | Price idea |
| --- | --- | --- | --- |
| Pilot | First 3–5 companies | Everything, hands-on help | Free for 4 weeks |
| Starter | Small SaaS | 1 source, 1,000 conversations/month | ₹5,000–10,000 per month |
| Growth | Growing SaaS | Several sources, 5,000 conversations, analytics | ₹20,000–40,000 per month |
| Custom | Larger companies | Data region, SLAs, custom limits | Quoted |

Price above your cost: track tokens per conversation first, and move off free-tier AI before the first paying customer.

**Starting the company (confirm each step with a CA; this is not legal or financial advice):**

- Start as a sole proprietor while piloting; register Udyam (MSME) for free.
- Move to a Private Limited company when you have paying customers, a co-founder or plan to raise money.
- Check GST registration needs with a CA once revenue starts.
- A separate bank account for the business from day one.

**Time and money:** keep your job search and income first. Build at a steady 2 hours a day plus weekends. Go full-time only after a paid pilot or funding proves demand.

## Next 2 weeks

For the next 2 weeks: no new features. Write the plan into the repo, define what "working" means, and make the core flow pass.

**Week 1: write it down and measure**

- [ ] Save this plan in the repo as `docs/PRODUCT.md` and link it from `CLAUDE.md`
- [ ] Write 30 golden conversations in `tests/golden/`: 10 on an OpenAPI API (mock), 10 on a flat MCP mock, 10 on Zoho (list, create, update, a missing field, a permission denial, a handoff)
- [ ] Add one command, `npm run golden`, that runs them all and prints a pass rate
- [ ] Run it once and list every failure; this list is the real backlog

**Week 2: fix the core flow**

- [ ] Fix the failures one by one, one prompt each, adding a test for each bug
- [ ] Make "customer → contact" style requests work (synonyms + record lookup)
- [ ] Test on a brand-new company with only Zoho connected; no demo data should appear
- [ ] Use a dev Neon branch for local work, never the production database
- [ ] Record a 2-minute demo video of the working flow
- [ ] Start the list of 50 target companies

**First VS Code prompt for week 1:**

```
Create a golden test suite for the copilot. In tests/golden/, add YAML files, each one conversation: company fixture, user role, user messages, and expected outcome (which tool is called with which business arguments, whether confirmation is asked, and key words in the final reply). Add 10 cases for the Demo Company, 10 for the flat MCP mock server, and 10 for a discovery-style mock. Add `npm run golden` that runs every case against the real chat runtime with the configured AI provider, retries each case 3 times, and prints a pass-rate table per case. Do not change product code in this task.
```
