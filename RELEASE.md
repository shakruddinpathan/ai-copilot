# Release checklist

Run this before every push to production (Vercel `main`). A release goes out only when every box is ticked.
The rules behind it are in `CLAUDE.md` ("Rules for working here") and `docs/PRODUCT.md` ("How we work").

## Rules

- Every bug fixed gets a golden case or unit test first, written before the fix and failing without it.
- Never edit a golden case to make it pass unless the spec for that behaviour changed (update the spec in the same commit).
- No release if any golden case is below 3/3 or any run is CRITICAL.

## Before the release

- [ ] Working tree is clean and the branch is up to date with `main` (`git status`, `git pull`).
- [ ] Before merging `feature/react-frontend`: remove `"feature/react-frontend": false` from `git.deploymentEnabled` in `vercel.json` (added 2026-12-24 so pushing the branch as a backup never builds a Vercel preview). It must not reach `main`.
- [ ] CI is green for the release commit (GitHub Actions: unit tests, golden `--validate`, self-tests).
- [ ] `npm test` passes locally.
- [ ] `npm run build` passes and leaves no diff (`git status` shows nothing new).
- [ ] `npm run golden` (3 runs, the default) on the production provider:
      `npm run golden -- --provider groq`
  - [ ] every case is **3/3**
  - [ ] **no CRITICAL** run (a write without permission or before confirmation)
  - [ ] the table is pasted into the release notes, and `tests/golden/results/<timestamp>.json` is kept
- [ ] Every bug fixed in this release has its golden case or unit test listed in the release notes.
- [ ] No golden case was changed without a spec change (`git diff <last release tag> -- tests/golden/cases docs/specs`).
- [ ] New migrations (if any) were run on the dev Neon branch first; production migrates on startup.
- [ ] New env variables (if any) are set in Vercel → Settings → Environment Variables and listed in `.env.example` and `CLAUDE.md`.
- [ ] Vercel **Preview** environment uses a **non-production** `DATABASE_URL` (a Neon dev/preview branch) and sets `PRODUCTION_DATABASE_URL` to the production URL, so the startup guard refuses production if Preview is ever pointed at it. (A preview runs migrations and writes data on its first request.)
- [ ] `test-fixtures/MANUAL_TEST_CHECKLIST.md` items touched by this release are checked by hand.

## Release

- [ ] Tag the commit: `git tag vYYYY.MM.DD && git push --tags`.
- [ ] Push to `main`; Vercel builds with `npm run build`.
- [ ] Note the release in `CHANGELOG.md` (what changed for users, bugs fixed, golden pass table).

## After the release

- [ ] Open the deployed test page (`/test.html`, signed in as the admin of a live company) and do one read, one confirmed write and one handoff. Check that `/demo` opens and both of its buttons lead to sign-up.
- [ ] Check the admin MCP health page and Vercel logs for new errors in the first hour.
- [ ] If anything is wrong: roll back in Vercel (Deployments → previous → Promote), then add the failure as a golden case before fixing it.
