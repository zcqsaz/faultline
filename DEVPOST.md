# Faultline submission copy

## Project name

Faultline

## One-line pitch

A review queue that helps forecast analysts decide which predictions to inspect before they see the outcomes.

## Project description

### Inspiration

When analysts receive hundreds of forecast targets in one batch and have time to inspect ten, what should they look at first? A forecaster's uncertainty is one signal, but past errors can reveal patterns that uncertainty alone misses. Faultline makes that review decision explicit and lets analysts compare ranking policies at the same review budget.

### What it does

Faultline ranks each issue date independently. Choose a budget, compare how many large errors each policy would catch, and inspect an individual target with its seven-day forecast context. Before revealing the outcome, see the target's rank under AI risk, model uncertainty, and the seasonal rule, along with which policies would select it at the current budget. Flag or clear the target and record a reason. In historical replay, you can reveal one observation at a time and export the decision and observed error. For an uploaded CSV with blank outcomes, the pending queue supports the same decisions and exports blank outcome fields.

### How it works

A scikit-learn histogram gradient-boosted classifier learns from 5,004 forecasts issued in 2024. It ranks each target using lead time, issue day of year, site, colour channel, predicted value, and forecast uncertainty. It learns to identify absolute forecast errors above 0.03. Those six inputs are available at issue time, and the score expresses relative review priority.

### What the replay showed

We evaluated archived camera colour forecasts for 2025 and 2026. At ten reviews per issue, AI risk caught 62 large errors in 2025 and 49 in 2026. Sorting by forecast uncertainty caught 44 and 28, while the stronger seasonal rule caught 75 and 51. The seasonal comparison was added during review and is exploratory. The application shows examples of both missed errors and high-priority false alarms. Model performance was evaluated on this ecological dataset. The pending demonstration uses 196 archived targets whose observations were deliberately omitted to simulate a review before outcomes are provided.

With ten reviews per issue for each ranking, AI and the seasonal rule both caught 38 of the same large errors in 2025, with 24 caught by AI alone and 37 by the seasonal rule alone. In 2026 they both caught 28, with 21 caught by AI alone and 23 by the seasonal rule alone.

### Credit

Zhang Yizhou entered and directed the project. Codex assisted with implementation, evaluation, and verification. Gemini 4 NEON Extra High helped create and revise the interface. The empirical benchmark uses NEON and PhenoCam observations sourced through the Ecological Forecasting Initiative and a frozen forecast log from Canopy Compare. See the [README](https://github.com/zcqsaz/faultline#reproducibility-and-credits) for provenance and setup.

## Built with

Python, scikit-learn, pandas, NumPy, PyArrow, JavaScript, HTML, CSS.

## Gallery

Lead with the [benchmark cover](cover.jpg), then the [pre-outcome rank comparison](ranking-comparison.jpg), [single-target review](review-workflow.png), and [mobile view](ui-mobile.png).

## Demo narration and screen actions

Allow about 2½ minutes, including time for viewers to read the issue ledger and observe the state changes. Generate the pending demonstration CSV ahead of time using the [README recipe](README.md#reproduce-the-pending-queue-demonstration).

### 0:00–0:20 · Problem

*Show the opening screen, then click Per-issue budget.*

“A forecast issue can have nearly two hundred targets. If an analyst has time to check ten, which ones should come first? Faultline turns that decision into a review queue. Each forecast issue gets its own budget, so you can compare review policies under the same constraint.”

### 0:20–0:55 · Benchmark

*Select 2026 archive and keep 10 reviews per issue. Point to the AI, model uncertainty, and seasonal rows.*

“The AI uses only information available at issue time, such as predicted values, lead time, and the forecaster's own uncertainty. At ten reviews per issue in the 2026 archive, AI risk captured 49 large errors and uncertainty ranking captured 28. A simple seasonal rule captured 51. In 2025, the same comparison was 62, 44, and 75. An analyst can compare these policies under the review budget they actually have.”

### 0:55–1:40 · Review a single archived target

*In the review queue, select 2026-01-01 and AI risk. Inspect rank one, KONA redness, target January 2. Enter a short note, click Flag for review, and click Reveal selected target observation. Pause on the false alarm and remaining sealed days, then show View log.*

“This is the model's first pick. I can see the seven issued predictions, the uncertainty, and the risk score. I'll flag the January second target and leave a note. Now I'll reveal that observation. The error is about 0.0056, below our threshold of 0.03, so it is a false alarm. Only January second has been revealed. The other six days are still separately reviewable, and the log records my decision and the result.”

### 1:40–2:20 · Pending queue and export

*Analyze the generated CSV, show Pending mode, and inspect the October 29 TREE redness target. Record a decision, export the CSV, and show its blank outcome fields.*

“An analyst can also bring a forecast log. The demo CSV leaves out known observations from the last archived issue to simulate a pending queue. Faultline trains on resolved targets from before that issue and scores 196 pending targets. I can still flag one and export my note. The truth and error cells stay blank because those observations were excluded from the input.”

### 2:20–2:35 · Reproduction

*Show the project README and its two-command local setup.*

“The repository includes the frozen forecast log, both baseline comparisons, a reproducible pending example, and the setup steps. You can run the complete review workflow on your machine.”

## Submission links to supply

- Public source repository and local setup: https://github.com/zcqsaz/faultline
- Demonstration video (2:32): https://youtu.be/pyWygg0oUGY . It shows the local CSV analyzer and the built-in replay. [SLAY HACKS rules](https://slayy-hacks.devpost.com/rules)
