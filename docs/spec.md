# Spec: fake shop takedowns

This replaces every earlier instruction that treats an ad as the finding.

## Service

We get fake online shops taken down for the brands they copy.

- **Case:** one fake shop, identified by its domain. Ten ads leading to one shop are one case.
- **Sources:** Google search, customer tips, brands' own scam warnings, lookalike domains and Meta ads. No source is required.
- **Removal routes:** hosting company, shop platform (such as Shopify), domain registrar and payment provider.
- **Success:** the shop no longer loads or can no longer sell, and stays that way for 14 days.
- **Main number:** share of brands with at least one confirmed fake shop. Ad reach is optional extra detail.

## Scope

- **In:** standalone fake shops.
- **Out:** marketplace listings (such as Amazon, Temu and TikTok Shop) and ad removal.
- **App Store clones:** the existing code stays, but is not extended or counted in the main number.

## Filing rules

- Mattis files every report by hand. Code and agents never file, email or report anything.
- No copyright or trademark report without the brand's signed authorization (LOA).
- Only shops Mattis has confirmed as fake are reported.

## Order of work

1. Test takedowns by hand: see [takedown-test.md](takedown-test.md). Meanwhile, the existing code is corrected to treat shops as the case.
2. Mattis decides whether to go on.
3. Only then are new features built. The [scanner spec](shop-first-spec-draft.md) says what is approved now and what waits.
