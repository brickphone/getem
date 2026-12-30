# Checkpoint 1D: image search test

Brief from Mattis, 30 December 2026. No production code, and nobody is contacted.

## Vision limits

- At most 100 requests a day and 900 a month, counting failed requests and retries.
- Results are saved, so the same photo is never searched twice.
- The key lives only in `.env` and is never printed.

## Start now

- Search the other 23 FOREO and Swedish Posture photos.
- Remove official sites, known resellers, marketplaces, press and social media.
- Load each remaining shop once in the isolated browser, including the three leads from the first search. No clicks, forms or downloads.
- Classify as in 1C, plus hacked site: a real company's website with shop pages hidden on it. Keep these separate, because the site's owner is a victim too.

## When the photos are in

- Do the same for Our Place and Bee Cups.
- Check whether norrbutik.com, gifttree.co.nz, wondersathomeofficial.com and networkanimalc.com are resellers: company details, product range, prices and photo source.
- Compare the Bee Cups photos with supplier listings such as SHEIN and AliExpress. Mark ownership as likely, doubtful or unknown.

## For every likely fake

- Search for its own wording and up to 2 of its photos to find related shops. Use at most 30 Vision requests on this in total.

## Rules

- A matching photo alone doesn't make a shop fake, because resellers use the same photos.
- Don't filter by domain age.

## Report

- One table: shop, brand, type, evidence, methods, live today.
- What image search found that no other method did, and its false matches.
- Vision requests used.

**Pass mark:** 3 live impersonators or copycats for 3 of the 4 brands. Hacked sites are counted separately. If it passes, propose the method list for the finder, then stop.
