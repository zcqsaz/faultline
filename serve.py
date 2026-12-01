"""Local Faultline app and optional forecast-log analysis endpoint."""

import io
import hashlib
import json
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import average_precision_score


ROOT = Path(__file__).resolve().parent
REQUIRED = ["issue", "datetime", "site_id", "variable", "model", "model_sd", "truth"]
FEATURES = ["horizon", "day_of_year", "site_code", "channel_code", "model", "model_sd"]
PUBLIC_FILES = {
    "/", "/index.html", "/app.js", "/styles.css", "/favicon.svg",
    "/evidence.json", "/validation.json", "/ui-desktop.png",
    "/ui-mobile.png", "/review-workflow.png",
}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def do_GET(self):
        if urlsplit(self.path).path not in PUBLIC_FILES:
            self.send_error(404)
            return
        super().do_GET()

    def do_HEAD(self):
        if urlsplit(self.path).path not in PUBLIC_FILES:
            self.send_error(404)
            return
        super().do_HEAD()

    def do_POST(self):
        if self.path != "/api/analyze":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            if length <= 0 or length > 10_000_000:
                raise ValueError("CSV request must contain 1 byte to 10 MB")
            threshold = float(self.headers.get("X-Failure-Threshold", "0.03"))
            if not np.isfinite(threshold) or threshold <= 0:
                raise ValueError("Failure threshold must be positive")
            body = self.rfile.read(length)
            frame = pd.read_csv(io.BytesIO(body))
            missing = sorted(set(REQUIRED) - set(frame.columns))
            if missing:
                raise ValueError("Missing columns: " + ", ".join(missing))
            frame = frame[REQUIRED].copy()
            if frame[["site_id", "variable"]].isna().any().any():
                raise ValueError("Site and channel identifiers must be complete")
            for column in ["site_id", "variable"]:
                frame[column] = frame[column].astype(str).str.strip()
            if frame[["site_id", "variable"]].eq("").any().any():
                raise ValueError("Site and channel identifiers must be nonempty")
            if frame.duplicated(["issue", "datetime", "site_id", "variable"]).any():
                raise ValueError("Forecast rows must be unique by issue, target date, site and channel")
            frame["issue"] = pd.to_datetime(frame.issue)
            frame["datetime"] = pd.to_datetime(frame.datetime)
            for column in ["model", "model_sd", "truth"]:
                frame[column] = pd.to_numeric(frame[column], errors="raise")
            frame["horizon"] = (frame.datetime - frame.issue).dt.days
            if not frame.horizon.between(1, 7).all():
                raise ValueError("Every target date must be 1–7 days after its issue date")
            if not np.isfinite(frame[["model", "model_sd"]].to_numpy()).all() or not np.isfinite(frame.truth.dropna()).all():
                raise ValueError("Predictions, uncertainty and observed outcomes must be finite")
            if (frame.model_sd < 0).any():
                raise ValueError("Forecast standard deviations must be nonnegative")
            frame["day_of_year"] = frame.issue.dt.dayofyear
            frame["issue_month"] = frame.issue.dt.month
            frame["site_code"] = frame.site_id.astype("category").cat.codes
            frame["channel_code"] = frame.variable.astype("category").cat.codes
            resolved = frame[frame.truth.notna()].copy()
            pending = frame[frame.truth.isna()].copy()
            if not pending.empty and pending.issue.min() < resolved.issue.max():
                raise ValueError("Unobserved targets must be on the latest issue date or later")
            resolved["failure"] = ((resolved.model - resolved.truth).abs() > threshold).astype(int)
            issues = sorted(resolved.issue.unique())
            if len(issues) < 10:
                raise ValueError("At least 10 issue dates are required for a temporal holdout")
            cut = issues[int(len(issues) * 0.6)]
            train = resolved[(resolved.issue < cut) & (resolved.datetime < cut)]
            test = resolved[resolved.issue >= cut].copy()
            if train.empty:
                raise ValueError("No resolved training targets remain before the holdout begins")
            if train.failure.nunique() != 2:
                raise ValueError("Resolved training targets must contain failures and nonfailures")
            model = HistGradientBoostingClassifier(max_iter=150, max_leaf_nodes=15, l2_regularization=3, random_state=42)
            model.fit(train[FEATURES], train.failure)
            test["risk"] = model.predict_proba(test[FEATURES])[:, 1]
            replay_site_rate = train.groupby(["site_id", "variable"]).failure.mean()
            replay_month_rate = train.groupby(["site_id", "variable", "issue_month"]).failure.mean()
            replay_fallback = float(train.failure.mean())
            test["historical_rate"] = [
                replay_site_rate.get((site, channel), replay_fallback)
                for site, channel in zip(test.site_id, test.variable)
            ]
            test["historical_monthly_rate"] = [
                replay_month_rate.get((site, channel, month), replay_fallback)
                for site, channel, month in zip(test.site_id, test.variable, test.issue_month)
            ]
            pending_summary = None
            if not pending.empty:
                first_pending_issue = pending.issue.min()
                final_train = resolved[resolved.datetime < first_pending_issue]
                if final_train.failure.nunique() != 2:
                    raise ValueError("Resolved targets before the first pending issue must contain failures and nonfailures")
                live_model = HistGradientBoostingClassifier(max_iter=150, max_leaf_nodes=15, l2_regularization=3, random_state=42)
                live_model.fit(final_train[FEATURES], final_train.failure)
                pending["risk"] = live_model.predict_proba(pending[FEATURES])[:, 1]
                pending_site_rate = final_train.groupby(["site_id", "variable"]).failure.mean()
                pending_month_rate = final_train.groupby(["site_id", "variable", "issue_month"]).failure.mean()
                pending_fallback = float(final_train.failure.mean())
                pending["historical_rate"] = [
                    pending_site_rate.get((site, channel), pending_fallback)
                    for site, channel in zip(pending.site_id, pending.variable)
                ]
                pending["historical_monthly_rate"] = [
                    pending_month_rate.get((site, channel, month), pending_fallback)
                    for site, channel, month in zip(pending.site_id, pending.variable, pending.issue_month)
                ]
                pending_summary = {
                    "pending_rows": int(len(pending)),
                    "pending_issues": int(pending.issue.nunique()),
                    "train_rows": int(len(final_train)),
                    "train_last_target": str(final_train.datetime.max().date()),
                    "first_pending_issue": str(first_pending_issue.date()),
                }
            has_test_classes = test.failure.nunique() == 2
            result = {
                "summary": {
                    "source": "User supplied forecast log; analyzed locally",
                    "input_sha256": hashlib.sha256(body).hexdigest(),
                    "threshold": threshold,
                    "train_rows": int(len(train)),
                    "test_rows": int(len(test)),
                    "train_last_issue": str(train.issue.max().date()),
                    "test_first_issue": str(test.issue.min().date()),
                    "test_failures": int(test.failure.sum()),
                    "average_precision": {
                        "AI risk": float(average_precision_score(test.failure, test.risk)) if has_test_classes else None,
                        "Uncertainty baseline": float(average_precision_score(test.failure, test.model_sd)) if has_test_classes else None,
                    },
                },
                "records": [],
                "pending_summary": pending_summary,
                "pending_records": [],
            }
            for row in test.itertuples():
                result["records"].append({
                    "issue": str(row.issue.date()), "datetime": str(row.datetime.date()),
                    "site_id": row.site_id, "variable": row.variable,
                    "horizon": int(row.horizon), "model": round(float(row.model), 5),
                    "model_sd": round(float(row.model_sd), 5),
                    "historical_rate": round(float(row.historical_rate), 5),
                    "historical_monthly_rate": round(float(row.historical_monthly_rate), 5),
                    "truth": round(float(row.truth), 5),
                    "abs_error": round(float(abs(row.model - row.truth)), 5),
                    "failure": int(row.failure), "risk": round(float(row.risk), 5),
                })
            for row in pending.itertuples():
                result["pending_records"].append({
                    "issue": str(row.issue.date()), "datetime": str(row.datetime.date()),
                    "site_id": row.site_id, "variable": row.variable,
                    "horizon": int(row.horizon), "model": round(float(row.model), 5),
                    "model_sd": round(float(row.model_sd), 5),
                    "historical_rate": round(float(row.historical_rate), 5),
                    "historical_monthly_rate": round(float(row.historical_monthly_rate), 5),
                    "truth": None,
                    "abs_error": None, "failure": None, "risk": round(float(row.risk), 5),
                })
            self.reply(200, result)
        except (ValueError, TypeError, pd.errors.ParserError, pd.errors.EmptyDataError) as exc:
            self.reply(400, {"error": str(exc)})

    def reply(self, code, payload):
        content = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)


if __name__ == "__main__":
    print("Faultline at http://127.0.0.1:8791", flush=True)
    ThreadingHTTPServer(("127.0.0.1", 8791), Handler).serve_forever()
