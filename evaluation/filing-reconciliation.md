# Filing reconciliation

## Annual report reconciliation

The [fixture pairs](../tests/filings/statement-values.json) in the [reconciliation tests](../tests/forensic/expanded.test.ts) use two independent representations of the same disclosures. The input is an extract of SEC Company Facts. Expected values came from non-dimensional inline XBRL in the filed 10-K, matched on concept and period, with scale and sign applied. This checks ingestion and units for 68 tagged amounts. The comparison uses revenue, consolidated earnings, operating cash, asset purchases, receivables, assets and liabilities where available.

- [MSFT 2026-06-30](https://www.sec.gov/Archives/edgar/data/789019/000119312526323660/msft-20260630.htm) — seven measures.
- [AMZN 2025-12-31](https://www.sec.gov/Archives/edgar/data/1018724/000101872426000004/amzn-20251231.htm) — six tagged measures plus customer receivables from Note 1. No direct total liabilities tag selected.
- [GOOGL 2025-12-31](https://www.sec.gov/Archives/edgar/data/1652044/000165204426000018/goog-20251231.htm) — seven measures.
- [META 2025-12-31](https://www.sec.gov/Archives/edgar/data/1326801/000162828026003942/meta-20251231.htm) — seven measures.
- [TSLA 2025-12-31](https://www.sec.gov/Archives/edgar/data/1318605/000162828026003952/tsla-20251231.htm) — seven measures.

Tesla group income was $3,855 million and $7,153 million in FY2025 and FY2024. Net income attributable to shareholders excludes noncontrolling interests. The pipeline prioritizes ProfitLoss for consolidated cash comparisons. Later filings can revise the comparative values.

## Indian statements

The following consolidated reports supply 48 amounts across two fiscal years. Page references are PDF pages, starting at one.

- [Infosys](https://www.infosys.com/investors/reports-filings/annual-report/annual/documents/2025-26/consolidated.pdf) pages 11–13 and 20. Asset spending includes intangibles net of sale proceeds.
- [TCS](https://www.tcs.com/content/dam/tcs/investor-relations/financial-statements/2025-26/q4/IND%20AS/Consolidated%20and%20Standalone.pdf) pages 1, 3 and 6. Use total group profit. Current billed and unbilled balances are separate reported inputs. Only their combined growth enters the signal.
- [Wipro](https://www.wipro.com/content/dam/nexus/en/investor/annual-reports/2025-2026/Integrated-annual-report-2025-26.pdf) pages 282–284 and 290. The scale is one million rupees per source unit.

## Seven-company comparison

The comparison covers two annual periods per issuer. Microsoft, Infosys and TCS use FY2026 with FY2025 comparatives. The others use FY2025 with FY2024 comparatives. The five SEC filings above supplied 68 tagged amounts plus two rounded customer balances from Amazon’s notes. The Infosys and TCS statements supplied 34 amounts. These 104 values cover the measures examined here. Prior Wipro checks are outside this count.

The table recomputes the six annual rules from those amounts before rounding. The first two columns are growth differences in percentage points. Cash after spending subtracts the selected asset purchases from operating cash flow, in USD millions or INR crore. This can differ from a company’s own free cash flow definition. Conversion divides operating cash flow by net income.

| Company | Income less cash growth | Receivables less revenue growth | Cash after spending | Conversion | Spending / operating cash | Triggered checks |
|---|---:|---:|---:|---:|---:|---|
| Infosys | 14.97 | 3.47 | ₹31,259 | 1.153× | 8.02% | Earnings and cash |
| TCS | −5.17 | 10.10 | ₹48,424 | 1.053× | 7.04% | Receivables and revenue |
| Amazon | 10.69 | 5.41 | $7,695 | 1.796× | 94.48% | Earnings and cash, capital spending |
| Microsoft | −3.01 | −2.09 | $66,987 | 1.368× | 63.38% | None |
| Alphabet | 0.56 | 5.06 | $73,266 | 1.246× | 55.52% | None |
| Meta | −29.85 | −5.84 | $46,109 | 1.915× | 60.18% | None |
| Tesla | −44.93 | 6.51 | $6,220 | 3.825× | 57.82% | None |

- TCS current billed and unbilled trade receivables sum to ₹67,714 crore versus ₹59,046 crore. The growth difference of 10.09884 points exceeds the strict 10-point threshold. Unbilled balances can reflect service and invoicing timing. Investigate billing milestones separately from customer payment delays.
- Infosys operating cash declined while profit grew. Operating cash still exceeded profit. Its spending line includes intangibles and is net of sale proceeds. Both Indian balance-sheet comparisons sum current and non-current liabilities with separate input references.
- Amazon’s combined asset line includes vendor receivables, prepayments and other current assets. The collections comparison uses the rounded customer-only disclosure of $40.4 billion versus $34.3 billion. Gross property purchases of $131,819 million exclude incentives and disposal proceeds. Preserve the distinction when comparing management disclosures.
- No company met the negative cash after spending, weak cash conversion or rapid profit growth alongside cash contraction tests. No trigger means only that these rules did not fire. A flag is a prompt for investigation.

## Historical model checks

The first review accepted five of seven drafts. All seven in the [later run](filing-analysis.json) passed automated review, but manual review found an incomplete qualification in the TCS concern. Earlier failures included unsupported inferences, mismatched units and threshold claims without prior values.

The rotating OpenRouter route had one network failure and two timeouts on full answers. For [selection of evidence IDs](free-selections.json), it timed out again. Three fixed-model requests passed but repeated the same metrics, so ranking quality remains unknown.

`node --import tsx scripts/free-highlights.ts --live INFY TCS AMZN TSLA MSFT GOOGL META` generates and reviews new highlights against current filings and configured free providers. Periods and responses can change. Use the [saved fixtures](README.md) for offline verification.
