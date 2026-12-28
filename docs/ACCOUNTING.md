# Accounting screens

The six bundled curated examples (`NVDA`, `AAPL`, `INTC`, `INFY`, `TCS`, and `WIPRO`) all compute cash-flow accrual ratios. Apple also has a Beneish M-score and Piotroski F-score. Intel is the reviewed listed manufacturer for the Altman Z-score. The Methods tab explains missing inputs and exclusions. Other issuers with an unconfirmed sector receive no forensic score.

Every completed calculation records the IDs of the facts it used. A missing or ambiguous fact, incompatible reporting context or undefined denominator prevents a score. No score produces a finding or a probability of wrongdoing. The service saves coverage and calculations together in each immutable report version. Earlier reports stay in storage.

## Cash-flow accrual ratio

Subtract operating cash flow from net income and divide by the mean of opening and closing total assets. This is the [cash-flow variant](https://filingeye.com/learn/sloan-ratio/) of an accrual screen. It does not reconstruct balance-sheet accruals. A positive value means earnings exceeded operating cash flow. The measure alone cannot explain the difference.

| Consolidated annual figures in USD millions | Net income | Operating cash flow | Opening assets | Closing assets | Ratio |
| --- | ---: | ---: | ---: | ---: | ---: |
| [NVIDIA FY2026](https://www.sec.gov/Archives/edgar/data/1045810/000104581026000021/nvda-20260125.htm) | 120,067 | 102,718 | 111,601 | 206,803 | 10.897% |
| [Apple FY2025](https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl-20250927.htm) | 112,010 | 111,482 | 364,980 | 359,241 | 0.146% |

For NVIDIA, the numerator is 17,349 and average assets are 159,202. The database stores their quotient before display rounding.

## Filing-backed examples

- [Apple FY2025](https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl-20250927.htm) produces M = −2.228832 and F = 7/9. The reviewed FY2025 and FY2024 statements show no discontinued or extraordinary items, so the models reference the actual net income rows. Note 10 reports 58,146 thousand shares issued after employee tax withholding. This establishes positive issuance even though shares outstanding fell. Cash flow did not exceed net income. The other seven criteria passed. Depreciation excludes amortization.
- [Intel FY2025](https://www.sec.gov/Archives/edgar/data/50863/000005086326000011/intc-20251227.htm) produces Z = 2.072998. In USD millions, working capital is 63,688 − 31,575. EBIT uses pretax income of 1,557 plus interest expense of 1,091. Liabilities are total assets of 211,429 less consolidated equity of 126,360. Retained earnings are 48,983 and sales are 52,853. The 4,994 million shares outstanding use the [December 26 Nasdaq close of $36.20](https://finance.yahoo.com/quote/INTC/history/?period1=1766707200&period2=1766793600), the [last trading day](https://www.sec.gov/Archives/edgar/data/50863/000005086326000066/intc_courtesy-pdfa.pdf#page=70) before Saturday year-end. This market value is an estimate from rounded shares. The price and Apple disclosure apply only to the reviewed periods and filings.
- [Infosys FY2025](https://www.infosys.com/investors/reports-filings/quarterly-results/2024-2025/q4/documents/consolidated/consol-fy25-annual-finstatement.pdf#page=6) reports ₹35,694 Cr of operating cash flow and ₹2,237 Cr of property, equipment and intangible purchases. [TCS FY2025](https://www.tcs.com/content/dam/tcs/investor-relations/financial-statements/2024-25/q4/IND%20AS/Consolidated.pdf#page=6) reports ₹48,908 Cr of operating cash flow and ₹2,917 Cr of PP&E purchases. The latter excludes the separately disclosed intangible purchases. Both use positive spending amounts and consolidated profit measured on the same group basis as cash flow. For TCS that is ₹48,797 Cr, including ₹244 Cr attributable to noncontrolling interests.
- [Signal rules](../src/server/domain/findings.ts) run separately from scores. These are review heuristics. Triggers include a growth gap over ten percentage points between earnings and cash flow or receivables and revenue, negative free cash flow, cash conversion below 0.70, spending above 80% of operating cash flow, and rapid earnings growth or a return to profit alongside declining operating cash flow. Unavailable comparisons are disclosed separately.

## Worked examples for the three scores

The [test ledger](../tests/unit/forensic-models.test.ts) describes a fictional listed manufacturer. These examples check arithmetic and evidence selection. They do not establish predictive accuracy.

### Beneish M-score

The [ICMAI eight-variable formulation](https://icmai.in/upload/Students/Syllabus2022/Inter_Stdy_Mtrl/P11.pdf#page=191) uses continuing income less operating cash flow for accruals. Current assets already include current securities, so the separate securities field covers noncurrent holdings only. Long-term debt here excludes maturities already counted in current liabilities.

| Index | Definition | Example |
| --- | --- | ---: |
| DSRI | Current receivables to sales divided by prior ratio | 1.2 |
| GMI | Prior gross margin divided by current margin | 0.8 |
| AQI | Current residual asset share divided by prior share, excluding current assets, net PP&E and noncurrent securities | 0.5 |
| SGI | Current sales divided by prior sales | 1.5 |
| DEPI | Prior depreciation rate divided by current rate, each using depreciation over depreciation plus net PP&E | 10/11 |
| SGAI | Current SG&A to sales divided by prior ratio | 0.8 |
| TATA | Continuing income less operating cash flow divided by closing assets | 0.05 |
| LVGI | Current debt ratio divided by prior ratio, using current liabilities plus noncurrent long-term debt over assets | 0.75 |

The example gives −4.84 + 0.920(1.2) + 0.528(0.8) + 0.404(0.5) + 0.892(1.5) + 0.115(10/11) − 0.172(0.8) + 4.679(0.05) − 0.327(0.75) = **−1.81795**. The internal comparison uses a [−2.22 screening cutoff](https://tjsjournals.org/j/joga/articles/full-document-volume-9-issue-4.pdf#page=118). Public reports withhold risk classifications.

### Altman Z-score

Use the [listed manufacturer specification](https://web-docs.stern.nyu.edu/salomon/docs/creditdebtmarkets/S-CDM-02-11.pdf#page=10). The example uses working capital of 36, retained earnings of 24, EBIT of 12, total assets of 120, fiscal-end market equity of 120, total liabilities of 60 and sales of 150. Market equity must cover all share classes.

The weighted sum is 1.2(36/120) + 1.4(24/120) + 3.3(12/120) + 0.6(120/60) + 150/120 = **3.42**. Book equity cannot substitute for market equity.

### Piotroski F-score

Follow [Piotroski’s signal definitions](https://oldschoolvalue.s3.amazonaws.com/email/piotroski-f-score-paper-2002.pdf#page=10). Use income before extraordinary items and opening assets for ROA. Use opening assets for turnover following the paper’s discussion. Leverage uses total long-term debt including current maturities divided by average assets. This requires three annual asset balances.

The example earns **9 of 9**. ROA and operating cash flow are positive, ROA rises from 10/90 to 15/100, and operating cash flow of 18 exceeds income of 15. Leverage falls from 20/95 to 21/110, the current ratio rises from 2 to 2.5, and explicit common share issuance is zero. Gross margin rises from 40% to 50% and turnover rises from 100/90 to 150/100. Any missing test withholds the total. The score does not implement the original study’s investment strategy.
