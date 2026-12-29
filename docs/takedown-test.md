# Manual takedown test

Question: can we get fake shops offline, and keep them offline, for brands that say yes?

## Steps

1. **Find 10 fake shops by hand.** Start with Swedish brands that publicly warn about fake sites, since they already know they have the problem.
2. **Email those brands** and offer free removal.
3. **Get the LOA signed.** File nothing for a brand before this.
4. **File by hand** and log each report.
5. **Check again** 14 days after the shop goes down.

## Log

Copy the template to `data/takedown_cases.csv`, which git ignores:

```bash
cp -n docs/takedown-cases.template.csv data/takedown_cases.csv
```

Use one row per shop. Never commit the filled-in file or signed LOAs. Leave anything unknown blank.

| Column | What to enter |
| --- | --- |
| `brand` | The brand being copied |
| `shop_url` | The address of the shop. Check that its domain is not already in the list |
| `how_found` | `google`, `customer_tip`, `brand_warning`, `lookalike_domain`, `meta_ad` or `other` |
| `evidence` | Screenshot file or link, plus why the shop is fake |
| `platform` | Such as Shopify or WooCommerce |
| `host` | Hosting company. If only Cloudflare is visible, write `hidden behind Cloudflare` |
| `registrar` | Company the domain was registered through |
| `payment_provider` | What the shop shows, such as Klarna, Stripe or PayPal |
| `brand_authorization` | `yes` only when the LOA is signed, otherwise `no` |
| `route` | Where you filed: `host`, `platform`, `registrar`, `payment_provider`. Separate several with `;` |
| `date_filed` | Date of the first report, as `YYYY-MM-DD` |
| `response` | Who answered, when, and what they said. Include dates for any later reports |
| `date_down` | First date the shop did not load or could not sell |
| `still_down_after_14_days` | `yes` or `no`, checked 14 days after `date_down`. Blank until then |

Example of a shop found through Google, with no Meta data (invented):

```csv
Exempelmärket,https://exempelmarket-rea.example/,google,"exempel-1.png; copies logo and product photos",Shopify,Shopify,Example Registrar,Klarna,no,,,,,
```

## Finding the companies behind a shop

- **Registrar for `.se`:** search the domain at <https://internetstiftelsen.se/en/search-domains/>.
- **Registrar for other domains:** <https://lookup.icann.org/>.
- **Cloudflare:** it says it forwards complaints about sites it only passes traffic for to the site operator and the hosting company. Its pages do not say that it tells you who the host is. Assume your contact details may be passed on. [Source](https://www.cloudflare.com/trust-hub/abuse-approach/)
- **`.se` registry:** it says it does not remove website content, so contact the registrar or host. [Source](https://internetstiftelsen.se/en/who-takes-responsibility-for-content-online/)

## Reading the result

- Report how many shops went down, how many stayed down for 14 days, and the days from `date_filed` to `date_down`.
- A shop that comes back on a new domain is a new row. Mention the old domain in `evidence`.
- **These brands are not a random sample.** The test shows whether removal works. It cannot tell us what share of brands have fake shops.
- The pass mark is not decided. Mattis should set it before the first report is filed.
