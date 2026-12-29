# Tasks

On 2026-12-29 Mattis approved correcting the existing ad-based code (T10). New features still wait for his go after the manual takedown test.

## Now: manual takedown test

Done by Mattis, following [takedown-test.md](takedown-test.md).

- [ ] Find 10 fake shops by hand
- [ ] Email the brands and offer free removal
- [ ] Get signed authorization
- [ ] File the reports
- [ ] Check each shop again 14 days after it goes down
- [ ] Decide: go or stop

## Now: T10, correct the ad-based code

Follow the approved sections of the [scanner spec](shop-first-spec-draft.md).

- [x] T10a: `fake_shop` findings, case domains and `data/shops.csv`
- [x] T10b: capture accepts shop URLs
- [x] T10c: scan runner reads shops, and brand status no longer depends on Meta
- [x] T10d: summary and reports count shops
- [x] T10e: remove the ad-based code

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
| Automated shop search | Not specified |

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
