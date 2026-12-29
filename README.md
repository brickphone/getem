# getem

We find fake online shops that copy real brands and get them taken down. Enter a store's URL, review the candidates, and file against the ones confirmed as fake.

**One fake shop, identified by its domain, is one case.** A Meta ad is only one possible clue that leads to a shop. Removing ads is not our service.

## Status

The scanner can check, record and count shops it is given, but **it cannot find them yet**. We are testing which search methods work before building the finder. See [Tasks](docs/tasks.md).

## Docs

- [Spec](docs/spec.md): what we do, what counts as success, and what is out of scope
- [Tasks](docs/tasks.md): what is open, paused and superseded
- [Manual takedown test](docs/takedown-test.md): steps, and how to fill in the [CSV template](docs/takedown-cases.template.csv)
- [Shop-first scanner spec](docs/shop-first-spec-draft.md): the correction of existing code is approved, new features are not
- [API checks](docs/api-checks.md): what we have verified about external services
- [AGENTS.md](AGENTS.md): rules for anyone working in this repo
