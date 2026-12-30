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
| Hacked site | A real company's website with shop pages hidden on it. Counted separately, because the owner is a victim too |
| Not a case | A similar product with its own photos and name, or a genuine reseller |

## Protecting resellers

- Official domains and the client's reseller list are excluded.
- A shop missing from the list is not fake for that reason, and neither is one that uses the brand's photos.
- Signs of a genuine reseller: several brands, real company details, an older domain and normal prices.
- If the brand's photos also appear on supplier sites, the brand must show that it owns them.
- "Unclear" shops go to the client and are never filed.

## Fresh fakes

- Use the registration date, ad start date and first-seen date.
- Compare the `.se` and `.nu` domain lists daily, and `.com` and `.shop` once we have access.
- Recheck new matching domains daily for 30 days, because shops often open later.
- A shop is ready for outreach only if it is live, clearly copied and checked within the last 24 hours.

## Client-submitted links (not built)

A client can send us a link to a suspected shop. Links are accepted only for a brand with a signed authorization.

1. Check the link against the brand's official domains and reseller list. Stop if it matches.
2. Reduce the link to its shop domain. If that shop is already a case, add the link to the case.
3. Capture evidence, with one normal page load.
4. Classify it as impersonator, copycat, counterfeit, genuine reseller, similar product with its own content, or unclear.
5. Look for linked shops. Each one becomes its own candidate.
6. Mattis approves or rejects it. "Unclear" goes back to the client.
7. Mattis files by hand.
8. Check the shop for 14 days after it goes down. If it comes back, reopen the case.

These are the same checks as for shops the scanner finds. The client's claim is recorded but never sets the verdict.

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
