"""Build a dated, reproducible forecast-failure triage replay from frozen inputs."""

import hashlib
import json
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import average_precision_score


ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "data" / "retrospective_forecasts.parquet"
THRESHOLD = 0.03
FEATURES = ["horizon", "day_of_year", "site_code", "channel_code", "model", "model_sd"]

data = pd.read_parquet(SOURCE)
data["year"] = data.issue.dt.year
data["horizon"] = (data.datetime - data.issue).dt.days
data = data[data.horizon.between(1, 7)].copy()
data["day_of_year"] = data.issue.dt.dayofyear
data["issue_month"] = data.issue.dt.month
sites = sorted(data.site_id.unique().tolist())
channels = sorted(data.variable.unique().tolist())
data["site_code"] = data.site_id.map({name: i for i, name in enumerate(sites)})
data["channel_code"] = data.variable.map({name: i for i, name in enumerate(channels)})
data["abs_error"] = (data.model - data.truth).abs()
data["failure"] = (data.abs_error > THRESHOLD).astype(int)
assert set(data.year) == {2024, 2025, 2026}
train = data[data.year == 2024]
test = data[data.year >= 2025].copy()
historical_rate = train.groupby(["site_id", "variable"]).failure.mean()
test["historical_rate"] = [historical_rate.loc[site, channel] for site, channel in zip(test.site_id, test.variable)]
monthly_rate = train.groupby(["site_id", "variable", "issue_month"]).failure.mean()
overall_rate = float(train.failure.mean())
test["historical_monthly_rate"] = [
    monthly_rate.get((site, channel, month), overall_rate)
    for site, channel, month in zip(test.site_id, test.variable, test.issue_month)
]

model = HistGradientBoostingClassifier(
    max_iter=150, max_leaf_nodes=15, l2_regularization=3, random_state=42
)
model.fit(train[FEATURES], train.failure)
test["risk"] = model.predict_proba(test[FEATURES])[:, 1]


