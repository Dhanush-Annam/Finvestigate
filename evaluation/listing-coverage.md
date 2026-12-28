# Search and filing coverage

The [SEC directory](https://www.sec.gov/files/company_tickers_exchange.json) is fetched on demand and cached. The bundled [NSE equity snapshot](https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv) contains 2,459 symbols. The [BSE snapshot](../src/server/infrastructure/sources/bse-directory.ts) contains 4,875 listings. The same company can trade on both exchanges.

SEC and NSE reports require accessible filings with compatible annual periods and reporting scope. BSE directory search works from the bundled list. The experimental BSE filing reader has returned HTTP 403, so the historical examples below may be unavailable.

## Sector and exchange checks

Historical checks covered these 14 distinct listings. They illustrate supported formats and exceptions. They do not establish current availability or accuracy across a market.

| Source | Sample |
|---|---|
| SEC banks and insurers | JPM, WFC, MET, ALL |
| NSE banks and insurers | HDFCBANK, SBIN, LICI.NS, ICICIGI.NS |
| BSE industrial companies | 526433.BO, 512014.BO, 524717.BO, 526775.BO, 543920.BO |
| NSE revised filing | LT |

A separate comparison of HDFC Bank (500180), LIC (543526) and ICICI Lombard (540716) matched 30 of 30 amounts across NSE and BSE for FY2025 and FY2026. The exchanges can publish the same issuer submission. Agreement checks the two extraction paths and cannot certify the underlying accounts.

- [L&T FY2025 revision](https://nsearchives.nseindia.in/corporate/ixbrl/INTEGRATED_FILING_INDAS_101645_03072025193621_iXBRL_WEB.html) provided consolidated annual revenue of INR 255,734.45 crore, earnings of INR 17,673.33 crore and operating cash flow of INR 9,160.71 crore. The fallback uses the official rendering attached to the revision. An older submission is never substituted.
- [Titan Biotech's depository notice](https://www.bseindia.com/xml-data/corpfiling/AttachHis/22dd82e2-6acb-427f-a7f5-62137ee43131.pdf) links its FY2025 ISIN to the new security after the split. Other identifier changes require evidence. Some BSE Other filings use zero as the context identifier. This is accepted only when all three contexts agree and the scrip code, ISIN and official filing path match.
- Annual comparisons and ratios use filed definitions. Benefits paid divided by net premium income is a cash comparison. It is distinct from an actuarial loss ratio. Interest expense divided by interest earned does not measure net interest margin. A missing numerator or nonpositive denominator withholds the ratio.
- Both exchanges require audited March fiscal years for this comparison. Provider availability affects optional AI features only.

## Selected annual filings

US figures use USD millions. Indian figures use INR crore. Group earnings can differ from earnings attributable to owners of the parent.

| Listing | Year ended | Revenue | Group earnings | Operating cash flow | Triggered checks |
|---|---|---:|---:|---:|---|
| [Reliance Industries](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1658776_24042026105714_WEB.xml) | March 2026 | 1,075,675 | 95,754 | 192,113 | Cash vs earnings growth, receivables vs sales growth |
| [HCL Technologies](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1656676_21042026070943_WEB.xml) | March 2026 | 130,144 | 16,652 | 19,975 | Receivables vs sales growth |
| [ITC](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1670766_21052026063229_WEB.xml) | March 2026 | 89,913.33 | 21,018.15 | 18,464.31 | None |
| [Tata Power](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1666126_12052026065920_WEB.xml) | March 2026 | 62,428.59 | 5,117.56 | 5,993.33 | Cash vs earnings growth, negative cash after purchases, capital spending |
| [Sun Pharma](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1671527_22052026063920_WEB.xml) | March 2026 | 58,462.04 | 11,508.65 | 12,419.18 | Cash vs earnings growth |
| [Walmart](https://www.sec.gov/Archives/edgar/data/104169/000010416926000055/wmt-20260131.htm) | January 2026 | 713,163 | 22,270 | 41,565 | None among available checks |

Walmart's customer contract figure was 706,413. The consolidated revenues tag includes additional revenue and takes precedence in the same filing. The app also checks the latest SEC annual report date to avoid substituting older periods. For Reliance, the quarterly revenue in the XML was 298,621. The reader selected the full year instead. Relative to [FY2025](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1425445_25042025095716_WEB.xml), Reliance earnings rose 17.77% and operating cash rose 7.50%. Cash exceeded earnings in both years.

## Scope and revisions

The NSE reader normally uses consolidated statements. It also accepts standalone banking and insurance statements under specific filing formats. A report requires matching issuer identifiers, reporting scope and consecutive audited March year ends. Even then, demergers and accounting changes can affect comparability. Missing inputs reduce the checks available.

The SEC reader checks the filing index against reported periods. Specialized financial institutions use separate measures. Some diversified insurers, including Berkshire Hathaway, are excluded.

## Historical cross-market comparison

The following 24 current-year figures were compared with SEC statement rows or NSE annual disclosures. The check covered revenue, earnings and operating cash flow for eight companies. It did not cover prior-year values or AI interpretations.

| Filing | Year ended | Revenue | Earnings | Operating cash flow |
|---|---|---:|---:|---:|
| [Costco](https://www.sec.gov/Archives/edgar/data/909832/000090983226000093/cost-20260830.htm) | Aug 2026 | 303,154 | 9,226 | 15,817 |
| [Starbucks](https://www.sec.gov/Archives/edgar/data/829224/000082922426000162/sbux-20260927.htm) | Sep 2026 | 37,910.6 | 2,526.1 | 4,988.4 |
| [Caterpillar](https://www.sec.gov/Archives/edgar/data/18230/000001823026000008/cat-20251231.htm) | Dec 2025 | 67,589 | 8,882 | 11,739 |
| [Coca-Cola](https://www.sec.gov/Archives/edgar/data/21344/000162828026010047/ko-20251231.htm) | Dec 2025 | 47,941 | 13,137 | 7,408 |
| [Asian Paints](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1693690_15072026083521_WEB.xml) | Mar 2026 | 35,583.54 | 4,394.69 | 7,088.18 |
| [Maruti Suzuki](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1660590_28042026074740_WEB.xml) | Mar 2026 | 183,316 | 14,679.5 | 19,099.9 |
| [Titan](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1665068_08052026074730_WEB.xml) | Mar 2026 | 87,584 | 5,073 | 5,590 |
| [UltraTech Cement](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1659760_27042026081814_WEB.xml) | Mar 2026 | 88,511.53 | 8,188.35 | 15,315.86 |

Costco includes membership fees. Caterpillar earnings include affiliated companies. Starbucks and Coca-Cola earnings include noncontrolling interests.

The L&T revision linked above illustrates a retrieval limit. Its [XML document](https://nsearchives.nseindia.in/corporate/xbrl/INTEGRATED_FILING_INDAS_1477033_03072025073621_WEB.xml) returned HTTP 404 during this comparison. The reader can use a verified rendering of that revision. If neither source is usable, it withholds the comparison.

For the historical source and model checks, see [filing reconciliation](filing-reconciliation.md).
