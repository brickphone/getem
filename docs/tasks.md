# Tasks

The missing piece is the finder: today's scanner cannot find shops by itself.

## Now

- [x] Finder trial: test each search method on four brands
- [x] Checkpoint 1: name matching, `.se`/`.nu` lists, copied text and shops on the same server approved; certificate records and keyword search dropped
- [x] Checkpoint 1C: combined test run on four brands
- [ ] **Checkpoint 1D:** image search test, see [checkpoint-1d.md](checkpoint-1d.md). Our Place and Bee Cups photos are still missing
- [ ] Mattis approves the method list for the finder
- [ ] Write the finder task from the chosen methods
- [ ] **Checkpoint 2:** Mattis reviews the full results for one brand
- [ ] Manual takedown test with confirmed shops: see [takedown-test.md](takedown-test.md)

No finder code before the method list is approved. The web app is on hold until the scanner works.

## Existing code

| Decision | Code | Note |
| --- | --- | --- |
| Keep | `capture.ts`, `rdap.ts`, `site-rules.ts`, `shared/shared-hosts.ts`, `shared/csv.ts`, `shared/logger.ts`, `domain-match.ts` | Screenshots, domain details and safety rules |
| Keep, not extended | `itunes.ts` | App Store clones |
| Change | `shared/schema.ts`, `findings-csv.ts` | Add `unsure`, the type, the methods that found the shop and its rank |
| Change | `shops.ts` | Take candidates from the finder as well as `data/shops.csv` |
| Change | `scan-runner.ts`, `scan.ts` | Start from one store URL, and make the App Store search optional |
| Change | `summary.ts`, `report-builder.ts` | Count confirmed shops first, then the share of brands |
| Change | `shared/brands.ts` | Add known resellers, and fill in the brand from the store URL |
| Drop | Nothing more | The ad-based code was removed in T10 |

## Done

- T10: corrected the ad-based code so that a shop is the case

## Paused

| Task | Note |
| --- | --- |
| T0: live Meta API checks | Only needed if Meta ads become a source |
| T3: Meta API client | Paused. If resumed, its job is to find shops, not to produce ad findings |

## Waiting for the go

| Task | Note |
| --- | --- |
| Hosting company lookup | Section 4 of the scanner spec |
| `.se` registrar lookup | Section 5 of the scanner spec |

## Superseded

Built or planned around ads as the finding. T10 corrects or removes this code. Git history keeps the old version.

| Task | What is superseded | What can be kept |
| --- | --- | --- |
| T1+T2: setup, schemas, brand list, logger | Schema with only ad and app findings | Everything else |
| T4: ad flagging | Ad severity as the result | Domain and text matching helpers used elsewhere |
| T5: site capture | Input limited to High/Medium ads | Page load, screenshot, platform hints, domain lookup |
| T7a: findings CSV and summary | Summary that counts ads with reach | CSV handling, saved verdicts |
| T7b/T7c: scan runner | A brand is complete only after a Meta scan | Overall flow, carrying over old rows |
| T8: reports | Ad-based numbers and warnings | Report files, report IDs, safe writing |
| T9: 3-brand ad dry run and the 125-brand ad scan | All of it | Nothing |

## Kept, not extended

- T6: App Store clone search