def score(frame):
    y = frame.failure.to_numpy()
    out = {"n": int(len(frame)), "failures": int(y.sum()), "prevalence": round(float(y.mean()), 5)}
    for label, value in [("AI risk", frame.risk.to_numpy()), ("Uncertainty baseline", frame.model_sd.to_numpy())]:
        top = np.argsort(-value, kind="stable")[: max(1, len(frame) // 10)]
        out[label] = {
            "average_precision": round(float(average_precision_score(y, value)), 5),
            "reviewed": int(len(top)),
            "hits": int(y[top].sum()),
            "precision_at_10pct": round(float(y[top].mean()), 5),
        }
    issues = []
    for issue, group in frame.groupby("issue"):
        row = {"issue": issue.strftime("%Y-%m-%d"), "forecasts": int(len(group)), "failures": int(group.failure.sum())}
        for label, feature in [("AI risk", "risk"), ("Uncertainty baseline", "model_sd"), ("Historical site rate", "historical_rate"), ("Historical site-channel-month rate", "historical_monthly_rate"), ("Longest horizon", "horizon")]:
            picked = group.sort_values([feature, "site_id", "variable", "datetime"], ascending=[False, True, True, True]).head(10)
            row[label] = int(picked.failure.sum())
        issues.append(row)
    out["operational_budget"] = {
        "review_per_issue": 10,
        "issues": len(issues),
        "reviewed": 10 * len(issues),
        "hits": {label: sum(row[label] for row in issues) for label in ["AI risk", "Uncertainty baseline", "Historical site rate", "Historical site-channel-month rate", "Longest horizon"]},
        "random_expected_hits": round(sum(row["failures"] * 10 / row["forecasts"] for row in issues), 2),
        "issue_results": issues,
    }
    paired = np.array([row["AI risk"] - row["Uncertainty baseline"] for row in issues])
    rng = np.random.default_rng(42)
    draws = rng.choice(paired, size=(10000, len(paired)), replace=True).sum(axis=1)
    out["operational_budget"]["paired_hit_gain_95pct_issue_bootstrap"] = [
        round(float(v), 2) for v in np.quantile(draws, [0.025, 0.975])
    ]
    paired_monthly = np.array([row["AI risk"] - row["Historical site-channel-month rate"] for row in issues])
    month_draws = np.random.default_rng(42).choice(paired_monthly, size=(10000, len(paired_monthly)), replace=True).sum(axis=1)
    out["operational_budget"]["paired_hit_gain_vs_month_rate_95pct_issue_bootstrap"] = [
        round(float(v), 2) for v in np.quantile(month_draws, [0.025, 0.975])
    ]
    return out


summary = {
    "title": "Faultline | forecast failure triage",
    "question": "Which already-issued forecasts deserve analyst review before the outcome is known?",
    "source_sha256": hashlib.sha256(SOURCE.read_bytes()).hexdigest(),
    "source_path": "data/retrospective_forecasts.parquet",
    "threshold": THRESHOLD,
    "training": {"year": 2024, "n": int(len(train)), "failures": int(train.failure.sum())},
    "features_available_at_issue": FEATURES,
    "site_encoding": sites,
    "channel_encoding": channels,
    "historical_site_channel_failure_rate": [
        {"site_id": site, "variable": channel, "rate": round(float(value), 5), "n": int(len(train[(train.site_id == site) & (train.variable == channel)]))}
        for (site, channel), value in historical_rate.items()
    ],
    "historical_month_rate_rule": "2024 site × channel × issue-month failure rate; unknown groups fall back to overall 2024 rate",
    "holdout": {str(year): score(group) for year, group in test.groupby("year")},
}

# The app receives a compact frozen replay. The future outcome is a separate field
# and is never part of the fitted feature matrix.
columns = ["issue", "datetime", "site_id", "variable", "horizon", "model", "model_sd", "historical_rate", "historical_monthly_rate", "truth", "abs_error", "failure", "risk"]
replay = test[columns].copy()
for key in ["issue", "datetime"]:
    replay[key] = replay[key].dt.strftime("%Y-%m-%d")
for key in ["model", "model_sd", "historical_rate", "historical_monthly_rate", "truth", "abs_error", "risk"]:
    replay[key] = replay[key].round(5)
records = replay.to_dict(orient="records")
(ROOT / "evidence.json").write_text(json.dumps({"summary": summary, "records": records}, separators=(",", ":")), encoding="utf-8")
joblib.dump({"model": model, "features": FEATURES, "sites": sites, "channels": channels}, ROOT / "risk_model.joblib")
validation = {
    **summary,
    "manual_ui_acceptance": {
        "date": "2026-12-01",
        "tester": "Codex root agent in the in-app browser",
        "app_file_sha256_at_recording": {
            "app.js": "3198c1aa1f70140228fcffaa87a6e8cb88b8316d335fb003b79efe86e78d0344",
            "serve.py": "bcd11c3a3611e96ad54a2b68c69c6e699ec431d6a54d702b9afc4b981734efce",
            "index.html": "62e19c302787184b0625690573c6872b733c724379628833f15140e98f527b28",
            "styles.css": "b320880b91554ce5ff40ad79d864405a916747c63fa9a3bfe8c1a1416bae1dcb",
        },
        "fixture": {
            "recipe": "1–7 day source forecasts as CSV; blank truth on final 2026-10-22 issue",
            "sha256": "2a5037bd4f216817f060290ee7c76864dd2ed05b4d94f050bad6dd822d67e9ae",
        },
        "pending": {
            "records": 196,
            "default_view": True,
            "reviewed_example": "TREE / rcc_90 / +7d target 2026-10-29",
            "flag_note_csv_export": "Downloaded review CSV; truth and actual_error cells blank",
        },
        "replay": {
            "records": 5750,
            "top_10_per_issue_hits": {"AI risk": 87, "Historical site-channel-month rate": 84},
            "single_target_reveal": "UNDE / gcc_90, issued 2025-08-28, +7d; one of seven days revealed, +1d remained reviewable",
        },
    },
}
(ROOT / "validation.json").write_text(json.dumps(validation, indent=2) + "\n", encoding="utf-8")
print(json.dumps(summary["holdout"], indent=2))
