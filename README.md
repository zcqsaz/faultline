# Faultline

Faultline ranks forecast targets for human review **before their observed outcomes are available**. Its AI layer learns where a separate forecaster made large errors in 2024, then assigns risk scores to 2025 and 2026 forecasts using only information available when each forecast was issued. The built-in replay uses ecological camera colour forecasts as an empirical benchmark; the review workflow is expressed in terms of issue dates, forecast targets, review budget, and missed errors.

[Watch the 2:32 demonstration](https://youtu.be/pyWygg0oUGY) · [Download the MP4](Faultline-demo.mp4)

## Run

Python 3.12 with `pandas`, `pyarrow`, `numpy`, `scikit-learn`, and `joblib` is required to rebuild the evidence. The packaged replay can be opened with the local server:

```powershell
python -m pip install -r requirements.txt
python serve.py
```

Open <http://127.0.0.1:8791>. To rebuild the shipped evidence, run `python build_evidence.py`. The frozen source forecast log is included at `data/retrospective_forecasts.parquet`.

## Try the review workflow

1. In **Per-issue budget**, choose **2026 archive** and leave the budget at **10**. Compare the 49 large errors found by AI risk with 28 found by forecast uncertainty and 51 found by the seasonal rate. Each ranking reviewed 220 targets across 22 issue dates.
2. In **Review queue**, choose issue **2026-01-01** and **AI risk (0–1)**. Inspect rank 1, **KONA / `rcc_90` / 2026-01-02**. The inspector shows the prediction **0.4044**, the relative risk score **0.9531**, and the seven-day forecast context. **Pre-outcome rank comparison** shows the target's rank and selection status under AI risk, model uncertainty, and the seasonal rate at the current review budget.
3. Add an optional note and select **Flag for review**. Then select **Reveal selected target observation** to see the observed value **0.4100** and absolute error **0.0056**. The error is below the 0.03 threshold, so this high-priority forecast is a false alarm. That day's decision is locked, and the other six target days remain available to review independently. Use a fresh browser profile if you have previously revealed this case.
4. Use **View log** or **Export decisions CSV** to check the decision, note, and revealed outcome. The browser stores the log locally.

The [benchmark screenshot](cover.jpg), [pre-outcome rank comparison](ranking-comparison.jpg), [mobile view](ui-mobile.png), and [review screenshot](review-workflow.png) show the built-in archive and the review interface.

## What the AI does

The binary outcome is an absolute colour-index forecast error greater than **0.03**. This fixed operational threshold was chosen before evaluating the held-out years. The model is a regularized histogram gradient-boosted classifier trained on **5,004** forecasts issued in 2024. Its six inputs are lead time, issue day of year, site code, colour channel, predicted value, and the base forecaster's standard deviation. No observation or error from the target date enters the feature matrix. The original forecaster was trained on targets before 2023 and calibrated on 2023 data; its frozen output contains issue date, target date, prediction, uncertainty, and later observation.

The main operational comparison reviews the **10 highest ranked forecast targets at every issue**, rather than selecting the best 10% after seeing the full year. All policies see the same issued predictions and have the same review budget. Random expectation is calculated per issue. A second, global top-10% comparison is included as a diagnostic only.

| Held-out year | Issues | Forecast targets | Large errors | AI hits / reviewed | 2024 site/channel/month rate | Uncertainty hits | 2024 site/channel rate | Longest horizon |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 2025 | 26 | 4,792 | 226 | 62 / 260 | 75 | 44 | 48 | 21 |
| 2026 | 22 | 4,224 | 194 | 49 / 220 | 51 | 28 | 27 | 19 |

The issue-cluster bootstrap 95% intervals for the AI's paired hit gain over uncertainty ranking are **2–34** additional hits in 2025 and **3–40** in 2026. A stronger seasonal rule estimates the 2024 large-error rate for each site, channel, and issue month, falling back to the 2024 overall rate for unseen groups. That rule captured **75 vs. 62** targets in 2025 and **51 vs. 49** in 2026. The paired AI-minus-seasonal 95% intervals are **−36 to +8** and **−14 to +9**, so this benchmark does not establish an AI gain over the seasonal rule. The seasonal comparator was added during independent review after the initial AI comparison; its held-out comparison is therefore exploratory. The AI's numeric scores are **relative priorities**, not calibrated failure probabilities: in 2026, forecasts scored between 0.2 and 1.0 had a mean score of 0.454 but an observed failure rate of 0.292.

At the individual issue level, the AI beat / tied / lost to the seasonal rule on **7 / 9 / 10** issues in 2025 and **5 / 12 / 5** in 2026. The app shows selected failures and missed errors so these uneven results are visible during review.

With ten reviews per issue for each ranking, AI risk and the seasonal rule both caught 38 of the same large errors in 2025, with 24 caught by AI alone and 37 by the seasonal rule alone. In 2026 they both caught 28, with 21 caught by AI alone and 23 by the seasonal rule alone. For example, in the 2026-01-01 replay the KONZ redness forecast for 2026-01-08 ranked eighth by AI risk, 59th by model uncertainty, and 14th by the seasonal rate. Its revealed absolute error was 0.04562.

There are genuine misses. On the 2026-09-24 issue, the UNDE greenness target for 2026-09-29 was predicted at 0.34450 with a risk score of 0.00053; its later observation was 0.30827, an error of 0.03623. Conversely, the top-ranked KONA redness target on 2026-01-01 had risk score 0.95314, but its observed error was only 0.00563. The interface keeps observed outcomes hidden until the reviewer opens a case.

The review unit is one site, colour channel, and target day. If seven daily targets for the same site are collapsed into a single weekly review task and only three site-channel tasks are selected per issue, the AI does **not** outperform the uncertainty baseline on this dataset (2026: 25 vs. 27 tasks with any large error). That narrower weekly-task workflow would need a different model or objective.

## Bring another forecast log

The local server accepts a UTF-8 CSV at `POST /api/analyze` with columns `issue,datetime,site_id,variable,model,model_sd,truth` and 1–7 day forecast horizons. Rows with blank `truth` enter the pending queue. The `X-Failure-Threshold` header sets the absolute-error tolerance. The server trains on the earliest 60% of resolved issue dates, using observations whose target dates precede the holdout. It then scores the later 40% as a replay holdout. It also computes site/channel and site/channel/issue-month historical rates from those training rows. For pending predictions, it fits on resolved targets strictly earlier than the first pending issue date. Pending issues must be at least as recent as the latest resolved issue. The pending response carries null values for `truth`, `abs_error`, and `failure`. The CSV stays on the machine running this local server. Cross-domain model performance has not yet been established.

### Reproduce the pending-queue demonstration

The example uses archived forecasts and deliberately blanks the previously observed outcomes for the final issue, **2026-10-22**, to simulate reviewing forecasts before seeing their outcomes. The [validation record](validation.json) preserves the exact input hash and the browser checks.

Run the following in Python from the project directory to create the CSV from the included Parquet:

```python
import pandas as pd

columns = ["issue", "datetime", "site_id", "variable", "model", "model_sd", "truth"]
log = pd.read_parquet("data/retrospective_forecasts.parquet")
log = log.loc[(log.datetime - log.issue).dt.days.between(1, 7), columns].copy()
log.loc[log.issue.eq(log.issue.max()), "truth"] = float("nan")
log.to_csv("faultline-pending-demo.csv", index=False, lineterminator="\r\n", encoding="utf-8")
```

Under **Analyze CSV**, select the generated file, leave the threshold at **0.03**, and choose **Analyze locally**. The result provides **196 pending targets** and a separate **5,750-target historical replay** from its temporal holdout. Select **TREE / `rcc_90` / 2026-10-29**, then flag it and export the decision. The exported `truth` and `actual_error` fields are blank.

## Reproducibility and credits

`build_evidence.py` regenerates `risk_model.joblib`, `evidence.json`, and `validation.json`. The included source forecast Parquet has SHA-256 `4b0c79547f31f79714c3d02e5b74507cd0705a6ea70a1b00cc9f5f83d8a45a9c`. It was created for the earlier Canopy Compare project from an EFI target archive; [data/source.json](data/source.json) preserves that archive's URL, retrieval timestamp, and SHA-256. The camera observations come from NEON and the PhenoCam Network through the Ecological Forecasting Initiative; see the [EFI target definitions](https://projects.ecoforecast.org/neon4cast-docs/Phenology.html), [NEON usage policy](https://www.neonscience.org/usage-policies), and [PhenoCam policy](https://phenocam.nau.edu/webcam/fairuse_statement/).

The EFI target snapshot was retrieved on 26 November 2026. The replay and all quoted metrics use that frozen snapshot; revised archive values would require regenerating the source forecast log and this evidence bundle.

This is a separate failure-triage application trained on the earlier project's archived forecast log. Zhang Yizhou (张逸舟) is the entrant and project owner. He set the competition objective and quality requirements, requested Gemini's direct design involvement, and directed iterative improvement before submission. Codex assisted with implementation, data evaluation, and testing. The interface was directly created and revised by `gemini-4-neon-xhigh` (Extra High), then reviewed and amended with Codex assistance. The project reuses credited camera observations and an archived forecast log; it does not claim that the entrant collected those observations or personally implemented the AI-assisted code.
