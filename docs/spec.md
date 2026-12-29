# Spec: fake shop takedowns

This replaces every earlier instruction that treats an ad as the finding.

## Service

We find fake online shops that copy real brands and get them taken down.

1. Mattis enters a real store's URL.
2. The finder lists likely fake shops. **Not built yet.**
3. Mattis marks each one as confirmed, rejected or unsure.
4. The brand approves and signs an authorization, and Mattis files the takedowns by hand.
5. We check that the shops stay down.

Steps 3 and 4 stay manual for now.

- **Case:** one fake shop, identified by its domain. Ten ads leading to one shop are one case.
- **Candidate:** a shop the finder lists. It is never called fake until Mattis confirms it.
- **Sources:** any search method. Meta ads are one way to find shops, and no source is required.
- **Removal routes:** hosting company, shop platform (such as Shopify), domain registrar and payment provider.
- **Success:** the shop no longer loads or can no longer sell, and stays that way for 14 days.
- **Main count:** confirmed fake shops, not ads. The share of brands with at least one is also shown.
- **Customers:** mostly Swedish brands, but international brands are included.

## Types

| Type | Meaning |
| --- | --- |
| Copycat | Uses the brand's photos, videos or text under another name |
| Impersonator | Pretends to be the brand |
| Counterfeit | Sells products carrying the brand's name or logo without permission |
| Not a case | A similar product with its own photos and name, or a genuine reseller |

## Scope

- **In:** standalone fake shops.
- **Out:** marketplace listings (such as Amazon, Temu and TikTok Shop) and ad removal.
- **App Store clones:** the existing code stays, but is not extended or counted in the main number.

## Filing rules

- Mattis files every report by hand. Code and agents never file, email or report anything.
- No copyright or trademark report without the brand's signed authorization (LOA).
- Only shops Mattis has confirmed as fake are reported.

## Order of work

1. Test which search methods find fake shops. No production code.
2. **Checkpoint 1:** Mattis reviews the candidates and chooses the methods.
3. Build the finder with only those methods.
4. **Checkpoint 2:** Mattis reviews the full results for one brand before any others are run.

The manual [takedown test](takedown-test.md) uses the shops Mattis confirms. The [scanner spec](shop-first-spec-draft.md) describes the existing code.

## Later

The same flow for apps: enter an App Store link, find clones and file with Apple.
