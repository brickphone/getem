# AGENTS.md

Durable rules for anyone, human or AI, working in this repo. No task status, checkpoints or review notes here.

## Goal

We find fake online shops that copy real brands and get them taken down. The user enters a store's URL and the finder returns candidates to review. The case is one fake shop, identified by its domain. A Meta ad is only one possible clue that leads to a shop, and removing ads is not our service. The code is a throwaway CLI scanner that produces CSVs and evidence for manual review. Prefer the simplest code that answers the question correctly.

Read `docs/spec.md` for the spec and `docs/tasks.md` for what is open, paused or superseded before you start. Older code built around ads does not override the spec.

## Scope

- Standalone fake shops only. Marketplace listings and ad removal are out. Keep the App Store code, but don't extend it.
- Do not build a database, web server, UI, report page, lead capture, plugin system, Docker setup, ML or crawler.
- Add no abstraction or dependency that the current task doesn't need.
- Do only the task you were given. Report other problems instead of fixing them.
- If a spec is unclear or conflicts with this file, stop and ask.

## Security and passive scanning

- The Meta token lives only in `.env`. It never goes into CSVs, reports, logs, screenshots, tests, cached files or git.
- Meta snapshot and paging URLs contain the token. Strip it before caching, and never output snapshot URLs. Use `https://www.facebook.com/ads/library/?id=<AD_ID>` for manual review.
- Never load a Meta page with Playwright or any other automation. Use the official API only.
- Suspected fake sites get one normal page load per hostname: no retries, clicks, forms, carts, logins, crawling or downloads.
- No proxies, no APK/IPA downloads, and no bypassing logins, CAPTCHAs or blocks.
- Never email, report or file anything with a third party. Mattis files by hand, and never files a copyright or trademark report without the brand's signed authorization.
- All logging goes through `src/shared/logger.ts`, which redacts secrets.

## Data rules

- `src/shared/schema.ts` is the single source of truth for data shapes. Don't rename, add or drop fields without approval.
- The main number is the share of brands with at least one confirmed fake shop. Ad counts and ad reach are optional detail, never the success number.
- If ad reach is shown for Sweden, use `se_reach`, never `eu_total_reach`. `se_reach` is a count of accounts, not a percentage.
- Unknown is not zero. Leave missing values blank, and mark failed or incomplete brands as incomplete, never as "no fakes".
- A caption showing an official domain never proves that an ad is official, because captions can be spoofed.
- Reports contain only findings Mattis has marked `confirmed`. Code never sets a verdict. Until then, a shop is a candidate, never "fake".
- Verdicts are matched on `brand_id` plus `finding_id`, and reruns never overwrite them.
- Report IDs are a slug plus at least 16 cryptographically random URL-safe characters.
- Keep IDs as strings. Preserve å/ä/ö in all input and output.

## Code structure

- Aim for source files under about 400 lines, and stay under 500 unless splitting would make the code worse. If a file goes over, say why in your report. Test files may be longer.
- Split by responsibility, one job per file, never just to hit a number.
- Never put version numbers in file names; versions live in git.
- Keep `src/` flat. Create a subfolder only when one feature has several files, never for one or two.
- `scan.ts` and `report.ts` are thin entry points that connect the modules.
- Keep pure logic, such as flagging, separate from network and file access.
- Code used by several modules goes in `src/shared/`.

```
src/
  scan.ts, report.ts   CLI entry points
  <feature>.ts         one job each, e.g. shops.ts, capture.ts, domain-match.ts, itunes.ts
  shared/              schema, logger, CSV input
tests/
  <feature>.test.ts    mirrors src/
  fixtures/            small, invented or redacted samples
docs/                  spec, tasks, API findings and decisions
data/brands.csv        scanner brand input
data/shops.csv         scanner shop input
data/raw/              cached API responses (gitignored)
data/output/           CSVs (gitignored)
data/reports/          report JSON (gitignored)
screenshots/, logs/    evidence and logs (gitignored)
```

## External APIs

- Check field names and limits against current docs or a live call before coding. Record the source in `docs/api-checks.md`, or mark the item unverified.
- Respect rate limits, back off exponentially, and cap the number of attempts.
- Cache successful responses in `data/raw/{brand_id}/` so reruns make no API calls. Never cache temporary failures.
- Approved exception for site capture: cache site results and failures once per hostname in `data/raw/_sites/{hostname}.json` (with RDAP/DNS successes in `data/raw/_sites/`) and screenshots in `screenshots/_sites/{hostname}.png`, shared across all brands.
- One brand failing never stops the run. An invalid Meta token does.

## Testing

- Use Bun: `bun test` and `bun x tsc --noEmit` must both pass before a task is done.
- Tests never use the network or real tokens. Use fixtures, a fake fetch and a fake timer.
- Every bug fix gets a test that fails without the fix.
- Run a live check only when the task asks for one, and keep it to the smallest possible request.

## Git and reporting

- Make one commit per accepted task or fix, with a message that says what changed.
- Work on a branch, never directly on `main`. Agents may push their own task branch once `bun test` and `bun x tsc --noEmit` pass.
- Never push `main`, force-push, merge or rewrite published history without Mattis's instruction. Mattis or the reviewer reviews every branch before it is merged.
- Before each commit, check that no secrets, raw data, CSV output or screenshots are staged.
- If a PR is requested, branch from current `main`. Keep the description to 15 lines: what and why, changes, how to test, and risks.
- Stop and report after each task: what changed, test results, and anything unverified, skipped or failing. Never present an assumption as verified.
- The full brand run needs Mattis's explicit go after the dry run.
