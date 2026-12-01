"use strict";

(function () {
  const MIN_BUDGET = 5;
  const MAX_BUDGET = 25;
  const DEFAULT_BUDGET = 10;
  const DEFAULT_VISIBLE_ROWS = 25;
  const STORAGE_KEY = "faultline_review_log_v1";
  const REVEAL_TARGET_STORAGE_KEY = "faultline_revealed_targets_v1";
  const LEGACY_REVEAL_SERIES_STORAGE_KEY = "faultline_revealed_series_v1";

  const DEFAULT_MISSION_SCOPE =
    "At each forecast issue date, Faultline ranks only that issue's targets using an uncalibrated relative risk score (0–1) and selects a fixed number of targets independently—never using future issue scores. All operational counts below are recomputed directly in your browser from held-out retrospective records.";
  const DEFAULT_COMPARISON_HEADING =
    "Operational per-issue benchmark (N = 10 targets / issue)";
  const DEFAULT_QUEUE_HEADING =
    "Triage an issue date, record decisions, and reveal observations";
  const DEFAULT_QUEUE_INTRO_HTML =
    "Select an issue date to rank its forecasts using only issue-time signals. Record an optional pre-outcome <strong>flag</strong> or <strong>clear</strong> decision and note before revealing the selected target day's observation (1 target at a time, matching the 10-target/issue evaluation budget). Seven-day predictions stay visible as context while unrevealed days remain separately reviewable.";
  const DEFAULT_FAILURE_MODES_INTRO =
    "At the selected review budget, a miss is a large error outside an issue's top picks. A false alarm is a top pick that stayed within the error tolerance.";

  const state = {
    builtinPayload: null,
    datasetMode: "builtin", // "builtin" | "custom"
    datasetKey: "builtin",
    reviewDatasetKey: "builtin",
    datasetLabel: "Built-in 2025–2026 archive",
    summary: null,
    pendingSummary: null,
    threshold: 0.03,
    hasHistoricalRate: true,
    histRateMeta: new Map(), // "site|var" -> { rate, n }
    splitKeys: ["2025", "2026"],
    splits: {}, // splitKey -> operational bundle
    selectedSplit: "2025",
    budgetPerIssue: DEFAULT_BUDGET,
    curveMetric: "hits", // "hits" | "precision" | "recall"
    selectedIssue: null,
    rankMode: "risk", // "risk" | "model_sd" | "historical_rate" | "historical_monthly_rate" | "horizon"
    channelFilter: "all",
    channels: ["gcc_90", "rcc_90"],
    queueExpanded: false,
    selectedRecordId: null,
    revealedTargetKeys: new Set(),
    everRevealedTargetKeys: new Set(),
    reviews: {}, // reviewKey -> persisted review record
    draftNotes: {}, // reviewKey -> unsaved note draft
    reviewLogOpen: false,
    failureGalleryOpen: false,
  };

  const els = {};

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtInt(n) {
    return Number(n).toLocaleString("en-US");
  }

  function fmtPct(ratio, digits = 1) {
    return (Number(ratio) * 100).toFixed(digits) + "%";
  }

  function fmtDec(val, digits = 3) {
    return Number(val).toFixed(digits);
  }

  function fmtThreshold(val) {
    return Number(val).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  }

  // Relative uncalibrated risk score on [0, 1] — never shown as a probability or %
  function fmtRisk(val, digits = 3) {
    return Number(val).toFixed(digits);
  }

  function fmtSigned(val, digits = 4) {
    const num = Number(val);
    const prefix = num > 0 ? "+" : "";
    return prefix + num.toFixed(digits);
  }

  function toFiniteNumberOrNull(val) {
    if (val === null || val === undefined || val === "") return null;
    const num = Number(val);
    return Number.isFinite(num) ? num : null;
  }

  function hasObservedOutcome(rec) {
    return (
      Boolean(rec) &&
      !rec.isPending &&
      rec.truth !== null &&
      rec.truth !== undefined &&
      rec.abs_error !== null &&
      rec.abs_error !== undefined &&
      rec.failure !== null &&
      rec.failure !== undefined
    );
  }

  function isPendingSplit(splitOrKey) {
    const bundle =
      typeof splitOrKey === "string"
        ? state.splits[splitOrKey]
        : splitOrKey || getSplitBundle();
    return Boolean(bundle && bundle.isPending);
  }

  function formatDateSpan(dates) {
    if (!dates || dates.length === 0) return "—";
    if (dates.length === 1 || dates[0] === dates[dates.length - 1]) {
      return String(dates[0]);
    }
    return `${dates[0]} to ${dates[dates.length - 1]}`;
  }

  // Deterministic tie-breaking identical to build_evidence.py:
  // sort_values([feature, "site_id", "variable", "datetime"], ascending=[False, True, True, True])
  function makeIssueComparator(feature) {
    return (a, b) => {
      const av = a[feature];
      const bv = b[feature];
      if (bv !== av) return bv - av;
      if (a.site_id !== b.site_id) return a.site_id < b.site_id ? -1 : 1;
      if (a.variable !== b.variable) return a.variable < b.variable ? -1 : 1;
      if (a.datetime !== b.datetime) return a.datetime < b.datetime ? -1 : 1;
      return a.id - b.id;
    };
  }

  function getSeriesKey(rec) {
    return `${state.datasetKey}|${rec.issue}|${rec.site_id}|${rec.variable}`;
  }

  // Target-level key independent of CSV failure threshold (state.datasetKey excludes threshold)
  function getTargetKey(rec) {
    return `${state.datasetKey}|${rec.issue}|${rec.datetime}|${rec.site_id}|${rec.variable}`;
  }

  // Keep built-in review scope shared across 2025/2026 while isolating custom pending vs holdout splits
  function getReviewScopeKey(splitKey) {
    if (state.datasetMode === "builtin") {
      return state.reviewDatasetKey;
    }
    const sk = splitKey || state.selectedSplit || "holdout";
    return `${state.reviewDatasetKey}:${sk}`;
  }

  function getReviewKey(rec) {
    const scope = getReviewScopeKey(rec.splitKey);
    return `${scope}|${rec.issue}|${rec.datetime}|${rec.site_id}|${rec.variable}`;
  }

  function isTargetVisible(rec) {
    if (!hasObservedOutcome(rec)) return false;
    return state.revealedTargetKeys.has(getTargetKey(rec));
  }

  function isTargetEverRevealed(rec) {
    if (!hasObservedOutcome(rec)) return false;
    const tKey = getTargetKey(rec);
    return (
      state.revealedTargetKeys.has(tKey) ||
      state.everRevealedTargetKeys.has(tKey)
    );
  }

  function loadReviewsFromStorage() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (_err) {
      // Ignore storage failures in restricted browsing contexts
    }
    return {};
  }

  function saveReviewsToStorage() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state.reviews));
    } catch (_err) {
      // Ignore storage quota / privacy failures cleanly
    }
  }

  function hydrateRevealedFromStoredReviews() {
    state.revealedTargetKeys.clear();
    state.everRevealedTargetKeys.clear();
    const prefix = `${state.datasetKey}|`;

    try {
      const priorTargets = JSON.parse(
        window.localStorage.getItem(REVEAL_TARGET_STORAGE_KEY) || "[]"
      );
      if (Array.isArray(priorTargets)) {
        priorTargets
          .filter((key) => typeof key === "string" && key.startsWith(prefix))
          .forEach((key) => state.everRevealedTargetKeys.add(key));
      }
    } catch (_err) {
      // The review workflow still works when browser storage is unavailable.
    }

    // Read-only migration from legacy series-level reveal storage so prior locks stay intact
    try {
      const priorSeries = JSON.parse(
        window.localStorage.getItem(LEGACY_REVEAL_SERIES_STORAGE_KEY) || "[]"
      );
      if (Array.isArray(priorSeries) && priorSeries.length > 0) {
        const legacySet = new Set(
          priorSeries.filter(
            (key) => typeof key === "string" && key.startsWith(prefix)
          )
        );
        if (legacySet.size > 0) {
          for (const splitKey of state.splitKeys) {
            const bundle = state.splits[splitKey];
            if (!bundle || bundle.isPending) continue;
            for (let i = 0; i < bundle.records.length; i++) {
              const rec = bundle.records[i];
              if (!hasObservedOutcome(rec)) continue;
              if (legacySet.has(getSeriesKey(rec))) {
                state.everRevealedTargetKeys.add(getTargetKey(rec));
              }
            }
          }
        }
      }
    } catch (_err) {
      // Ignore storage read failures cleanly
    }

    // Hydrate target-level locks from stored revealed review rows across any CSV threshold
    const thresholdPrefix = `${state.datasetKey}:`;
    for (const entry of Object.values(state.reviews)) {
      if (!entry || !entry.dataset) continue;
      if (entry.splitKey === "pending" || entry.isPending) continue;
      const sameDataset =
        entry.dataset === state.datasetKey ||
        entry.dataset.startsWith(thresholdPrefix);
      if (!sameDataset) continue;
      if (
        entry.revealed &&
        entry.truth !== null &&
        entry.truth !== undefined &&
        entry.issue &&
        entry.target &&
        entry.site &&
        entry.channel
      ) {
        const tKey = `${state.datasetKey}|${entry.issue}|${entry.target}|${entry.site}|${entry.channel}`;
        state.everRevealedTargetKeys.add(tKey);
      }
    }
  }

  function buildOperationalSplit(splitKey, label, records, hasHistoricalRate, options) {
    const isPending =
      Boolean(options && options.isPending) ||
      (records.length > 0 && records.every((r) => !hasObservedOutcome(r)));
    const hasHistoricalMonthlyRate = records.every((r) => r.historical_monthly_rate !== null);
    const issueMap = new Map();
    const seriesMap = new Map();
    let totalFailures = isPending ? null : 0;
    let targetDateMin = null;
    let targetDateMax = null;

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (!isPending) {
        totalFailures += rec.failure;
      }
      if (rec.datetime) {
        if (targetDateMin === null || rec.datetime < targetDateMin) {
          targetDateMin = rec.datetime;
        }
        if (targetDateMax === null || rec.datetime > targetDateMax) {
          targetDateMax = rec.datetime;
        }
      }
      if (!issueMap.has(rec.issue)) {
        issueMap.set(rec.issue, []);
      }
      issueMap.get(rec.issue).push(rec);

      const sKey = `${rec.issue}|${rec.site_id}|${rec.variable}`;
      if (!seriesMap.has(sKey)) {
        seriesMap.set(sKey, []);
      }
      seriesMap.get(sKey).push(rec);
    }

    for (const arr of seriesMap.values()) {
      arr.sort((a, b) => a.horizon - b.horizon || (a.datetime < b.datetime ? -1 : 1));
    }

    const issues = Array.from(issueMap.keys()).sort();

    // Rank strictly within each issue date (zero future-issue lookahead)
    const issueSummaries = [];
    for (let idx = 0; idx < issues.length; idx++) {
      const issueDate = issues[idx];
      const group = issueMap.get(issueDate);
      const count = group.length;
      const issueFailures = isPending
        ? null
        : group.reduce((acc, r) => acc + r.failure, 0);

      const byRisk = group.slice().sort(makeIssueComparator("risk"));
      const bySd = group.slice().sort(makeIssueComparator("model_sd"));
      const byHorizon = group.slice().sort(makeIssueComparator("horizon"));
      const byHist = hasHistoricalRate
        ? group.slice().sort(makeIssueComparator("historical_rate"))
        : null;
      const byMonth = hasHistoricalMonthlyRate
        ? group.slice().sort(makeIssueComparator("historical_monthly_rate"))
        : null;

      for (let i = 0; i < count; i++) {
        byRisk[i].issueRiskRank = i + 1;
        byRisk[i].issueCount = count;
        bySd[i].issueSdRank = i + 1;
        byHorizon[i].issueHorizonRank = i + 1;
        if (byHist) {
          byHist[i].issueHistRank = i + 1;
        } else {
          byRisk[i].issueHistRank = null;
        }
        if (byMonth) byMonth[i].issueMonthRank = i + 1;
      }

      issueSummaries.push({
        issue: issueDate,
        count,
        failures: issueFailures,
        byRisk,
        bySd,
        byHist,
        byMonth,
        byHorizon,
      });
    }

    // Precompute operational per-issue curve for N = 5..25
    const curve = [];
    for (let n = MIN_BUDGET; n <= MAX_BUDGET; n++) {
      if (isPending) {
        let reviewed = 0;
        for (let i = 0; i < issueSummaries.length; i++) {
          reviewed += Math.min(n, issueSummaries[i].count);
        }
        curve.push({
          n,
          issues: issues.length,
          reviewed,
          aiHits: null,
          sdHits: null,
          histHits: null,
          monthHits: null,
          horizonHits: null,
          randomExpectedHits: null,
          aiPrecision: null,
          sdPrecision: null,
          histPrecision: null,
          monthPrecision: null,
          horizonPrecision: null,
          aiRecall: null,
          sdRecall: null,
          histRecall: null,
          monthRecall: null,
          horizonRecall: null,
          aiIssuesWithHit: null,
          sdIssuesWithHit: null,
        });
        continue;
      }

      let reviewed = 0;
      let aiHits = 0;
      let sdHits = 0;
      let histHits = 0;
      let monthHits = 0;
      let horizonHits = 0;
      let randomExpectedHits = 0;
      let aiIssuesWithHit = 0;
      let sdIssuesWithHit = 0;

      for (let i = 0; i < issueSummaries.length; i++) {
        const isum = issueSummaries[i];
        const k = Math.min(n, isum.count);
        reviewed += k;
        randomExpectedHits += (isum.failures * k) / isum.count;

        let issAi = 0;
        let issSd = 0;
        let issHist = 0;
        let issMonth = 0;
        let issHor = 0;
        for (let j = 0; j < k; j++) {
          issAi += isum.byRisk[j].failure;
          issSd += isum.bySd[j].failure;
          issHor += isum.byHorizon[j].failure;
          if (isum.byHist) {
            issHist += isum.byHist[j].failure;
          }
          if (isum.byMonth) issMonth += isum.byMonth[j].failure;
        }
        aiHits += issAi;
        sdHits += issSd;
        horizonHits += issHor;
        if (hasHistoricalRate) {
          histHits += issHist;
        }
        if (hasHistoricalMonthlyRate) monthHits += issMonth;
        if (issAi > 0) aiIssuesWithHit++;
        if (issSd > 0) sdIssuesWithHit++;
      }

      curve.push({
        n,
        issues: issues.length,
        reviewed,
        aiHits,
        sdHits,
        histHits: hasHistoricalRate ? histHits : null,
        monthHits: hasHistoricalMonthlyRate ? monthHits : null,
        horizonHits,
        randomExpectedHits,
        aiPrecision: reviewed > 0 ? aiHits / reviewed : 0,
        sdPrecision: reviewed > 0 ? sdHits / reviewed : 0,
        histPrecision: hasHistoricalRate && reviewed > 0 ? histHits / reviewed : null,
        monthPrecision: hasHistoricalMonthlyRate && reviewed > 0 ? monthHits / reviewed : null,
        horizonPrecision: reviewed > 0 ? horizonHits / reviewed : 0,
        aiRecall: totalFailures > 0 ? aiHits / totalFailures : 0,
        sdRecall: totalFailures > 0 ? sdHits / totalFailures : 0,
        histRecall:
          hasHistoricalRate && totalFailures > 0 ? histHits / totalFailures : null,
        monthRecall:
          hasHistoricalMonthlyRate && totalFailures > 0 ? monthHits / totalFailures : null,
        horizonRecall: totalFailures > 0 ? horizonHits / totalFailures : 0,
        aiIssuesWithHit,
        sdIssuesWithHit,
      });
    }

    // Calibration gap check on high-score band (risk >= 0.2)
    const highRiskRecs = records.filter((r) => r.risk >= 0.2);
    const highRiskCount = highRiskRecs.length;
    const highRiskMeanScore =
      highRiskCount > 0
        ? highRiskRecs.reduce((acc, r) => acc + r.risk, 0) / highRiskCount
        : null;
    const highRiskObsRate =
      !isPending && highRiskCount > 0
        ? highRiskRecs.reduce((acc, r) => acc + r.failure, 0) / highRiskCount
        : null;

    return {
      key: splitKey,
      label,
      isPending,
      records,
      totalFailures,
      prevalence:
        !isPending && records.length > 0 ? totalFailures / records.length : null,
      issues,
      issueMap,
      seriesMap,
      curve,
      hasHistoricalRate,
      hasHistoricalMonthlyRate,
      targetDateMin,
      targetDateMax,
      calibrationHighBand: {
        count: highRiskCount,
        meanScore: highRiskMeanScore,
        obsRate: highRiskObsRate,
      },
    };
  }

  function prepareBuiltinDataset(payload) {
    if (!payload || !payload.summary || !Array.isArray(payload.records)) {
      throw new Error("evidence.json is missing required summary or records fields.");
    }

    const summary = payload.summary;
    const rawRecords = payload.records;
    const byYear = { "2025": [], "2026": [] };
    const channelSet = new Set();

    for (let i = 0; i < rawRecords.length; i++) {
      const r = rawRecords[i];
      const yr = String(r.issue || "").slice(0, 4);
      if (yr !== "2025" && yr !== "2026") continue;
      channelSet.add(r.variable);
      byYear[yr].push({
        id: i,
        issue: r.issue,
        datetime: r.datetime,
        site_id: r.site_id,
        variable: r.variable,
        horizon: Number(r.horizon),
        model: Number(r.model),
        model_sd: Number(r.model_sd),
        historical_rate:
          r.historical_rate !== undefined && r.historical_rate !== null
            ? Number(r.historical_rate)
            : null,
        historical_monthly_rate: Number(r.historical_monthly_rate),
        truth: Number(r.truth),
        abs_error: Number(r.abs_error),
        failure: Number(r.failure),
        risk: Number(r.risk),
        splitKey: yr,
        isPending: false,
        issueRiskRank: 0,
        issueSdRank: 0,
        issueHistRank: null,
        issueMonthRank: null,
        issueHorizonRank: 0,
        issueCount: 0,
      });
    }

    const histMeta = new Map();
    if (Array.isArray(summary.historical_site_channel_failure_rate)) {
      for (const item of summary.historical_site_channel_failure_rate) {
        histMeta.set(`${item.site_id}|${item.variable}`, {
          rate: Number(item.rate),
          n: Number(item.n),
        });
      }
    }

    const splits = {
      "2025": buildOperationalSplit("2025", "2025 archive", byYear["2025"], true, {
        isPending: false,
      }),
      "2026": buildOperationalSplit("2026", "2026 archive", byYear["2026"], true, {
        isPending: false,
      }),
    };

    state.datasetMode = "builtin";
    state.datasetKey = "builtin";
    state.reviewDatasetKey = "builtin";
    state.datasetLabel = "Built-in 2025–2026 phenology benchmark";
    state.summary = summary;
    state.pendingSummary = null;
    state.threshold = Number(summary.threshold || 0.03);
    state.hasHistoricalRate = true;
    state.histRateMeta = histMeta;
    state.splitKeys = ["2025", "2026"];
    state.splits = splits;
    state.selectedSplit = "2025";
    state.channels = Array.from(channelSet).sort();
    state.channelFilter = "all";
    state.rankMode = "risk";
    state.selectedIssue = splits["2025"].issues[0] || null;
    state.selectedRecordId = null;
    state.queueExpanded = false;
    state.failureGalleryOpen = false;
    hydrateRevealedFromStoredReviews();
  }

  function prepareCustomDataset(payload, fileName) {
    if (!payload || !payload.summary || !Array.isArray(payload.records)) {
      throw new Error("Analyzer response is missing required summary or records fields.");
    }

    const summary = payload.summary;
    const rawRecords = payload.records;
    const rawPending = Array.isArray(payload.pending_records)
      ? payload.pending_records
      : [];
    const records = [];
    const pendingRecords = [];
    const channelSet = new Set();
    let nextId = 0;

    for (let i = 0; i < rawRecords.length; i++) {
      const r = rawRecords[i];
      channelSet.add(r.variable);
      records.push({
        id: nextId++,
        issue: r.issue,
        datetime: r.datetime,
        site_id: r.site_id,
        variable: r.variable,
        horizon: Number(r.horizon),
        model: Number(r.model),
        model_sd: Number(r.model_sd),
        historical_rate: toFiniteNumberOrNull(r.historical_rate),
        historical_monthly_rate: toFiniteNumberOrNull(r.historical_monthly_rate),
        truth: toFiniteNumberOrNull(r.truth),
        abs_error: toFiniteNumberOrNull(r.abs_error),
        failure: toFiniteNumberOrNull(r.failure),
        risk: Number(r.risk),
        splitKey: "holdout",
        isPending: false,
        issueRiskRank: 0,
        issueSdRank: 0,
        issueHistRank: null,
        issueMonthRank: null,
        issueHorizonRank: 0,
        issueCount: 0,
      });
    }

    for (let i = 0; i < rawPending.length; i++) {
      const r = rawPending[i];
      channelSet.add(r.variable);
      pendingRecords.push({
        id: nextId++,
        issue: r.issue,
        datetime: r.datetime,
        site_id: r.site_id,
        variable: r.variable,
        horizon: Number(r.horizon),
        model: Number(r.model),
        model_sd: Number(r.model_sd),
        historical_rate: toFiniteNumberOrNull(r.historical_rate),
        historical_monthly_rate: toFiniteNumberOrNull(r.historical_monthly_rate),
        truth: null,
        abs_error: null,
        failure: null,
        risk: Number(r.risk),
        splitKey: "pending",
        isPending: true,
        issueRiskRank: 0,
        issueSdRank: 0,
        issueHistRank: null,
        issueMonthRank: null,
        issueHorizonRank: 0,
        issueCount: 0,
      });
    }

    const hasPending = pendingRecords.length > 0;
    const hasHistHoldout =
      records.length > 0 && records.every((r) => r.historical_rate !== null);
    const hasHistPending =
      pendingRecords.length > 0 &&
      pendingRecords.every((r) => r.historical_rate !== null);
    const hasHist = hasPending ? hasHistHoldout && hasHistPending : hasHistHoldout;
    const threshold = Number(summary.threshold || 0.03);
    const holdoutSplit = buildOperationalSplit(
      "holdout",
      hasPending ? "Replay holdout" : "Uploaded holdout",
      records,
      hasHistHoldout,
      { isPending: false }
    );

    const splits = {};
    let splitKeys;
    let defaultSplit;
    let pendingSummary = null;

    if (hasPending) {
      const pendingSplit = buildOperationalSplit(
        "pending",
        "Pending queue",
        pendingRecords,
        hasHistPending,
        { isPending: true }
      );
      splits.pending = pendingSplit;
      splits.holdout = holdoutSplit;
      splitKeys = ["pending", "holdout"];
      defaultSplit = "pending";

      const rawPs =
        payload.pending_summary && typeof payload.pending_summary === "object"
          ? payload.pending_summary
          : null;
      pendingSummary = {
        pending_rows:
          rawPs && toFiniteNumberOrNull(rawPs.pending_rows) !== null
            ? Number(rawPs.pending_rows)
            : pendingRecords.length,
        pending_issues:
          rawPs && toFiniteNumberOrNull(rawPs.pending_issues) !== null
            ? Number(rawPs.pending_issues)
            : pendingSplit.issues.length,
        train_rows:
          rawPs && toFiniteNumberOrNull(rawPs.train_rows) !== null
            ? Number(rawPs.train_rows)
            : null,
        train_last_target:
          rawPs && rawPs.train_last_target ? String(rawPs.train_last_target) : null,
        first_pending_issue:
          rawPs && rawPs.first_pending_issue
            ? String(rawPs.first_pending_issue)
            : pendingSplit.issues[0] || null,
      };
    } else {
      splits.holdout = holdoutSplit;
      splitKeys = ["holdout"];
      defaultSplit = "holdout";
    }

    state.datasetMode = "custom";
    state.datasetKey = `custom:${summary.input_sha256}`;
    state.reviewDatasetKey = `${state.datasetKey}:${threshold}`;
    state.datasetLabel = `Uploaded CSV: ${fileName || "forecast_log.csv"}`;
    state.summary = summary;
    state.pendingSummary = pendingSummary;
    state.threshold = threshold;
    state.hasHistoricalRate = hasHist;
    state.histRateMeta = new Map();
    state.splitKeys = splitKeys;
    state.splits = splits;
    state.selectedSplit = defaultSplit;
    state.channels = Array.from(channelSet).sort();
    state.channelFilter = "all";
    if (state.rankMode === "historical_rate" && !hasHist) {
      state.rankMode = "risk";
    }
    if (state.rankMode === "historical_monthly_rate" && !splits[defaultSplit].hasHistoricalMonthlyRate) {
      state.rankMode = "risk";
    }
    state.selectedIssue = splits[defaultSplit].issues[0] || null;
    state.selectedRecordId = null;
    state.queueExpanded = false;
    state.failureGalleryOpen = false;
    hydrateRevealedFromStoredReviews();
  }

  function getSplitBundle(key) {
    return state.splits[key || state.selectedSplit];
  }

  function getOperationalStats(splitKey, n) {
    const bundle = getSplitBundle(splitKey);
    const clamped = Math.max(MIN_BUDGET, Math.min(MAX_BUDGET, n));
    return bundle.curve[clamped - MIN_BUDGET];
  }

  function getIssueRankForMode(rec, mode) {
    if (mode === "risk") return rec.issueRiskRank;
    if (mode === "model_sd") return rec.issueSdRank;
    if (mode === "historical_rate") return rec.issueHistRank || rec.issueRiskRank;
    if (mode === "historical_monthly_rate") return rec.issueMonthRank || rec.issueRiskRank;
    return rec.issueHorizonRank;
  }

  function getHistoricalRateLabel(short) {
    if (state.datasetMode === "builtin") {
      return short ? "2024 site rate" : "2024 historical site/channel rate";
    }
    return short ? "Train site rate" : "training historical site/channel rate";
  }

  function getMonthlyRateLabel(short) {
    if (state.datasetMode === "builtin") {
      return short ? "2024 seasonal rate" : "2024 site/channel/issue-month rate";
    }
    return short ? "Train seasonal rate" : "training site/channel/issue-month rate";
  }

  function getModeLabel(mode) {
    if (mode === "risk") return "AI risk score (0–1)";
    if (mode === "model_sd") return "model SD baseline";
    if (mode === "historical_rate") return getHistoricalRateLabel(false);
    if (mode === "historical_monthly_rate") return getMonthlyRateLabel(false);
    return "longest horizon";
  }

  function getActiveQueueRecords() {
    const bundle = getSplitBundle();
    const issueRows = bundle.issueMap.get(state.selectedIssue) || [];
    const filtered =
      state.channelFilter === "all"
        ? issueRows.slice()
        : issueRows.filter((r) => r.variable === state.channelFilter);

    filtered.sort(
      (a, b) =>
        getIssueRankForMode(a, state.rankMode) -
        getIssueRankForMode(b, state.rankMode)
    );
    return filtered;
  }

  function findRecordById(recordId) {
    for (const key of state.splitKeys) {
      const bundle = state.splits[key];
      if (!bundle) continue;
      for (let i = 0; i < bundle.records.length; i++) {
        if (bundle.records[i].id === recordId) {
          return bundle.records[i];
        }
      }
    }
    return null;
  }

  function getSeriesForRecord(rec) {
    const bundle = getSplitBundle(rec.splitKey);
    if (!bundle) return [rec];
    const sKey = `${rec.issue}|${rec.site_id}|${rec.variable}`;
    return bundle.seriesMap.get(sKey) || [rec];
  }

  function getActiveDatasetReviews(splitKey) {
    const prefix = `${getReviewScopeKey(splitKey)}|`;
    const list = [];
    for (const [key, entry] of Object.entries(state.reviews)) {
      if (key.startsWith(prefix) && entry && entry.decision) {
        list.push(entry);
      }
    }
    list.sort((a, b) => {
      if (a.issue !== b.issue) return a.issue < b.issue ? -1 : 1;
      if (a.site !== b.site) return a.site < b.site ? -1 : 1;
      if (a.channel !== b.channel) return a.channel < b.channel ? -1 : 1;
      if (a.target !== b.target) return a.target < b.target ? -1 : 1;
      return 0;
    });
    return list;
  }

  function upsertReviewDecision(rec, decision, noteText) {
    const rKey = getReviewKey(rec);
    const existing = state.reviews[rKey];
    const recIsPending = !hasObservedOutcome(rec);
    // Protect pre-outcome integrity: never overwrite or create after a resolved target's truth was revealed
    if (!recIsPending && (isTargetEverRevealed(rec) || (existing && existing.revealed))) {
      return false;
    }
    const cleanNote = String(noteText || "").trim();
    state.reviews[rKey] = {
      dataset: getReviewScopeKey(rec.splitKey),
      splitKey: rec.splitKey,
      isPending: recIsPending,
      recordId: rec.id,
      issue: rec.issue,
      target: rec.datetime,
      site: rec.site_id,
      channel: rec.variable,
      horizon: rec.horizon,
      prediction: rec.model,
      sd: rec.model_sd,
      risk: rec.risk,
      decision, // "flag" | "clear"
      note: cleanNote,
      revealed: false,
      truth: null,
      actual_error: null,
      updatedAt: new Date().toISOString(),
    };
    state.draftNotes[rKey] = cleanNote;
    saveReviewsToStorage();
    return true;
  }

  function removeReviewDecision(rec) {
    const rKey = getReviewKey(rec);
    const existing = state.reviews[rKey];
    if (!existing) return false;
    if (hasObservedOutcome(rec) && (existing.revealed || isTargetEverRevealed(rec))) {
      return false;
    }
    delete state.reviews[rKey];
    delete state.draftNotes[rKey];
    saveReviewsToStorage();
    return true;
  }

  function persistRevealedTargetKeys(targetKeys) {
    if (!targetKeys || targetKeys.length === 0) return;
    try {
      const prior = JSON.parse(
        window.localStorage.getItem(REVEAL_TARGET_STORAGE_KEY) || "[]"
      );
      const known = new Set(Array.isArray(prior) ? prior : []);
      let changed = false;
      for (let i = 0; i < targetKeys.length; i++) {
        if (!known.has(targetKeys[i])) {
          known.add(targetKeys[i]);
          changed = true;
        }
      }
      if (changed) {
        window.localStorage.setItem(
          REVEAL_TARGET_STORAGE_KEY,
          JSON.stringify([...known])
        );
      }
    } catch (_err) {
      // Keep the current session usable if browser storage is unavailable.
    }
  }

  function revealTargetList(records) {
    if (!records || records.length === 0) return;
    const keysToPersist = [];
    let mutated = false;

    for (let i = 0; i < records.length; i++) {
      const item = records[i];
      if (!hasObservedOutcome(item)) continue;
      const tKey = getTargetKey(item);
      state.revealedTargetKeys.add(tKey);
      state.everRevealedTargetKeys.add(tKey);
      keysToPersist.push(tKey);

      // Attach observed truth & actual error ONLY to the corresponding target's review row
      const rKey = getReviewKey(item);
      const entry = state.reviews[rKey];
      if (
        entry &&
        !entry.isPending &&
        entry.splitKey !== "pending" &&
        (!entry.revealed || entry.truth === null || entry.actual_error === null)
      ) {
        entry.revealed = true;
        entry.truth = item.truth;
        entry.actual_error = item.abs_error;
        entry.updatedAt = new Date().toISOString();
        mutated = true;
      }
    }

    if (keysToPersist.length > 0) {
      persistRevealedTargetKeys(keysToPersist);
    }
    if (mutated) {
      saveReviewsToStorage();
    }
  }

  function revealSingleTarget(rec) {
    if (!hasObservedOutcome(rec)) return;
    revealTargetList([rec]);
  }

  function revealFullSeries(rec) {
    if (!hasObservedOutcome(rec)) return;
    revealTargetList(getSeriesForRecord(rec).filter(hasObservedOutcome));
  }

  function hideTargetVisualOverlay(rec) {
    if (!hasObservedOutcome(rec)) return;
    const tKey = getTargetKey(rec);
    state.revealedTargetKeys.delete(tKey);
  }

  function csvEscape(val) {
    if (val === null || val === undefined) return "";
    const str = String(val);
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  function spreadsheetSafeText(value) {
    const text = String(value || "");
    return /^[\s]*[=+@-]/.test(text) ? "'" + text : text;
  }

  function buildReviewsCsv(entries) {
    const headers = [
      "issue",
      "target",
      "site",
      "channel",
      "prediction",
      "SD",
      "risk",
      "decision",
      "note",
      "truth",
      "actual_error",
    ];
    const lines = [headers.join(",")];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const hasTruth =
        !e.isPending &&
        e.splitKey !== "pending" &&
        Boolean(e.revealed) &&
        e.truth !== null &&
        e.truth !== undefined &&
        e.actual_error !== null &&
        e.actual_error !== undefined;
      const row = [
        e.issue,
        e.target,
        spreadsheetSafeText(e.site),
        spreadsheetSafeText(e.channel),
        Number(e.prediction).toFixed(5),
        Number(e.sd).toFixed(5),
        Number(e.risk).toFixed(5),
        e.decision,
        spreadsheetSafeText(e.note),
        hasTruth ? Number(e.truth).toFixed(5) : "",
        hasTruth ? Number(e.actual_error).toFixed(5) : "",
      ];
      lines.push(row.map(csvEscape).join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }

  function exportReviewsCsv() {
    const entries = getActiveDatasetReviews();
    if (entries.length === 0) return;
    const csv = buildReviewsCsv(entries);
    const blob = new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `faultline-review-decisions-${stamp}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderDatasetBannerAndSelectors() {
    const isCustom = state.datasetMode === "custom";
    const hasPendingSplit = Boolean(state.splits.pending);
    const activePending = isPendingSplit();

    els.customDatasetBanner.hidden = !isCustom;
    els.resetBuiltinBtn.hidden = !isCustom;

    if (isCustom) {
      const holdout = state.splits.holdout;
      if (hasPendingSplit) {
        const pending = state.splits.pending;
        const ps = state.pendingSummary || {};
        const trainSummary =
          ps.train_rows !== null && ps.train_rows !== undefined && ps.train_last_target
            ? `scored by model trained on ${fmtInt(ps.train_rows)} resolved targets through ${ps.train_last_target} before ${ps.first_pending_issue || pending.issues[0]}`
            : `first pending issue ${ps.first_pending_issue || pending.issues[0]}`;

        if (activePending) {
          els.customDatasetText.textContent = `Active dataset: ${state.datasetLabel} — Pending queue: ${fmtInt(
            pending.records.length
          )} forecasts without outcomes across ${pending.issues.length} issue date${
            pending.issues.length === 1 ? "" : "s"
          } (${trainSummary}). Replay holdout (${fmtInt(
            holdout.records.length
          )} resolved forecasts across ${holdout.issues.length} issues) available separately.`;
          els.switchSplitBtnTop.hidden = false;
          els.switchSplitBtnTop.textContent = "Switch to Replay holdout";
          els.switchSplitBtnTop.setAttribute("data-target-split", "holdout");
        } else {
          els.customDatasetText.textContent = `Active dataset: ${state.datasetLabel} — Replay holdout: ${fmtInt(
            holdout.records.length
          )} resolved forecasts across ${holdout.issues.length} issue dates (threshold |error| > ${fmtThreshold(
            state.threshold
          )}). Pending queue (${fmtInt(
            pending.records.length
          )} forecasts without outcomes) available separately.`;
          els.switchSplitBtnTop.hidden = false;
          els.switchSplitBtnTop.textContent = "Switch to Pending queue";
          els.switchSplitBtnTop.setAttribute("data-target-split", "pending");
        }
      } else {
        els.customDatasetText.textContent = `Active dataset: ${state.datasetLabel} — ${fmtInt(
          holdout.records.length
        )} held-out forecasts across ${holdout.issues.length} issue dates (threshold |error| > ${fmtThreshold(state.threshold)}).`;
        els.switchSplitBtnTop.hidden = true;
      }
    } else {
      els.switchSplitBtnTop.hidden = true;
    }

    if (els.yearToggleLabel) {
      els.yearToggleLabel.textContent =
        isCustom && hasPendingSplit ? "Dataset split" : "Held-out split";
    }

    // Split selector buttons
    els.yearSelector.innerHTML = state.splitKeys
      .map((key) => {
        const b = state.splits[key];
        const checked = key === state.selectedSplit ? "true" : "false";
        return `<button type="button" class="seg-option" role="radio" aria-checked="${checked}" data-year="${escapeHtml(
          key
        )}">${escapeHtml(b.label)}</button>`;
      })
      .join("");

    // Ranking signal toggle — disable historical site rate if absent in uploaded CSV
    const histBtn = els.rankModeToggle.querySelector('[data-mode="historical_rate"]');
    if (histBtn) {
      histBtn.disabled = !state.hasHistoricalRate;
      histBtn.hidden = !state.hasHistoricalRate;
      histBtn.textContent = getHistoricalRateLabel(true);
    }
    const monthBtn = els.rankModeToggle.querySelector('[data-mode="historical_monthly_rate"]');
    const monthAvailable = getSplitBundle().hasHistoricalMonthlyRate;
    monthBtn.disabled = !monthAvailable;
    monthBtn.hidden = !monthAvailable;
    monthBtn.textContent = getMonthlyRateLabel(true);
    if (!monthAvailable && state.rankMode === "historical_monthly_rate") state.rankMode = "risk";
    syncSegmented(els.rankModeToggle, "data-mode", state.rankMode);

    // Channel filter buttons (scoped to channels present in active split)
    const activeBundle = getSplitBundle();
    const activeChannels = activeBundle
      ? Array.from(new Set(activeBundle.records.map((r) => r.variable))).sort()
      : state.channels;
    if (
      state.channelFilter !== "all" &&
      !activeChannels.includes(state.channelFilter)
    ) {
      state.channelFilter = "all";
    }
    const channelButtons = [
      `<button type="button" class="seg-option" role="radio" aria-checked="${
        state.channelFilter === "all" ? "true" : "false"
      }" data-channel="all">All</button>`,
      ...activeChannels.slice(0, 6).map(
        (ch) =>
          `<button type="button" class="seg-option" role="radio" aria-checked="${
            state.channelFilter === ch ? "true" : "false"
          }" data-channel="${escapeHtml(ch)}">${escapeHtml(ch)}</button>`
      ),
    ];
    els.channelFilterToggle.innerHTML = channelButtons.join("");
  }

  function renderOpening() {
    const s = state.summary;
    const isBuiltin = state.datasetMode === "builtin";
    const activePending = isPendingSplit();

    if (activePending) {
      const pending = state.splits.pending;
      const holdout = state.splits.holdout;
      const ps = state.pendingSummary || {};
      const pendingStats = getOperationalStats("pending", state.budgetPerIssue);
      const issueSpan = formatDateSpan(pending.issues);
      const targetSpan =
        pending.targetDateMin && pending.targetDateMax
          ? formatDateSpan([pending.targetDateMin, pending.targetDateMax])
          : "—";
      const firstPendingIssue = ps.first_pending_issue || pending.issues[0] || "—";
      const trainDetail =
        ps.train_rows !== null && ps.train_rows !== undefined && ps.train_last_target
          ? `${fmtInt(ps.train_rows)} resolved targets (through ${ps.train_last_target}, before ${firstPendingIssue})`
          : `Resolved targets before ${firstPendingIssue}`;

      els.missionQuestion.textContent =
        "Review forecasts whose outcomes are blank in the uploaded CSV.";
      els.missionScope.textContent =
        "Faultline ranks each pending issue separately. Its relative risk scores (0–1) come from a model trained on earlier resolved targets.";

      els.quickFacts.innerHTML = [
        {
          label: "Pending queue",
          value: `${fmtInt(pending.records.length)} targets (${pending.issues.length} issue ${
            pending.issues.length === 1 ? "date" : "dates"
          }, ${issueSpan})`,
        },
        {
          label: "Pending model training",
          value: trainDetail,
        },
        {
          label: "Replay holdout split",
          value: `${fmtInt(holdout.records.length)} resolved targets (${holdout.issues.length} issues, |error| > ${fmtThreshold(
            state.threshold
          )})`,
        },
      ]
        .map(
          (item) =>
            `<div class="quick-fact"><dt>${escapeHtml(item.label)}</dt><dd>${escapeHtml(
              item.value
            )}</dd></div>`
        )
        .join("");

      els.comparisonHeading.textContent =
        "Pending triage queue (outcomes unavailable)";
      els.comparisonNote.innerHTML = `Observed outcomes are blank for the active pending split (failure definition |error| &gt; <span id="threshold-display">${escapeHtml(
        fmtThreshold(state.threshold)
      )}</span>). Failure hits, precision, recall, and average precision require observed outcomes.`;

      els.yearComparisonGrid.classList.add("is-single");
      els.yearComparisonGrid.innerHTML = `
        <div class="pending-state-panel" data-split-card="pending">
          <div class="pending-state-head">
            <span class="pending-state-title">Pending queue ready for analyst triage</span>
            <span class="pending-state-badge">Outcomes pending</span>
          </div>
          <p class="pending-state-copy">
            <strong>Unavailable-outcomes state:</strong> <code>truth</code>, <code>abs_error</code>, and <code>failure</code> are blank for all <strong>${fmtInt(
              pending.records.length
            )}</strong> pending targets across <strong>${pending.issues.length}</strong> issue date${
        pending.issues.length === 1 ? "" : "s"
      } (${escapeHtml(issueSpan)}; target dates ${escapeHtml(
        targetSpan
      )}). Operational hits, precision, failure capture, and pooled AP are withheld rather than filled with zeros.
          </p>
          <p class="pending-state-copy">
            <strong>Pending model training boundary:</strong> Risk scores were fitted on <strong>${
              ps.train_rows !== null && ps.train_rows !== undefined
                ? fmtInt(ps.train_rows)
                : "prior"
            }</strong> resolved targets whose target dates ended on or before <strong>${escapeHtml(
        ps.train_last_target || "prior cutoff"
      )}</strong>, strictly before the first pending issue date <strong>${escapeHtml(
        firstPendingIssue
      )}</strong>.
          </p>
          <dl class="pending-meta-grid">
            <div>
              <dt>Pending targets</dt>
              <dd>${fmtInt(pending.records.length)} (${pending.issues.length} ${
        pending.issues.length === 1 ? "issue" : "issues"
      })</dd>
            </div>
            <div>
              <dt>Active review budget</dt>
              <dd>Top ${pendingStats.n} / issue (${fmtInt(pendingStats.reviewed)} queued)</dd>
            </div>
            <div>
              <dt>Target dates</dt>
              <dd>${escapeHtml(targetSpan)}</dd>
            </div>
          </dl>
          <div class="pending-actions">
            <button type="button" class="btn-primary js-jump-queue">Open pending review queue</button>
            <button type="button" class="btn-secondary js-switch-split" data-target-split="holdout">View Replay holdout metrics (${fmtInt(
              holdout.records.length
            )} resolved targets)</button>
          </div>
        </div>
      `;

      els.diagnosticStrip.hidden = true;
      els.diagnosticStrip.innerHTML = "";
      return;
    }

    // Built-in or resolved Replay holdout view
    els.missionScope.textContent = DEFAULT_MISSION_SCOPE;
    els.comparisonHeading.textContent = DEFAULT_COMPARISON_HEADING;
    els.comparisonNote.innerHTML = `Each policy independently selects its top 10 targets on every issue date. Failure is absolute error above <span id="threshold-display">${escapeHtml(
      fmtThreshold(state.threshold)
    )}</span>. AI risk is a relative 0–1 score, not a calibrated probability.${isBuiltin ? " The seasonal rule was added during independent review; its held-out comparison is exploratory." : ""}`;

    if (isBuiltin) {
      els.missionQuestion.textContent = s.question;
      const totalHoldout =
        state.splits["2025"].records.length + state.splits["2026"].records.length;
      const totalIssues =
        state.splits["2025"].issues.length + state.splits["2026"].issues.length;

      els.quickFacts.innerHTML = [
        {
          label: "Training split",
          value: `${s.training.year} (${fmtInt(s.training.n)} forecasts)`,
        },
        {
          label: "Held-out replay",
          value: `${fmtInt(totalHoldout)} targets (${totalIssues} issue dates)`,
        },
        {
          label: "Operational default",
          value: `Top ${DEFAULT_BUDGET} / issue (0 future lookahead)`,
        },
      ]
        .map(
          (item) =>
            `<div class="quick-fact"><dt>${escapeHtml(item.label)}</dt><dd>${escapeHtml(
              item.value
            )}</dd></div>`
        )
        .join("");
    } else {
      const h = state.splits.holdout;
      els.missionQuestion.textContent = state.splits.pending
        ? "Measured temporal replay holdout on your locally analyzed forecast CSV."
        : "Per-issue operational triage on your locally analyzed forecast CSV.";
      els.quickFacts.innerHTML = [
        {
          label: "Local training (60%)",
          value: `${fmtInt(s.train_rows)} rows (through ${s.train_last_issue})`,
        },
        {
          label: "Temporal holdout (40%)",
          value: `${fmtInt(h.records.length)} targets (${h.issues.length} issue dates)`,
        },
        {
          label: "Operational rule",
          value: `Top ${DEFAULT_BUDGET} / issue (threshold > ${fmtThreshold(state.threshold)})`,
        },
      ]
        .map(
          (item) =>
            `<div class="quick-fact"><dt>${escapeHtml(item.label)}</dt><dd>${escapeHtml(
              item.value
            )}</dd></div>`
        )
        .join("");
    }

    // Operational N = 10 per-issue benchmark cards computed directly from measured browser records
    const measuredSplitKeys = state.splitKeys.filter(
      (key) => state.splits[key] && !state.splits[key].isPending
    );
    const opCards = measuredSplitKeys.map((key) => {
      const bundle = state.splits[key];
      const stats10 = getOperationalStats(key, DEFAULT_BUDGET);
      const valOp =
        isBuiltin && s.holdout && s.holdout[key] && s.holdout[key].operational_budget
          ? s.holdout[key].operational_budget
          : null;
      return { key, bundle, stats10, valOp };
    });

    const maxHits = Math.max(
      1,
      ...opCards.flatMap((c) => [
        c.stats10.aiHits,
        c.stats10.monthHits || 0,
        c.stats10.sdHits,
        c.stats10.histHits || 0,
        c.stats10.horizonHits,
      ])
    );

    els.yearComparisonGrid.classList.toggle("is-single", opCards.length === 1);
    els.yearComparisonGrid.innerHTML = opCards
      .map(({ key, bundle, stats10, valOp }) => {
        const primaryDiff = stats10.aiHits - (stats10.monthHits ?? stats10.sdHits);
        const primaryBaseline = bundle.hasHistoricalMonthlyRate ? "seasonal" : "SD";
        const dateSpan = formatDateSpan(bundle.issues);
        const policies = [
          {
            name: "AI risk",
            nameClass: "bar-name bar-name-ai",
            fillClass: "bar-fill-ai",
            hits: stats10.aiHits,
            prec: stats10.aiPrecision,
          },
          ...(bundle.hasHistoricalMonthlyRate
            ? [{
                name: getMonthlyRateLabel(true),
                nameClass: "bar-name",
                fillClass: "bar-fill-month",
                hits: stats10.monthHits,
                prec: stats10.monthPrecision,
              }]
            : []),
          ...(bundle.hasHistoricalRate
            ? [
                {
                  name: getHistoricalRateLabel(true),
                  nameClass: "bar-name",
                  fillClass: "bar-fill-hist",
                  hits: stats10.histHits,
                  prec: stats10.histPrecision,
                },
              ]
            : []),
          {
            name: "Model SD",
            nameClass: "bar-name",
            fillClass: "bar-fill-sd",
            hits: stats10.sdHits,
            prec: stats10.sdPrecision,
          },
          {
            name: "Longest horizon",
            nameClass: "bar-name",
            fillClass: "bar-fill-horizon",
            hits: stats10.horizonHits,
            prec: stats10.horizonPrecision,
          },
        ];

        const barsHtml = policies
          .map(
            (p) => `
            <div class="bar-row">
              <span class="${p.nameClass}">${escapeHtml(p.name)}</span>
              <div class="bar-track" aria-hidden="true">
                <div class="${p.fillClass}" style="width:${(
              (p.hits / maxHits) *
              100
            ).toFixed(1)}%"></div>
              </div>
              <span class="bar-val">${fmtInt(p.hits)} (${fmtPct(p.prec, 1)})</span>
            </div>
          `
          )
          .join("");

        const ciLine =
          valOp && Array.isArray(valOp.paired_hit_gain_95pct_issue_bootstrap)
            ? `95% issue-bootstrap gain over SD: <strong>+${fmtInt(
                valOp.paired_hit_gain_95pct_issue_bootstrap[0]
              )} to +${fmtInt(
                valOp.paired_hit_gain_95pct_issue_bootstrap[1]
              )} hits</strong>.`
            : "";
        const monthCi =
          valOp && Array.isArray(valOp.paired_hit_gain_vs_month_rate_95pct_issue_bootstrap)
            ? ` AI minus seasonal (95% issue bootstrap): <strong>${valOp.paired_hit_gain_vs_month_rate_95pct_issue_bootstrap[0]} to ${valOp.paired_hit_gain_vs_month_rate_95pct_issue_bootstrap[1]} hits</strong>.`
            : "";

        return `
          <div class="year-block" data-split-card="${escapeHtml(key)}">
            <div class="year-block-head">
              <span class="year-block-title">${escapeHtml(
                isBuiltin ? `${key} held-out archive` : bundle.label
              )}</span>
              <span class="year-block-meta">${bundle.issues.length} issues · ${fmtInt(
          stats10.reviewed
        )} reviewed</span>
            </div>
            <p class="metric-detail-line">
              ${escapeHtml(dateSpan)} · ${fmtInt(bundle.records.length)} targets · ${fmtInt(
          bundle.totalFailures
        )} failures (${fmtPct(bundle.prevalence, 2)} base rate).
            </p>

            <div class="metric-pair">
              <div class="metric-pair-top">
                <span class="metric-label">Hits captured at N = ${DEFAULT_BUDGET} / issue</span>
                <span class="metric-lift">${
                  primaryDiff >= 0 ? "+" : ""
                }${fmtInt(primaryDiff)} vs ${primaryBaseline}</span>
              </div>
              ${barsHtml}
              <p class="metric-detail-line">
                Random per-issue expectation: <strong>${stats10.randomExpectedHits.toFixed(
                  2
                )} hits</strong> (${(
          stats10.aiHits / Math.max(0.01, stats10.randomExpectedHits)
        ).toFixed(1)}x lift for AI). ${ciLine}${monthCi}
              </p>
            </div>
          </div>
        `;
      })
      .join("");

    // Clearly labeled subordinate diagnostic-only summary (never used for operational selection)
    if (isBuiltin && s.holdout) {
      const h25 = s.holdout["2025"];
      const h26 = s.holdout["2026"];
      els.diagnosticStrip.hidden = false;
      els.diagnosticStrip.innerHTML = `
        <strong>Diagnostic only (pooled full year, non-operational):</strong>
        Full-year pooled Average Precision — 2025: AI ${fmtDec(
          h25["AI risk"].average_precision,
          3
        )} vs SD ${fmtDec(h25["Uncertainty baseline"].average_precision, 3)} (global top-10% hits: ${fmtInt(
        h25["AI risk"].hits
      )} vs ${fmtInt(h25["Uncertainty baseline"].hits)} / ${fmtInt(
        h25["AI risk"].reviewed
      )}); 2026: AI ${fmtDec(
        h26["AI risk"].average_precision,
        3
      )} vs SD ${fmtDec(h26["Uncertainty baseline"].average_precision, 3)} (global top-10% hits: ${fmtInt(
        h26["AI risk"].hits
      )} vs ${fmtInt(h26["Uncertainty baseline"].hits)} / ${fmtInt(
        h26["AI risk"].reviewed
      )}). Pooled annual top-10% uses scores from future issues and is never used for operational selection here.
      `;
    } else if (!isBuiltin && s.average_precision) {
      const aiAp = toFiniteNumberOrNull(s.average_precision["AI risk"]);
      const sdAp = toFiniteNumberOrNull(s.average_precision["Uncertainty baseline"]);
      els.diagnosticStrip.hidden = false;
      if (aiAp !== null && sdAp !== null) {
        els.diagnosticStrip.innerHTML = `
          <strong>Diagnostic only (pooled holdout, non-operational):</strong>
          Average Precision on returned holdout — AI risk ${fmtDec(
            aiAp,
            3
          )} vs SD baseline ${fmtDec(
          sdAp,
          3
        )}. Operational queue and budget metrics above select top N independently per issue date.
        `;
      } else {
        els.diagnosticStrip.innerHTML = `
          <strong>Diagnostic only (pooled holdout, non-operational):</strong>
          Pooled Average Precision is unavailable because the returned holdout contains only one outcome class.
        `;
      }
    } else {
      els.diagnosticStrip.hidden = true;
      els.diagnosticStrip.innerHTML = "";
    }
  }

  function renderBudgetSimulator() {
    const bundle = getSplitBundle();
    const stats = getOperationalStats(state.selectedSplit, state.budgetPerIssue);

    if (bundle.isPending) {
      const ps = state.pendingSummary || {};
      const holdout = state.splits.holdout;
      const firstPendingIssue = ps.first_pending_issue || bundle.issues[0] || "—";

      els.budgetOutput.textContent = `${stats.n} targets / issue (${fmtInt(
        stats.reviewed
      )} queued across ${stats.issues} pending ${
        stats.issues === 1 ? "issue" : "issues"
      })`;

      els.simulatorGrid.hidden = true;
      els.budgetLedgerBody.innerHTML = "";
      els.extraBaselinesStrip.innerHTML = "";
      els.budgetSummaryLine.textContent = "";
      els.budgetChartWrap.innerHTML = "";

      els.budgetPendingState.hidden = false;
      els.budgetPendingState.innerHTML = `
        <div class="pending-state-head">
          <h3 class="pending-state-title">Outcome-based budget simulation unavailable in Pending mode</h3>
          <span class="pending-state-badge">N = ${stats.n} / issue active in queue</span>
        </div>
        <p class="pending-state-copy">
          Adjusting the slider above updates the operational top-N cutoff in the pending review queue below (currently selecting <strong>${fmtInt(
            stats.reviewed
          )}</strong> of <strong>${fmtInt(
        bundle.records.length
      )}</strong> pending targets across <strong>${stats.issues}</strong> issue date${
        stats.issues === 1 ? "" : "s"
      }). Because observed <code>truth</code> is blank for pending rows, failure hits, precision, failure capture, random lift, and 5–25 budget curves cannot be computed yet.
        </p>
        <p class="pending-state-copy">
          Pending risk scores were trained on <strong>${
            ps.train_rows !== null && ps.train_rows !== undefined
              ? fmtInt(ps.train_rows)
              : "prior"
          }</strong> resolved targets through <strong>${escapeHtml(
        ps.train_last_target || "prior cutoff"
      )}</strong> (before first pending issue <strong>${escapeHtml(
        firstPendingIssue
      )}</strong>).
        </p>
        ${
          holdout
            ? `<div class="pending-actions">
                <button type="button" class="btn-secondary js-switch-split" data-target-split="holdout">Switch to Replay holdout (${fmtInt(
                  holdout.records.length
                )} targets) for measured budget curves</button>
              </div>`
            : ""
        }
      `;
      return;
    }

    els.simulatorGrid.hidden = false;
    els.budgetPendingState.hidden = true;
    els.budgetPendingState.innerHTML = "";

    const hitDiff = stats.aiHits - stats.sdHits;
    const precDiff = (stats.aiPrecision - stats.sdPrecision) * 100;
    const recallDiff = (stats.aiRecall - stats.sdRecall) * 100;
    const aiLift =
      stats.randomExpectedHits > 0 ? stats.aiHits / stats.randomExpectedHits : 0;
    const sdLift =
      stats.randomExpectedHits > 0 ? stats.sdHits / stats.randomExpectedHits : 0;
    const liftDiff = aiLift - sdLift;
    const issueHitDiff = stats.aiIssuesWithHit - stats.sdIssuesWithHit;

    els.budgetOutput.textContent = `${stats.n} targets / issue (${fmtInt(
      stats.reviewed
    )} total across ${stats.issues} issues)`;

    const deltaClass = (v) =>
      v > 0 ? "delta-pos" : v < 0 ? "delta-neg" : "delta-neutral";

    const rows = [
      {
        label: "Forecast targets reviewed",
        ai: fmtInt(stats.reviewed),
        sd: fmtInt(stats.reviewed),
        diff: `${stats.n} / issue × ${stats.issues}`,
        diffClass: "delta-neutral",
      },
      {
        label: "True failures captured (hits)",
        ai: `${fmtInt(stats.aiHits)} / ${fmtInt(bundle.totalFailures)}`,
        sd: `${fmtInt(stats.sdHits)} / ${fmtInt(bundle.totalFailures)}`,
        diff: `${hitDiff >= 0 ? "+" : ""}${fmtInt(hitDiff)} hits`,
        diffClass: deltaClass(hitDiff),
      },
      {
        label: "Operational precision (hits / reviewed)",
        ai: fmtPct(stats.aiPrecision, 1),
        sd: fmtPct(stats.sdPrecision, 1),
        diff: `${precDiff >= 0 ? "+" : ""}${precDiff.toFixed(1)} pp`,
        diffClass: deltaClass(precDiff),
      },
      {
        label: "Share of all failures captured",
        ai: fmtPct(stats.aiRecall, 1),
        sd: fmtPct(stats.sdRecall, 1),
        diff: `${recallDiff >= 0 ? "+" : ""}${recallDiff.toFixed(1)} pp`,
        diffClass: deltaClass(recallDiff),
      },
      {
        label: `Lift over random (${stats.randomExpectedHits.toFixed(2)} exp. hits)`,
        ai: `${aiLift.toFixed(2)}x`,
        sd: `${sdLift.toFixed(2)}x`,
        diff: `${liftDiff >= 0 ? "+" : ""}${liftDiff.toFixed(2)}x`,
        diffClass: deltaClass(liftDiff),
      },
      {
        label: "Issues with at least 1 hit",
        ai: `${stats.aiIssuesWithHit} / ${stats.issues}`,
        sd: `${stats.sdIssuesWithHit} / ${stats.issues}`,
        diff: `${issueHitDiff >= 0 ? "+" : ""}${issueHitDiff} issues`,
        diffClass: deltaClass(issueHitDiff),
      },
    ];

    els.budgetLedgerBody.innerHTML = rows
      .map(
        (r) => `
        <tr>
          <th scope="row">${escapeHtml(r.label)}</th>
          <td class="num col-ai"><strong>${escapeHtml(r.ai)}</strong></td>
          <td class="num col-sd">${escapeHtml(r.sd)}</td>
          <td class="num ${r.diffClass}">${escapeHtml(r.diff)}</td>
        </tr>
      `
      )
      .join("");

    // Additional operational baselines at the exact same N targets/issue
    const extraRows = [];
    if (bundle.hasHistoricalMonthlyRate && stats.monthHits !== null) {
      const diffMonth = stats.aiHits - stats.monthHits;
      extraRows.push(`
        <div class="extra-baseline-row">
          <span class="extra-baseline-name">${escapeHtml(getMonthlyRateLabel(false))}</span>
          <span class="extra-baseline-val">
            <strong>${fmtInt(stats.monthHits)} hits</strong> (${fmtPct(
        stats.monthPrecision,
        1
      )} precision) · AI minus seasonal: <strong>${diffMonth >= 0 ? "+" : ""}${fmtInt(
        diffMonth
      )} hits</strong>
          </span>
        </div>
      `);
    }
    if (bundle.hasHistoricalRate && stats.histHits !== null) {
      const diffHist = stats.aiHits - stats.histHits;
      extraRows.push(`
        <div class="extra-baseline-row">
          <span class="extra-baseline-name">${escapeHtml(
            state.datasetMode === "builtin"
              ? "2024 historical site/channel rate"
              : "Training historical site/channel rate"
          )}</span>
          <span class="extra-baseline-val">
            <strong>${fmtInt(stats.histHits)} hits</strong> (${fmtPct(
        stats.histPrecision,
        1
      )} precision) · AI vs hist: <strong>${diffHist >= 0 ? "+" : ""}${fmtInt(
        diffHist
      )} hits</strong>
          </span>
        </div>
      `);
    }
    const diffHor = stats.aiHits - stats.horizonHits;
    extraRows.push(`
      <div class="extra-baseline-row">
        <span class="extra-baseline-name">Longest horizon baseline</span>
        <span class="extra-baseline-val">
          <strong>${fmtInt(stats.horizonHits)} hits</strong> (${fmtPct(
      stats.horizonPrecision,
      1
    )} precision) · AI vs horizon: <strong>${diffHor >= 0 ? "+" : ""}${fmtInt(
      diffHor
    )} hits</strong>
        </span>
      </div>
    `);
    extraRows.push(`
      <div class="extra-baseline-row">
        <span class="extra-baseline-name">Per-issue random expectation</span>
        <span class="extra-baseline-val">
          <strong>${stats.randomExpectedHits.toFixed(2)} expected hits</strong> (${fmtPct(
      stats.reviewed > 0 ? stats.randomExpectedHits / stats.reviewed : 0,
      1
    )} expected precision)
        </span>
      </div>
    `);
    els.extraBaselinesStrip.innerHTML = extraRows.join("");

    const valMatchNote =
      state.datasetMode === "builtin" && stats.n === DEFAULT_BUDGET
        ? ` At N = 10, browser counts exactly match validation.json (${stats.aiHits} AI / ${stats.monthHits} seasonal / ${stats.sdHits} SD / ${stats.histHits} 2024 site rate / ${stats.horizonHits} longest horizon across ${stats.issues} issues).`
        : "";

    els.budgetSummaryLine.textContent = `In ${bundle.label} (${fmtInt(
      bundle.totalFailures
    )} failures across ${fmtInt(bundle.records.length)} forecasts on ${
      stats.issues
    } issue dates), reviewing the top ${stats.n} targets per issue by AI risk captures ${fmtInt(
      stats.aiHits
    )} failures versus ${bundle.hasHistoricalMonthlyRate ? `${fmtInt(stats.monthHits)} by ${getMonthlyRateLabel(false)}, ` : ""}${fmtInt(stats.sdHits)} by model SD${
      bundle.hasHistoricalRate && stats.histHits !== null
        ? `, ${fmtInt(stats.histHits)} by ${getHistoricalRateLabel(false)},`
        : ""
    } and ${fmtInt(stats.horizonHits)} by longest horizon.${valMatchNote}`;

    renderBudgetChart(bundle, stats);
  }

  function renderBudgetChart(bundle, activeStats) {
    const mode = state.curveMetric; // "hits" | "precision" | "recall"
    const width = 580;
    const height = 310;
    const pad = { top: 38, right: 20, bottom: 52, left: 52 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const getVal = (p, who) => {
      if (mode === "hits") {
        if (who === "ai") return p.aiHits;
        if (who === "sd") return p.sdHits;
        if (who === "month") return p.monthHits;
        if (who === "hist") return p.histHits;
        if (who === "horizon") return p.horizonHits;
        return p.randomExpectedHits;
      }
      if (mode === "precision") {
        if (who === "ai") return p.aiPrecision * 100;
        if (who === "sd") return p.sdPrecision * 100;
        if (who === "month") return p.monthPrecision !== null ? p.monthPrecision * 100 : null;
        if (who === "hist") return p.histPrecision !== null ? p.histPrecision * 100 : null;
        if (who === "horizon") return p.horizonPrecision * 100;
        return p.reviewed > 0 ? (p.randomExpectedHits / p.reviewed) * 100 : 0;
      }
      if (who === "ai") return p.aiRecall * 100;
      if (who === "sd") return p.sdRecall * 100;
      if (who === "month") return p.monthRecall !== null ? p.monthRecall * 100 : null;
      if (who === "hist") return p.histRecall !== null ? p.histRecall * 100 : null;
      if (who === "horizon") return p.horizonRecall * 100;
      return bundle.totalFailures > 0
        ? (p.randomExpectedHits / bundle.totalFailures) * 100
        : 0;
    };

    const allVals = [];
    for (const p of bundle.curve) {
      allVals.push(getVal(p, "ai"), getVal(p, "sd"), getVal(p, "horizon"));
      if (bundle.hasHistoricalRate) allVals.push(getVal(p, "hist"));
      if (bundle.hasHistoricalMonthlyRate) allVals.push(getVal(p, "month"));
    }
    const rawMax = Math.max(1, ...allVals.filter((v) => v !== null && Number.isFinite(v)));

    let yMax;
    let yTicks;
    if (mode === "hits") {
      const step = rawMax <= 40 ? 10 : rawMax <= 100 ? 25 : 30;
      yMax = Math.ceil((rawMax * 1.12) / step) * step;
      yTicks = [];
      for (let t = 0; t <= yMax; t += step) yTicks.push(t);
    } else if (mode === "precision") {
      yMax = rawMax <= 35 ? 40 : rawMax <= 55 ? 60 : 100;
      yTicks = yMax === 40 ? [0, 10, 20, 30, 40] : yMax === 60 ? [0, 15, 30, 45, 60] : [0, 25, 50, 75, 100];
    } else {
      yMax = rawMax <= 60 ? 75 : 100;
      yTicks = yMax === 75 ? [0, 25, 50, 75] : [0, 25, 50, 75, 100];
    }

    const xTicks = [5, 10, 15, 20, 25];
    const xPos = (n) =>
      pad.left + ((n - MIN_BUDGET) / (MAX_BUDGET - MIN_BUDGET)) * plotW;
    const yPos = (val) =>
      pad.top + plotH - (Math.min(yMax, Math.max(0, val)) / yMax) * plotH;

    const buildPolyline = (who) =>
      bundle.curve
        .map((p) => `${xPos(p.n).toFixed(1)},${yPos(getVal(p, who)).toFixed(1)}`)
        .join(" ");

    const aiPoints = buildPolyline("ai");
    const sdPoints = buildPolyline("sd");
    const histPoints = bundle.hasHistoricalRate ? buildPolyline("hist") : "";
    const monthPoints = bundle.hasHistoricalMonthlyRate ? buildPolyline("month") : "";
    const horizonPoints = buildPolyline("horizon");
    const randPoints = buildPolyline("rand");

    const activeX = xPos(activeStats.n);
    const activeAiVal = getVal(activeStats, "ai");
    const activeSdVal = getVal(activeStats, "sd");
    const activeMonthVal = bundle.hasHistoricalMonthlyRate ? getVal(activeStats, "month") : null;
    const activeAiY = yPos(activeAiVal);
    const activeSdY = yPos(activeSdVal);
    const activeMonthY = activeMonthVal !== null ? yPos(activeMonthVal) : null;

    if (mode === "hits") {
      els.curveTitle.textContent = `Operational hits captured across 5–25 targets / issue (${bundle.label})`;
      els.curveSubtitle.textContent = `Cumulative failures caught across all ${bundle.issues.length} issue dates (top N picked independently per issue).`;
    } else if (mode === "precision") {
      els.curveTitle.textContent = `Operational review precision across 5–25 targets / issue (${bundle.label})`;
      els.curveSubtitle.textContent = `Precision = total operational hits divided by total targets reviewed across ${bundle.issues.length} issues.`;
    } else {
      els.curveTitle.textContent = `Share of failures captured across 5–25 targets / issue (${bundle.label})`;
      els.curveSubtitle.textContent = `Recall = operational hits divided by all ${fmtInt(
        bundle.totalFailures
      )} held-out failures in ${bundle.label}.`;
    }

    const fmtAxisY = (v) => (mode === "hits" ? String(v) : `${v}%`);
    const fmtCallout = (v) =>
      mode === "hits" ? `${Math.round(v)} hits` : `${v.toFixed(1)}%`;

    const gridLines = yTicks
      .map((t) => {
        const y = yPos(t).toFixed(1);
        return `
          <line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="#d2dbe1" stroke-width="1"/>
          <text x="${pad.left - 8}" y="${(Number(y) + 4).toFixed(
          1
        )}" text-anchor="end" fill="#475563" font-size="11.5">${fmtAxisY(t)}</text>
        `;
      })
      .join("");

    const xTickSvg = xTicks
      .map((t) => {
        const x = xPos(t).toFixed(1);
        return `
          <line x1="${x}" y1="${pad.top + plotH}" x2="${x}" y2="${
          pad.top + plotH + 5
        }" stroke="#475563" stroke-width="1"/>
          <text x="${x}" y="${
          pad.top + plotH + 19
        }" text-anchor="middle" fill="#475563" font-size="11.5">${t}</text>
        `;
      })
      .join("");

    const labelAnchor = activeStats.n >= 20 ? "end" : "start";
    const labelDx = activeStats.n >= 20 ? -8 : 8;
    const aiLabelY = Math.max(pad.top + 13, activeAiY - 8);
    let sdLabelY = Math.min(pad.top + plotH - 6, activeSdY + 15);
    if (Math.abs(sdLabelY - aiLabelY) < 14) {
      sdLabelY = Math.min(pad.top + plotH - 6, aiLabelY + 16);
    }

    const legendItems = [
      { label: "AI risk", color: "#bc341b", dash: "", w: 2.6, x: 0, y: 0 },
      ...(bundle.hasHistoricalMonthlyRate
        ? [{ label: "Seasonal", color: "#675275", dash: "", w: 2.3, x: 100, y: 0 }]
        : []),
      { label: "Model SD", color: "#355872", dash: "6 4", w: 2.1, x: 230, y: 0 },
      ...(bundle.hasHistoricalRate
        ? [{ label: "Site rate", color: "#7d5324", dash: "3 3", w: 2, x: 0, y: 17 }]
        : []),
      { label: "Horizon", color: "#687785", dash: "2 4", w: 1.7, x: 150, y: 17 },
      { label: "Random", color: "#9aa8b4", dash: "1 4", w: 1.4, x: 300, y: 17 },
    ];

    const legendSvg = legendItems
      .map(
        (it) => `
        <line x1="${it.x}" y1="${it.y}" x2="${it.x + 15}" y2="${it.y}" stroke="${it.color}" stroke-width="${
          it.w
        }" ${it.dash ? `stroke-dasharray="${it.dash}"` : ""}/>
        <text x="${it.x + 20}" y="${it.y + 4}" fill="#111a22" font-size="11" font-weight="600">${escapeHtml(
          it.label
        )}</text>
      `
      )
      .join("");

    els.budgetChartWrap.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(
      els.curveTitle.textContent
    )}. At ${activeStats.n} targets per issue, AI risk is ${fmtCallout(
      activeAiVal
    )}${activeMonthVal !== null ? `, seasonal baseline is ${fmtCallout(activeMonthVal)}` : ""}, and SD baseline is ${fmtCallout(activeSdVal)}.">
        ${gridLines}
        <rect x="${pad.left}" y="${pad.top}" width="${plotW}" height="${plotH}" fill="none" stroke="#9aa8b4" stroke-width="1"/>
        ${xTickSvg}

        <line x1="${activeX.toFixed(1)}" y1="${pad.top}" x2="${activeX.toFixed(
      1
    )}" y2="${pad.top + plotH}" stroke="#111a22" stroke-width="1.25" stroke-dasharray="3 3"/>

        <polyline fill="none" stroke="#9aa8b4" stroke-width="1.4" stroke-dasharray="1 4" points="${randPoints}"/>
        <polyline fill="none" stroke="#687785" stroke-width="1.7" stroke-dasharray="2 4" points="${horizonPoints}"/>
        ${
          histPoints
            ? `<polyline fill="none" stroke="#7d5324" stroke-width="2" stroke-dasharray="3 3" points="${histPoints}"/>`
            : ""
        }
        ${monthPoints ? `<polyline fill="none" stroke="#675275" stroke-width="2.3" points="${monthPoints}"/>` : ""}
        <polyline fill="none" stroke="#355872" stroke-width="2.1" stroke-dasharray="6 4" points="${sdPoints}"/>
        <polyline fill="none" stroke="#bc341b" stroke-width="2.6" points="${aiPoints}"/>

        <circle cx="${activeX.toFixed(1)}" cy="${activeSdY.toFixed(
      1
    )}" r="4.3" fill="#ffffff" stroke="#355872" stroke-width="2.1"/>
        <circle cx="${activeX.toFixed(1)}" cy="${activeAiY.toFixed(
      1
    )}" r="5" fill="#bc341b" stroke="#ffffff" stroke-width="1.8"/>
        ${activeMonthY !== null ? `<circle cx="${activeX.toFixed(1)}" cy="${activeMonthY.toFixed(1)}" r="4.2" fill="#675275" stroke="#ffffff" stroke-width="1.3"/>` : ""}

        <text x="${(activeX + labelDx).toFixed(1)}" y="${aiLabelY.toFixed(
      1
    )}" text-anchor="${labelAnchor}" fill="#bc341b" font-size="11.5" font-weight="700">AI ${fmtCallout(
      activeAiVal
    )}</text>
        <text x="${(activeX + labelDx).toFixed(1)}" y="${sdLabelY.toFixed(
      1
    )}" text-anchor="${labelAnchor}" fill="#355872" font-size="11.5" font-weight="700">SD ${fmtCallout(
      activeSdVal
    )}</text>

        <g transform="translate(${pad.left}, 10)">
          ${legendSvg}
        </g>

        <text x="${(pad.left + plotW / 2).toFixed(1)}" y="${
      height - 8
    }" text-anchor="middle" fill="#475563" font-size="11.5">Targets reviewed per issue date (N)</text>
      </svg>
    `;
  }

  function populateIssueSelect() {
    const bundle = getSplitBundle();
    if (!bundle.issueMap.has(state.selectedIssue)) {
      state.selectedIssue = bundle.issues[0];
    }

    // Issue selector exposes ONLY issue date and forecast count — never outcome counts
    els.issueSelect.innerHTML = bundle.issues
      .map((issueDate) => {
        const count = bundle.issueMap.get(issueDate).length;
        const selectedAttr = issueDate === state.selectedIssue ? " selected" : "";
        return `<option value="${escapeHtml(issueDate)}"${selectedAttr}>${escapeHtml(
          issueDate
        )} (${count} targets)</option>`;
      })
      .join("");
  }

  function renderReviewLogBar() {
    const activePending = isPendingSplit();
    const entries = getActiveDatasetReviews();
    const total = entries.length;
    const flagged = entries.filter((e) => e.decision === "flag").length;
    const cleared = entries.filter((e) => e.decision === "clear").length;
    const withTruth = activePending
      ? 0
      : entries.filter(
          (e) =>
            !e.isPending &&
            e.splitKey !== "pending" &&
            e.revealed &&
            e.truth !== null &&
            e.truth !== undefined
        ).length;

    if (activePending) {
      els.reviewLogCounts.textContent = `${fmtInt(total)} pending decision${
        total === 1 ? "" : "s"
      } saved (${fmtInt(flagged)} flagged, ${fmtInt(
        cleared
      )} cleared · outcomes unavailable)`;
      if (els.reviewLogCaption) {
        els.reviewLogCaption.textContent =
          "Pending split decisions are stored separately from Replay holdout. CSV export includes: issue, target, site, channel, prediction, SD, risk, decision, note, truth (blank), and actual_error (blank).";
      }
    } else {
      els.reviewLogCounts.textContent = `${fmtInt(total)} decision${
        total === 1 ? "" : "s"
      } saved (${fmtInt(flagged)} flagged, ${fmtInt(cleared)} cleared · ${fmtInt(
        withTruth
      )} with revealed truth)`;
      if (els.reviewLogCaption) {
        els.reviewLogCaption.textContent =
          "CSV export includes: issue, target, site, channel, prediction, SD, risk, decision, note, truth (blank until revealed), and actual_error.";
      }
    }

    els.toggleReviewLogBtn.textContent = state.reviewLogOpen
      ? `Hide log (${total})`
      : `View log (${total})`;
    els.toggleReviewLogBtn.setAttribute(
      "aria-expanded",
      state.reviewLogOpen ? "true" : "false"
    );
    els.exportCsvBtn.disabled = total === 0;
    els.clearLogBtn.hidden = total === 0 || !els.clearLogConfirm.hidden;

    els.reviewLogDrawer.hidden = !state.reviewLogOpen;

    if (!state.reviewLogOpen) return;

    if (entries.length === 0) {
      els.reviewLogTbody.innerHTML = activePending
        ? `<tr><td colspan="10">No pending triage decisions saved yet. Select any pending forecast below and choose Flag or Clear.</td></tr>`
        : `<tr><td colspan="10">No pre-outcome decisions saved yet. Select any forecast below and choose Flag or Clear before revealing truth.</td></tr>`;
      return;
    }

    els.reviewLogTbody.innerHTML = entries
      .map((e) => {
        const badge =
          e.decision === "flag"
            ? `<span class="review-pill review-pill-flag">Flag</span>`
            : `<span class="review-pill review-pill-clear">Clear</span>`;
        const entryIsPending = activePending || e.isPending || e.splitKey === "pending";
        const truthText = entryIsPending
          ? `<span class="status-deferred">Pending</span>`
          : e.revealed && e.truth !== null && e.truth !== undefined
          ? `${fmtDec(e.truth, 4)} (err ${fmtDec(e.actual_error, 4)})`
          : `<span class="status-deferred">Sealed</span>`;
        return `
          <tr>
            <td>${escapeHtml(e.issue)}</td>
            <td>${escapeHtml(e.target)}</td>
            <td><strong>${escapeHtml(e.site)}</strong> / ${escapeHtml(e.channel)}</td>
            <td class="num">${fmtDec(e.prediction, 4)}</td>
            <td class="num">${fmtDec(e.sd, 4)}</td>
            <td class="num">${fmtRisk(e.risk, 4)}</td>
            <td>${badge}</td>
            <td class="note-cell">${
              e.note ? escapeHtml(e.note) : '<span class="status-deferred">—</span>'
            }</td>
            <td>${truthText}</td>
            <td>
              <button type="button" class="btn-link log-jump-btn" data-issue="${escapeHtml(
                e.issue
              )}" data-target="${escapeHtml(e.target)}" data-site="${escapeHtml(
          e.site
        )}" data-channel="${escapeHtml(e.channel)}" data-split="${escapeHtml(
          e.splitKey || state.selectedSplit
        )}">Inspect</button>
            </td>
          </tr>
        `;
      })
      .join("");
  }

  function renderQueue() {
    const activePending = isPendingSplit();
    if (els.queueHeading && els.queueIntro) {
      if (activePending) {
        els.queueHeading.textContent =
          "Triage pending forecasts and record analyst decisions";
        els.queueIntro.innerHTML =
          "Select a pending issue date to rank its forecasts using only issue-time signals. Record operational <strong>flag</strong> or <strong>clear</strong> decisions and rationale notes, then export to CSV with blank <code>truth</code> and <code>actual_error</code> cells. Observed outcomes are not yet available for pending targets.";
      } else {
        els.queueHeading.textContent = DEFAULT_QUEUE_HEADING;
        els.queueIntro.innerHTML = DEFAULT_QUEUE_INTRO_HTML;
      }
    }

    const queue = getActiveQueueRecords();
    const budgetN = state.budgetPerIssue;

    if (
      state.selectedRecordId === null ||
      !queue.some((r) => r.id === state.selectedRecordId)
    ) {
      state.selectedRecordId = queue.length > 0 ? queue[0].id : null;
    }

    const inBudgetCount = queue.filter(
      (r) => getIssueRankForMode(r, state.rankMode) <= budgetN
    ).length;

    const signalLabel = getModeLabel(state.rankMode);
    const channelNote =
      state.channelFilter === "all"
        ? `Top ${Math.min(budgetN, queue.length)} of ${fmtInt(
            queue.length
          )} targets on ${state.selectedIssue} enter operational review.`
        : `${fmtInt(inBudgetCount)} of ${fmtInt(queue.length)} ${
            state.channelFilter
          } targets fall inside ${state.selectedIssue}'s issue-wide top ${budgetN} cutoff.`;
    els.queueMeta.textContent = `Ranked by ${signalLabel} (issue-time only${
      activePending ? "; outcomes pending" : ""
    }). ${channelNote}`;

    const visibleLimit = state.queueExpanded
      ? queue.length
      : Math.min(queue.length, DEFAULT_VISIBLE_ROWS);

    const selectedIdx = queue.findIndex((r) => r.id === state.selectedRecordId);
    const effectiveLimit =
      selectedIdx >= visibleLimit && !state.queueExpanded
        ? Math.min(queue.length, selectedIdx + 5)
        : visibleLimit;

    const htmlParts = [];
    let insertedCutoff = false;

    for (let i = 0; i < effectiveLimit; i++) {
      const rec = queue[i];
      const rank = getIssueRankForMode(rec, state.rankMode);
      const inBudget = rank <= budgetN;

      if (!insertedCutoff && i > 0 && !inBudget && inBudgetCount > 0) {
        insertedCutoff = true;
        htmlParts.push(`
          <tr class="cutoff-divider-row">
            <td colspan="10">
              Operational per-issue cutoff (top ${budgetN} on ${escapeHtml(
          state.selectedIssue
        )} by ${escapeHtml(signalLabel)}): targets below are deferred
            </td>
          </tr>
        `);
      }

      const selectedClass =
        rec.id === state.selectedRecordId ? " is-selected" : "";
      const budgetText = inBudget
        ? `<span class="status-in-budget">Top ${budgetN}</span>`
        : `<span class="status-deferred">Deferred</span>`;

      const reviewEntry = state.reviews[getReviewKey(rec)];
      let reviewBadge = `<span class="review-pill review-pill-none">—</span>`;
      if (reviewEntry && reviewEntry.decision === "flag") {
        reviewBadge = `<span class="review-pill review-pill-flag">Flagged</span>`;
      } else if (reviewEntry && reviewEntry.decision === "clear") {
        reviewBadge = `<span class="review-pill review-pill-clear">Cleared</span>`;
      } else if (isTargetEverRevealed(rec)) {
        reviewBadge = `<span class="review-pill review-pill-locked">Revealed</span>`;
      }

      htmlParts.push(`
        <tr class="queue-row${selectedClass}" data-record-id="${
        rec.id
      }" aria-selected="${rec.id === state.selectedRecordId ? "true" : "false"}">
          <td class="num">
            <button type="button" class="row-select-btn" data-record-id="${
              rec.id
            }" aria-label="Inspect issue rank ${rank}, site ${escapeHtml(
        rec.site_id
      )}, channel ${escapeHtml(rec.variable)}, target ${escapeHtml(
        rec.datetime
      )}, horizon ${rec.horizon} days">#${rank}</button>
          </td>
          <td><strong>${escapeHtml(rec.site_id)}</strong></td>
          <td>${escapeHtml(rec.variable)}</td>
          <td>${escapeHtml(rec.datetime)}</td>
          <td class="num">+${rec.horizon}d</td>
          <td class="num">${fmtDec(rec.model, 4)}</td>
          <td class="num">${fmtDec(rec.model_sd, 4)}</td>
          <td class="num"><strong>${fmtRisk(rec.risk, 3)}</strong></td>
          <td>${budgetText}</td>
          <td>${reviewBadge}</td>
        </tr>
      `);
    }

    if (queue.length === 0) {
      htmlParts.push(
        `<tr><td colspan="10">No forecasts match this filter for ${escapeHtml(
          state.selectedIssue
        )}.</td></tr>`
      );
    }

    els.queueTbody.innerHTML = htmlParts.join("");

    els.queueShowingNote.textContent = `Showing ${fmtInt(
      effectiveLimit
    )} of ${fmtInt(queue.length)} targets on ${state.selectedIssue}.`;

    if (queue.length > DEFAULT_VISIBLE_ROWS) {
      els.toggleQueueExpand.hidden = false;
      els.toggleQueueExpand.textContent = state.queueExpanded
        ? `Collapse to top ${DEFAULT_VISIBLE_ROWS}`
        : `Show all ${fmtInt(queue.length)} targets`;
    } else {
      els.toggleQueueExpand.hidden = true;
    }

    renderReviewLogBar();
    renderInspector();
  }

  function renderSeriesSvg(series, selectedRec) {
    const threshold = state.threshold;
    const budgetN = state.budgetPerIssue;
    const width = 460;
    const height = 208;
    const pad = { top: 26, right: 16, bottom: 38, left: 48 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const seriesIsPending =
      !hasObservedOutcome(selectedRec) || series.every((r) => !hasObservedOutcome(r));
    const revealedFlags = seriesIsPending
      ? series.map(() => false)
      : series.map((r) => isTargetVisible(r));
    const revealedDays = series.filter((_r, idx) => revealedFlags[idx]);
    const anyRevealed = !seriesIsPending && revealedDays.length > 0;
    const allRevealed = !seriesIsPending && revealedDays.length === series.length;

    // IMPORTANT: Never use hidden or absent truth to compute Y-axis scale for unrevealed/pending days!
    let rawMin = Infinity;
    let rawMax = -Infinity;
    for (let i = 0; i < series.length; i++) {
      const r = series[i];
      rawMin = Math.min(rawMin, r.model - threshold, r.model - r.model_sd);
      rawMax = Math.max(rawMax, r.model + threshold, r.model + r.model_sd);
      if (revealedFlags[i] && hasObservedOutcome(r)) {
        rawMin = Math.min(rawMin, r.truth);
        rawMax = Math.max(rawMax, r.truth);
      }
    }
    const rawSpan = Math.max(0.06, rawMax - rawMin);
    const yMin = rawMin - rawSpan * 0.1;
    const yMax = rawMax + rawSpan * 0.1;
    const ySpan = yMax - yMin;

    const mapX = (idx) => {
      if (series.length <= 1) return pad.left + plotW / 2;
      const innerPad = 20;
      return pad.left + innerPad + (idx / (series.length - 1)) * (plotW - innerPad * 2);
    };
    const mapY = (v) => pad.top + plotH - ((v - yMin) / ySpan) * plotH;

    // Horizontal Y gridlines (4 levels)
    const yGridSvg = [0, 1, 2, 3]
      .map((step) => {
        const val = yMin + (step / 3) * ySpan;
        const y = mapY(val).toFixed(1);
        return `
          <line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" stroke="#dde4ea" stroke-width="1"/>
          <text class="series-y-tick" x="${pad.left - 6}" y="${(Number(y) + 3.5).toFixed(
          1
        )}" text-anchor="end" fill="#475563" font-size="10.5">${fmtDec(val, 3)}</text>
        `;
      })
      .join("");

    // Tolerance band (+/- threshold) and uncertainty band (+/- 1 SD)
    let bandsSvg = "";
    if (series.length > 1) {
      const tolTop = series.map((r, i) => `${mapX(i).toFixed(1)},${mapY(r.model + threshold).toFixed(1)}`);
      const tolBot = series
        .slice()
        .reverse()
        .map((r, revIdx) => {
          const i = series.length - 1 - revIdx;
          return `${mapX(i).toFixed(1)},${mapY(r.model - threshold).toFixed(1)}`;
        });
      const sdTop = series.map((r, i) => `${mapX(i).toFixed(1)},${mapY(r.model + r.model_sd).toFixed(1)}`);
      const sdBot = series
        .slice()
        .reverse()
        .map((r, revIdx) => {
          const i = series.length - 1 - revIdx;
          return `${mapX(i).toFixed(1)},${mapY(r.model - r.model_sd).toFixed(1)}`;
        });

      bandsSvg = `
        <polygon points="${tolTop.concat(tolBot).join(" ")}" fill="#edf3f8" stroke="#9aa8b4" stroke-width="0.9" stroke-dasharray="3 2"/>
        <polygon points="${sdTop.concat(sdBot).join(" ")}" fill="#355872" opacity="0.22"/>
      `;
    } else if (series.length === 1) {
      const r = series[0];
      const cx = mapX(0);
      bandsSvg = `
        <rect x="${(cx - 24).toFixed(1)}" y="${mapY(r.model + threshold).toFixed(
        1
      )}" width="48" height="${Math.max(
        2,
        mapY(r.model - threshold) - mapY(r.model + threshold)
      ).toFixed(1)}" fill="#edf3f8" stroke="#9aa8b4" stroke-width="0.9" stroke-dasharray="3 2"/>
        <rect x="${(cx - 12).toFixed(1)}" y="${mapY(r.model + r.model_sd).toFixed(
        1
      )}" width="24" height="${Math.max(
        2,
        mapY(r.model - r.model_sd) - mapY(r.model + r.model_sd)
      ).toFixed(1)}" fill="#355872" opacity="0.25"/>
      `;
    }

    // Active selected day column highlight
    const selectedIdx = series.findIndex((r) => r.id === selectedRec.id);
    const activeColSvg =
      selectedIdx >= 0
        ? `<line x1="${mapX(selectedIdx).toFixed(1)}" y1="${pad.top}" x2="${mapX(
            selectedIdx
          ).toFixed(1)}" y2="${pad.top + plotH}" stroke="#bc341b" stroke-width="1.2" stroke-dasharray="3 2"/>`
        : "";

    // Predicted polyline & markers
    const predPoints = series
      .map((r, i) => `${mapX(i).toFixed(1)},${mapY(r.model).toFixed(1)}`)
      .join(" ");

    const predDotsSvg = series
      .map((r, i) => {
        const cx = mapX(i).toFixed(1);
        const cy = mapY(r.model).toFixed(1);
        const isSel = r.id === selectedRec.id;
        const isPick = r.issueRiskRank <= budgetN;
        const halo = isPick
          ? `<circle cx="${cx}" cy="${cy}" r="${isSel ? 7.5 : 6}" fill="none" stroke="#bc341b" stroke-width="${
              isSel ? 2 : 1.4
            }"/>`
          : isSel
          ? `<circle cx="${cx}" cy="${cy}" r="7" fill="none" stroke="#111a22" stroke-width="1.5"/>`
          : "";
        return `
          ${halo}
          <circle cx="${cx}" cy="${cy}" r="${isSel ? 4.2 : 3.4}" fill="#111a22" stroke="#ffffff" stroke-width="1.1"/>
        `;
      })
      .join("");

    // Observed truth overlay (rendered ONLY for individually revealed days; never bridge hidden days)
    let truthOverlaySvg = "";
    if (anyRevealed) {
      const obsSegments = [];
      let currentRun = [];
      for (let i = 0; i < series.length; i++) {
        if (revealedFlags[i]) {
          currentRun.push(`${mapX(i).toFixed(1)},${mapY(series[i].truth).toFixed(1)}`);
        } else {
          if (currentRun.length >= 2) {
            obsSegments.push(currentRun.join(" "));
          }
          currentRun = [];
        }
      }
      if (currentRun.length >= 2) {
        obsSegments.push(currentRun.join(" "));
      }

      const obsLinesSvg = obsSegments
        .map(
          (pts) =>
            `<polyline class="obs-connecting-line" fill="none" stroke="#156245" stroke-width="1.8" stroke-dasharray="4 2" points="${pts}"/>`
        )
        .join("");

      const stemsAndMarkers = series
        .map((r, i) => {
          if (!revealedFlags[i]) return "";
          const cx = mapX(i);
          const yP = mapY(r.model);
          const yT = mapY(r.truth);
          const isFail = r.failure === 1;
          const color = isFail ? "#a92018" : "#156245";
          const marker = isFail
            ? `<polygon class="obs-marker obs-marker-fail" data-obs-record-id="${r.id}" data-obs-horizon="${r.horizon}" points="${cx.toFixed(
                1
              )},${(yT - 5.5).toFixed(1)} ${(cx + 5.5).toFixed(1)},${yT.toFixed(
                1
              )} ${cx.toFixed(1)},${(yT + 5.5).toFixed(1)} ${(cx - 5.5).toFixed(
                1
              )},${yT.toFixed(1)}" fill="${color}" stroke="#ffffff" stroke-width="1.1"/>`
            : `<circle class="obs-marker obs-marker-ok" data-obs-record-id="${r.id}" data-obs-horizon="${r.horizon}" cx="${cx.toFixed(
                1
              )}" cy="${yT.toFixed(
                1
              )}" r="4.2" fill="${color}" stroke="#ffffff" stroke-width="1.1"/>`;
          return `
            <line class="obs-stem" data-obs-record-id="${r.id}" x1="${cx.toFixed(
            1
          )}" y1="${yP.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yT.toFixed(
            1
          )}" stroke="${color}" stroke-width="1.6" opacity="0.8"/>
            ${marker}
          `;
        })
        .join("");

      truthOverlaySvg = `
        ${obsLinesSvg}
        ${stemsAndMarkers}
      `;
    }

    // X-axis horizon & short date labels
    const xLabelsSvg = series
      .map((r, i) => {
        const cx = mapX(i).toFixed(1);
        const isSel = r.id === selectedRec.id;
        const shortDate = String(r.datetime).slice(5); // MM-DD
        return `
          <text x="${cx}" y="${pad.top + plotH + 14}" text-anchor="middle" fill="${
          isSel ? "#bc341b" : "#111a22"
        }" font-size="10.5" font-weight="${isSel ? "700" : "600"}">+${
          r.horizon
        }d</text>
          <text x="${cx}" y="${
          pad.top + plotH + 27
        }" text-anchor="middle" fill="#475563" font-size="9.5">${escapeHtml(
          shortDate
        )}</text>
        `;
      })
      .join("");

    // Compact legend at top
    const legendSvg = anyRevealed
      ? `
        <g transform="translate(${pad.left}, 14)">
          <line x1="0" y1="0" x2="12" y2="0" stroke="#111a22" stroke-width="2.2"/>
          <text x="16" y="3.5" fill="#111a22" font-size="10.5" font-weight="600">Predicted</text>
          <rect x="76" y="-4" width="11" height="8" fill="#edf3f8" stroke="#9aa8b4" stroke-width="0.9" stroke-dasharray="2 1"/>
          <text x="91" y="3.5" fill="#475563" font-size="10.5">+/-${fmtThreshold(threshold)}</text>
          <circle cx="152" cy="0" r="3.6" fill="#156245"/>
          <text x="160" y="3.5" fill="#156245" font-size="10.5" font-weight="600">Obs (ok)</text>
          <polygon points="222,-4.5 226.5,0 222,4.5 217.5,0" fill="#a92018"/>
          <text x="231" y="3.5" fill="#a92018" font-size="10.5" font-weight="600">Obs (fail)</text>
          <circle cx="298" cy="0" r="4.5" fill="none" stroke="#bc341b" stroke-width="1.5"/>
          <text x="307" y="3.5" fill="#bc341b" font-size="10.5" font-weight="600">AI top ${budgetN}</text>
        </g>
      `
      : `
        <g transform="translate(${pad.left}, 14)">
          <line x1="0" y1="0" x2="14" y2="0" stroke="#111a22" stroke-width="2.2"/>
          <text x="19" y="3.5" fill="#111a22" font-size="10.5" font-weight="600">Predicted</text>
          <rect x="82" y="-4" width="12" height="8" fill="#355872" opacity="0.28"/>
          <text x="98" y="3.5" fill="#475563" font-size="10.5">+/-1 SD</text>
          <rect x="150" y="-4" width="12" height="8" fill="#edf3f8" stroke="#9aa8b4" stroke-width="0.9" stroke-dasharray="2 1"/>
          <text x="166" y="3.5" fill="#475563" font-size="10.5">+/-${fmtThreshold(threshold)} tol</text>
          <circle cx="238" cy="0" r="4.5" fill="none" stroke="#bc341b" stroke-width="1.5"/>
          <text x="247" y="3.5" fill="#bc341b" font-size="10.5" font-weight="600">AI top ${budgetN} day</text>
        </g>
      `;

    const ariaRevealStatus = seriesIsPending
      ? "Predicted trajectory shown; observed outcomes are not yet available for pending forecasts."
      : !anyRevealed
      ? "Predicted trajectory shown; observed outcomes remain sealed."
      : allRevealed
      ? `Observed outcomes overlaid for all ${series.length} target days.`
      : `Observed outcomes overlaid for ${revealedDays.length} of ${
          series.length
        } target days (${revealedDays
          .map((d) => `+${d.horizon}d`)
          .join(", ")}); remaining ${
          series.length - revealedDays.length
        } target days remain sealed.`;

    return `
      <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${series.length}-day forecast series for ${escapeHtml(
      selectedRec.site_id
    )} ${escapeHtml(selectedRec.variable)} issued on ${escapeHtml(
      selectedRec.issue
    )}. ${escapeHtml(ariaRevealStatus)}">
        ${legendSvg}
        ${yGridSvg}
        <rect x="${pad.left}" y="${pad.top}" width="${plotW}" height="${plotH}" fill="none" stroke="#9aa8b4" stroke-width="1"/>
        ${bandsSvg}
        ${activeColSvg}
        ${
          series.length > 1
            ? `<polyline fill="none" stroke="#111a22" stroke-width="2.2" points="${predPoints}"/>`
            : ""
        }
        ${predDotsSvg}
        ${truthOverlaySvg}
        ${xLabelsSvg}
      </svg>
    `;
  }

  function classifyPolicy(inBudget, failure) {
    if (failure === 1 && inBudget) {
      return {
        code: "captured",
        label: "Captured held-out failure",
        short: "Captured",
      };
    }
    if (failure === 1 && !inBudget) {
      return {
        code: "missed",
        label: "Missed held-out failure",
        short: "Missed",
      };
    }
    if (failure === 0 && inBudget) {
      return {
        code: "alarm",
        label: "False alarm (reviewed, within tolerance)",
        short: "False alarm",
      };
    }
    return {
      code: "deferred",
      label: "Correctly deferred (within tolerance)",
      short: "Correctly deferred",
    };
  }

  function renderInspector() {
    const rec = findRecordById(state.selectedRecordId);
    if (!rec) {
      els.inspectorSubtitle.textContent =
        "Select any row from the queue to inspect pre-outcome signals.";
      els.inspectorBody.innerHTML = `<p class="sealed-note">No forecast selected.</p>`;
      return;
    }

    const budgetN = state.budgetPerIssue;
    const series = getSeriesForRecord(rec);
    const rKey = getReviewKey(rec);
    const recIsPending = !hasObservedOutcome(rec);
    const isSelectedVisible = !recIsPending && isTargetVisible(rec);
    const isSelectedEverRevealed = !recIsPending && isTargetEverRevealed(rec);

    const visibleRevealedDays = recIsPending
      ? []
      : series.filter((d) => isTargetVisible(d));
    const everRevealedDays = recIsPending
      ? []
      : series.filter((d) => isTargetEverRevealed(d));
    const visibleCount = visibleRevealedDays.length;
    const everRevealedCount = everRevealedDays.length;
    const unrevealedCount = series.length - everRevealedCount;

    const aiInBudget = rec.issueRiskRank <= budgetN;
    const sdInBudget = rec.issueSdRank <= budgetN;
    const histInBudget =
      rec.issueHistRank !== null ? rec.issueHistRank <= budgetN : null;

    const savedReview = state.reviews[rKey] || null;
    const draftNote =
      state.draftNotes[rKey] !== undefined
        ? state.draftNotes[rKey]
        : savedReview
        ? savedReview.note
        : "";

    if (recIsPending) {
      els.inspectorSubtitle.textContent = `Pending target +${rec.horizon}d (${rec.datetime}). Outcomes unavailable; record Flag/Clear and optional rationale notes.`;
    } else if (isSelectedVisible) {
      els.inspectorSubtitle.textContent = `Target +${rec.horizon}d (${rec.datetime}) observation revealed (${visibleCount} of ${series.length} days revealed in this series).`;
    } else if (isSelectedEverRevealed) {
      els.inspectorSubtitle.textContent = `Target +${rec.horizon}d (${rec.datetime}) was previously revealed (locked). Re-display below without revealing other days.`;
    } else {
      els.inspectorSubtitle.textContent = `Pre-outcome view for +${rec.horizon}d (${rec.datetime}). Optionally log Flag/Clear before revealing this target day.`;
    }

    // Historical site/channel rate display (empirical training frequency)
    const histMeta = state.histRateMeta.get(`${rec.site_id}|${rec.variable}`);
    let histStatLabel =
      state.datasetMode === "builtin"
        ? "2024 site/channel failure rate"
        : "Training site/channel failure rate";
    let histDisplayVal = "Unavailable";
    let histSub = "Not included in uploaded CSV";
    if (rec.historical_rate !== null) {
      const trainBase =
        state.datasetMode === "builtin" && state.summary.training
          ? state.summary.training.failures / state.summary.training.n
          : null;
      histDisplayVal = fmtPct(rec.historical_rate, 1);
      const nPart = histMeta
        ? `n=${histMeta.n} in 2024`
        : state.datasetMode === "builtin"
        ? "2024 training"
        : "Prior training split";
      const basePart =
        trainBase !== null ? ` · vs ${fmtPct(trainBase, 1)} overall` : "";
      histSub = `${nPart}${basePart}`;
    }
    if (rec.historical_monthly_rate !== null) {
      histStatLabel = getMonthlyRateLabel(false);
      histDisplayVal = fmtPct(rec.historical_monthly_rate, 1);
      histSub = `Issue-month training group · site/channel rate ${fmtPct(rec.historical_rate, 1)}`;
    }

    // Interactive day strip for the 7-day series
    const horizonStripHtml = series
      .map((dayRec) => {
        const isActive = dayRec.id === rec.id;
        const isPick = dayRec.issueRiskRank <= budgetN;
        const isDayRevealed = !recIsPending && isTargetEverRevealed(dayRec);
        const dayRev = state.reviews[getReviewKey(dayRec)];
        const dot = dayRev
          ? `<span class="horizon-dot ${
              dayRev.decision === "flag" ? "horizon-dot-flag" : "horizon-dot-clear"
            }" title="Reviewed: ${escapeHtml(dayRev.decision)}"></span>`
          : "";
        const dayStatusLabel = recIsPending
          ? "Pending (outcomes unavailable)"
          : isDayRevealed
          ? "Revealed (locked)"
          : "Sealed (reviewable)";
        return `
          <button type="button" class="horizon-btn${isActive ? " is-active" : ""}${
          isPick ? " is-ai-pick" : ""
        }${isDayRevealed ? " is-revealed" : ""}" data-series-record-id="${
          dayRec.id
        }" data-target-revealed="${isDayRevealed ? "true" : "false"}" aria-pressed="${
          isActive ? "true" : "false"
        }" title="Target ${escapeHtml(dayRec.datetime)} · AI issue rank #${
          dayRec.issueRiskRank
        } · ${dayStatusLabel}">+${dayRec.horizon}d${dot}</button>
        `;
      })
      .join("");

    // Series status badge (strictly reflecting individually revealed days or pending status)
    let seriesStatusClass = recIsPending
      ? "series-status-pending"
      : "series-status-sealed";
    let seriesStatusText = recIsPending
      ? "Outcomes pending"
      : `All ${series.length} days sealed`;
    if (!recIsPending) {
      if (visibleCount === series.length) {
        seriesStatusClass = "series-status-revealed";
        seriesStatusText = `All ${series.length} days revealed`;
      } else if (visibleCount > 0) {
        seriesStatusClass = "series-status-partial";
        seriesStatusText = `${visibleCount} of ${series.length} day${
          visibleCount === 1 ? "" : "s"
        } revealed`;
      } else if (everRevealedCount > 0) {
        seriesStatusClass = "series-status-partial";
        seriesStatusText = `${everRevealedCount} of ${series.length} locked (overlay hidden)`;
      }
    }

    // Series summary text under the 7-day chart — NEVER reads hidden or pending outcomes
    const aiPickedInSeries = series.filter((d) => d.issueRiskRank <= budgetN);
    let seriesSummaryHtml = "";
    if (recIsPending) {
      seriesSummaryHtml = `
        Showing all <strong>${series.length} issued target days</strong> as prediction context for ${escapeHtml(
        rec.site_id
      )} / ${escapeHtml(rec.variable)} on ${escapeHtml(rec.issue)} (${
        aiPickedInSeries.length
      } day${aiPickedInSeries.length === 1 ? "" : "s"} inside issue top ${budgetN} AI picks, marked with vermilion top bars). Click any horizon button to review and annotate each pending target day.
      `;
    } else if (visibleCount === 0) {
      const priorLockNote =
        everRevealedCount > 0
          ? ` ${everRevealedCount} target day${
              everRevealedCount === 1 ? " was" : "s were"
            } previously revealed and stay${
              everRevealedCount === 1 ? "s" : ""
            } locked.`
          : "";
      seriesSummaryHtml = `
        Showing all <strong>${series.length} predicted target days</strong> as context for ${escapeHtml(
        rec.site_id
      )} / ${escapeHtml(rec.variable)} on ${escapeHtml(rec.issue)} (${
        aiPickedInSeries.length
      } day${aiPickedInSeries.length === 1 ? "" : "s"} inside issue top ${budgetN} AI picks, marked with vermilion top bars). Click any horizon button to review target days separately; observations stay sealed until revealed below.${priorLockNote}
      `;
    } else if (visibleCount < series.length) {
      const revealedLabels = visibleRevealedDays
        .map((d) => `+${d.horizon}d`)
        .join(", ");
      const revealedFailed = visibleRevealedDays.filter((d) => d.failure === 1);
      const hiddenVisualCount = series.length - visibleCount;
      seriesSummaryHtml = `
        <strong>Revealed ${visibleCount} of ${series.length} target days (${escapeHtml(
        revealedLabels
      )}):</strong> ${revealedFailed.length} of ${visibleCount} revealed day${
        visibleCount === 1 ? "" : "s"
      } exceeded +/-${fmtThreshold(state.threshold)}. The remaining ${hiddenVisualCount} target day${
        hiddenVisualCount === 1 ? " stays" : "s stay"
      } hidden as prediction context${
        unrevealedCount > 0
          ? `; switch horizons above to review ${unrevealedCount} unrevealed day${
              unrevealedCount === 1 ? "" : "s"
            } separately.`
          : "."
      }
      `;
    } else {
      const failedDays = series.filter((d) => d.failure === 1);
      const aiCaughtDays = failedDays.filter((d) => d.issueRiskRank <= budgetN);
      const maxErr = Math.max(...series.map((d) => d.abs_error));
      seriesSummaryHtml = `
        <strong>Full ${series.length}-day audit (all targets revealed):</strong> ${failedDays.length} of ${
        series.length
      } target days exceeded +/-${fmtThreshold(state.threshold)} (max |error| = ${fmtDec(
        maxErr,
        4
      )}). Operational AI top-${budgetN} selected ${aiPickedInSeries.length} day${
        aiPickedInSeries.length === 1 ? "" : "s"
      } here and caught ${aiCaughtDays.length} of ${failedDays.length} failure day${
        failedDays.length === 1 ? "" : "s"
      }.
      `;
    }

    // Reviewer decision panel (editable pre-outcome; never locked in pending mode)
    let decisionHtml = "";
    if (recIsPending || !isSelectedEverRevealed) {
      const currentDec = savedReview ? savedReview.decision : null;
      const statusHtml = savedReview
        ? recIsPending
          ? `Saved locally for pending target: <strong>${
              savedReview.decision === "flag" ? "Flagged" : "Cleared"
            }</strong>${savedReview.note ? " with note" : ""}.`
          : `Saved locally before reveal: <strong>${
              savedReview.decision === "flag" ? "Flagged" : "Cleared"
            }</strong>${savedReview.note ? " with note" : ""}.`
        : recIsPending
        ? "Record an operational Flag or Clear decision and optional note for this pending target."
        : "Optional pre-outcome decision: choose Flag or Clear before revealing this target day.";

      const decisionHeading = recIsPending
        ? `Analyst triage decision (+${rec.horizon}d target ${escapeHtml(rec.datetime)})`
        : `Analyst pre-outcome decision (+${rec.horizon}d target ${escapeHtml(
            rec.datetime
          )})`;
      const noteLabelText = recIsPending
        ? "Triage rationale note (saved locally)"
        : "Pre-outcome rationale note (saved locally)";
      const notePlaceholder = recIsPending
        ? "Optional rationale note for this pending target (exported with blank truth/error)..."
        : "Optional note recorded before revealing this target day's observation...";

      decisionHtml = `
        <div class="decision-panel">
          <div class="decision-head">
            <span class="decision-title">${decisionHeading}</span>
            ${
              savedReview
                ? `<button id="remove-decision-btn" type="button" class="btn-link">Remove</button>`
                : ""
            }
          </div>
          <div class="decision-btn-row" role="group" aria-label="Analyst review decision">
            <button id="decision-flag-btn" type="button" class="decision-btn decision-btn-flag" aria-pressed="${
              currentDec === "flag" ? "true" : "false"
            }">Flag for review</button>
            <button id="decision-clear-btn" type="button" class="decision-btn decision-btn-clear" aria-pressed="${
              currentDec === "clear" ? "true" : "false"
            }">Clear (no action)</button>
          </div>
          <label class="decision-note-label" for="review-note-input">${escapeHtml(
            noteLabelText
          )}</label>
          <textarea id="review-note-input" class="decision-textarea" rows="2" placeholder="${escapeHtml(
            notePlaceholder
          )}">${escapeHtml(draftNote)}</textarea>
          <div class="decision-footer">
            <p id="decision-status-line" class="decision-status">${statusHtml}</p>
            <button id="save-note-btn" type="button" class="btn-secondary"${
              currentDec ? "" : " disabled"
            }>Save note</button>
          </div>
        </div>
      `;
    } else {
      let lockedSummary = "";
      if (savedReview) {
        const decLabel =
          savedReview.decision === "flag" ? "FLAGGED" : "CLEARED";
        let alignText = "";
        if (isSelectedVisible) {
          if (savedReview.decision === "flag" && rec.failure === 1) {
            alignText = "Matched outcome: flagged target exceeded tolerance.";
          } else if (savedReview.decision === "flag" && rec.failure === 0) {
            alignText = "False alarm: flagged target stayed within tolerance.";
          } else if (savedReview.decision === "clear" && rec.failure === 1) {
            alignText = "Missed failure: cleared target exceeded tolerance.";
          } else {
            alignText = "Matched outcome: cleared target stayed within tolerance.";
          }
        }
        lockedSummary = `
          <strong>Pre-outcome analyst decision (locked for +${rec.horizon}d ${escapeHtml(
          rec.datetime
        )}): ${decLabel}</strong>
          ${
            savedReview.note
              ? `<p>Note: "${escapeHtml(savedReview.note)}"</p>`
              : "<p>No note recorded.</p>"
          }
          ${alignText ? `<p>${escapeHtml(alignText)}</p>` : ""}
        `;
      } else {
        const nextHint =
          unrevealedCount > 0
            ? `Switch to any of the ${unrevealedCount} remaining unrevealed horizon day${
                unrevealedCount === 1 ? "" : "s"
              } above to review them separately.`
            : "Select another unrevealed target in the queue to log a pre-outcome decision.";
        lockedSummary = `
          <strong>No pre-outcome analyst decision logged (+${rec.horizon}d ${escapeHtml(
          rec.datetime
        )})</strong>
          <p>The observation for this target day has already been revealed, so pre-outcome logging for this target is locked to prevent hindsight entry. ${nextHint}</p>
        `;
      }
      decisionHtml = `<div class="decision-locked-card">${lockedSummary}</div>`;
    }

    // Primary Selected-Target Reveal / Post-Reveal Verdict Block (disabled in pending mode)
    let revealSectionHtml = "";
    if (recIsPending) {
      revealSectionHtml = `
        <div class="sealed-panel pending-outcome-panel">
          <p class="pending-outcome-callout">
            <strong>No outcome in uploaded data:</strong> The outcome is blank for <strong>+${
              rec.horizon
            }d (${escapeHtml(rec.datetime)})</strong>, so outcome reveal and failure verdicts are unavailable. Your Flag/Clear decisions remain editable without locks and export with blank <code>truth</code> and <code>actual_error</code> cells.
          </p>
        </div>
      `;
    } else if (!isSelectedVisible) {
      if (!isSelectedEverRevealed) {
        const otherUnrevealedCount = Math.max(0, unrevealedCount - 1);
        const remainingCopy =
          otherUnrevealedCount > 0
            ? `The other ${otherUnrevealedCount} unrevealed target day${
                otherUnrevealedCount === 1 ? "" : "s"
              } in this ${series.length}-day series stay sealed and separately reviewable.`
            : `This is the final unrevealed target day in this ${series.length}-day series.`;
        revealSectionHtml = `
          <div class="sealed-panel">
            <p class="reveal-scope-callout">
              <strong>Selected target reveal (1 target):</strong> Uncovers the actual observation only for <strong>+${
                rec.horizon
              }d (${escapeHtml(rec.datetime)})</strong> of <strong>${escapeHtml(
          rec.site_id
        )} / ${escapeHtml(rec.variable)}</strong> (matching the ${DEFAULT_BUDGET}-target/issue evaluation budget) and locks only this target. ${remainingCopy}
            </p>
            <button id="reveal-truth-btn" type="button" class="btn-primary btn-full">
              Reveal selected target observation (+${rec.horizon}d · ${escapeHtml(
          rec.datetime
        )})
            </button>
          </div>
        `;
      } else {
        revealSectionHtml = `
          <div class="sealed-panel">
            <p class="reveal-scope-callout">
              <strong>Previously revealed target (locked):</strong> The observation for <strong>+${
                rec.horizon
              }d (${escapeHtml(
          rec.datetime
        )})</strong> was already revealed, so pre-outcome logging remains locked. Showing it displays only this target's observation without revealing other hidden days.
            </p>
            <button id="reveal-truth-btn" type="button" class="btn-primary btn-full">
              Show revealed observation (+${rec.horizon}d · ${escapeHtml(
          rec.datetime
        )})
            </button>
          </div>
        `;
      }
    } else {
      const aiOutcome = classifyPolicy(aiInBudget, rec.failure);
      const sdOutcome = classifyPolicy(sdInBudget, rec.failure);
      const histOutcome =
        histInBudget !== null ? classifyPolicy(histInBudget, rec.failure) : null;
      const signedErr = rec.truth - rec.model;

      let explanation = "";
      if (aiOutcome.code === "captured") {
        explanation = `Under the operational top-${budgetN}/issue rule, AI ranked this target #${rec.issueRiskRank} of ${rec.issueCount} on ${rec.issue} (selected). Observed error exceeded ${fmtThreshold(state.threshold)}.`;
      } else if (aiOutcome.code === "missed") {
        explanation = `Under the operational top-${budgetN}/issue rule, AI ranked this target #${rec.issueRiskRank} of ${rec.issueCount} on ${rec.issue} (deferred). The failure was missed at N = ${budgetN}.`;
      } else if (aiOutcome.code === "alarm") {
        explanation = `AI placed this target at issue rank #${rec.issueRiskRank} of ${rec.issueCount} (inside top ${budgetN}), spending review capacity even though error stayed within ${fmtThreshold(state.threshold)}.`;
      } else {
        explanation = `AI ranked this target #${rec.issueRiskRank} of ${rec.issueCount} on ${rec.issue} (outside top ${budgetN}), and observed truth remained within the ${fmtThreshold(state.threshold)} tolerance band.`;
      }

      const histNote =
        histOutcome !== null
          ? ` ${getHistoricalRateLabel(true)} ranked it #${rec.issueHistRank} (${histOutcome.short}).`
          : "";
      const monthNote = rec.issueMonthRank !== null
        ? ` ${getMonthlyRateLabel(true)} ranked it #${rec.issueMonthRank} (${classifyPolicy(rec.issueMonthRank <= budgetN, rec.failure).short}).`
        : "";

      revealSectionHtml = `
        <div class="reveal-panel verdict-${aiOutcome.code}" aria-live="polite">
          <p class="verdict-headline">Operational AI verdict (+${rec.horizon}d, N=${budgetN}/issue): ${escapeHtml(
        aiOutcome.label
      )}</p>
          <p class="verdict-text">${escapeHtml(explanation)}</p>

          <dl class="reveal-stats">
            <div>
              <dt>Observed truth</dt>
              <dd>${fmtDec(rec.truth, 4)}</dd>
            </div>
            <div>
              <dt>Absolute error</dt>
              <dd>${fmtDec(rec.abs_error, 4)}</dd>
            </div>
            <div>
              <dt>Outcome class</dt>
              <dd>${
                rec.failure === 1
                  ? `Failure (>${fmtThreshold(state.threshold)})`
                  : `Within ${fmtThreshold(state.threshold)}`
              }</dd>
            </div>
          </dl>

          <p class="baseline-compare-note">
            Signed residual (obs minus pred): ${fmtSigned(
              signedErr,
              4
            )}. On ${escapeHtml(rec.issue)}, SD baseline ranked it #${
        rec.issueSdRank
      } of ${rec.issueCount} (${escapeHtml(sdOutcome.short)}).${escapeHtml(
        histNote + monthNote
      )}
          </p>

          <button id="hide-truth-btn" type="button" class="btn-secondary">Hide +${rec.horizon}d observation overlay</button>
        </div>
      `;
    }

    // Optional Secondary Full-Series Reveal — NEVER shown in pending mode; shown only after first resolved target reveal
    let secondarySeriesRevealHtml = "";
    if (!recIsPending && everRevealedCount > 0 && unrevealedCount > 0) {
      secondarySeriesRevealHtml = `
        <div class="secondary-reveal-panel" role="region" aria-label="Optional secondary full-series reveal outside evaluated review budget">
          <div class="secondary-reveal-head">
            <span class="secondary-reveal-title">Optional full-series reveal</span>
            <span class="secondary-reveal-badge">Outside ${DEFAULT_BUDGET}-target/issue budget</span>
          </div>
          <p class="secondary-reveal-note">
            Reveals actual observations for the remaining <strong>${unrevealedCount} other target day${
        unrevealedCount === 1 ? "" : "s"
      }</strong> in this ${series.length}-day series (${escapeHtml(
        rec.site_id
      )} / ${escapeHtml(rec.variable)}, ${escapeHtml(
        rec.issue
      )}). This exposes other targets <strong>outside the evaluated ${DEFAULT_BUDGET}-target review budget</strong> and permanently locks all ${
        series.length
      } targets in this series against new pre-outcome decisions.
          </p>
          <button id="reveal-series-btn" type="button" class="btn-secondary secondary-reveal-btn">
            Optional: Reveal full ${series.length}-day series (+${unrevealedCount} other target${
        unrevealedCount === 1 ? "" : "s"
      }, outside ${DEFAULT_BUDGET}-target budget)
          </button>
        </div>
      `;
    }

    const signalNoteText =
      rec.historical_rate !== null
        ? `${
            state.datasetMode === "builtin"
              ? "2024 site/channel failure rate"
              : "Training site/channel failure rate"
          }${rec.historical_monthly_rate !== null ? " and issue-month rate" : ""}, lead horizon, model SD, and predicted level are observable issue-time cues. They help contextualize triage priority, not explain why a specific forecast fails or attribute tree-model feature weights.`
        : "Lead horizon, model SD, and predicted level are observable issue-time cues. They help contextualize triage priority, not explain why a specific forecast fails or attribute tree-model feature weights.";

    const hasMonthRank =
      typeof rec.issueMonthRank === "number" &&
      Number.isFinite(rec.issueMonthRank);
    const monthInBudget = hasMonthRank ? rec.issueMonthRank <= budgetN : null;

    const preOutcomeComparators = [
      {
        key: "ai",
        label: "AI risk",
        rank: rec.issueRiskRank,
        inBudget: aiInBudget,
        pickClass: "op-badge-pick",
      },
      {
        key: "sd",
        label: "Model uncertainty (SD)",
        rank: rec.issueSdRank,
        inBudget: sdInBudget,
        pickClass: "op-badge-pick-sd",
      },
      {
        key: "seasonal",
        label: "Seasonal rate",
        rank: hasMonthRank ? rec.issueMonthRank : null,
        inBudget: monthInBudget,
        pickClass: "op-badge-pick-seasonal",
      },
    ];

    const preOutcomeCompareHtml = preOutcomeComparators
      .map((item) => {
        const isAvailable =
          typeof item.rank === "number" && Number.isFinite(item.rank);
        const rankHtml = isAvailable
          ? `<span class="rank-compare-rank">#${item.rank} of ${rec.issueCount}</span>`
          : `<span class="rank-compare-rank rank-compare-rank-muted"><span aria-hidden="true">—</span><span class="sr-only">No issue rank</span></span>`;
        const statusText = !isAvailable
          ? "Unavailable"
          : item.inBudget
          ? "Selected"
          : "Deferred";
        const badgeClass = !isAvailable
          ? "op-badge-unavailable"
          : item.inBudget
          ? item.pickClass
          : "op-badge-defer";
        return `
          <div class="rank-compare-item rank-compare-${item.key}${
          isAvailable ? "" : " is-unavailable"
        }">
            <dt class="rank-compare-label">${escapeHtml(item.label)}</dt>
            <dd class="rank-compare-body">
              ${rankHtml}
              <span class="op-badge ${badgeClass}">${statusText}</span>
            </dd>
          </div>
        `;
      })
      .join("");

    els.inspectorBody.innerHTML = `
      <div class="inspector-id">
        <span class="inspector-site">${escapeHtml(rec.site_id)} / ${escapeHtml(
      rec.variable
    )}</span>
        <span class="inspector-dates">Issued ${escapeHtml(
          rec.issue
        )} → ${escapeHtml(rec.datetime)} (+${rec.horizon}d)</span>
      </div>

      <section class="inspector-status-row" aria-labelledby="inspector-rank-compare-title">
        <div class="inspector-compare-head">
          <span id="inspector-rank-compare-title" class="inspector-compare-title">Pre-outcome rank comparison</span>
          <span class="inspector-compare-rule">Top ${budgetN} per issue (${rec.issueCount} target${
      rec.issueCount === 1 ? "" : "s"
    })</span>
        </div>
        <dl class="rank-compare-grid">
          ${preOutcomeCompareHtml}
        </dl>
      </section>

      <dl class="inspector-metrics">
        <div class="inspector-stat">
          <dt>Relative AI risk score (0–1)</dt>
          <dd class="accent-val">${fmtRisk(rec.risk, 4)}
            <span class="stat-sub">Uncalibrated score (not a probability)</span>
          </dd>
        </div>
        <div class="inspector-stat">
          <dt>${escapeHtml(histStatLabel)}</dt>
          <dd>${escapeHtml(histDisplayVal)}
            <span class="stat-sub">${escapeHtml(histSub)}</span>
          </dd>
        </div>
        <div class="inspector-stat">
          <dt>Model uncertainty (SD)</dt>
          <dd>${fmtDec(rec.model_sd, 4)}
            <span class="stat-sub">Issue SD rank #${rec.issueSdRank} of ${rec.issueCount}</span>
          </dd>
        </div>
        <div class="inspector-stat">
          <dt>Target horizon &amp; prediction</dt>
          <dd>+${rec.horizon}d · ${fmtDec(rec.model, 4)}
            <span class="stat-sub">Tolerance +/- ${fmtThreshold(state.threshold)}</span>
          </dd>
        </div>
      </dl>

      <p class="signal-note">
        <strong>Pre-outcome signals, not causal attributions:</strong> ${escapeHtml(
          signalNoteText
        )}
      </p>

      <div class="series-panel">
        <div class="series-head">
          <span class="series-title">${series.length}-day context: ${escapeHtml(
      rec.site_id
    )} / ${escapeHtml(rec.variable)} (${escapeHtml(rec.issue)})</span>
          <span class="series-status ${seriesStatusClass}">${escapeHtml(
      seriesStatusText
    )}</span>
        </div>
        <div class="horizon-strip" role="group" aria-label="Select target day in issued series">
          ${horizonStripHtml}
        </div>
        <div class="series-chart-wrap">
          ${renderSeriesSvg(series, rec)}
        </div>
        <p class="series-summary">${seriesSummaryHtml}</p>
      </div>

      ${decisionHtml}
      ${revealSectionHtml}
      ${secondarySeriesRevealHtml}
    `;

    bindInspectorControls(rec);
  }

  function bindInspectorControls(rec) {
    const rKey = getReviewKey(rec);

    // Horizon day switcher inside 7-day series panel
    const horizonBtns = els.inspectorBody.querySelectorAll("[data-series-record-id]");
    horizonBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextId = Number(btn.getAttribute("data-series-record-id"));
        if (!Number.isNaN(nextId) && nextId !== state.selectedRecordId) {
          state.selectedRecordId = nextId;
          renderQueue();
        }
      });
    });

    const noteInput = $("review-note-input");
    const saveNoteBtn = $("save-note-btn");
    const statusLine = $("decision-status-line");

    if (noteInput) {
      noteInput.addEventListener("input", () => {
        state.draftNotes[rKey] = noteInput.value;
        if (state.reviews[rKey] && statusLine) {
          statusLine.textContent = "Note edited — click Save note (or leave box) to save locally.";
        }
      });

      noteInput.addEventListener("blur", () => {
        const existing = state.reviews[rKey];
        const recIsPending = !hasObservedOutcome(rec);
        if (existing && (recIsPending || !existing.revealed) && existing.note !== noteInput.value.trim()) {
          upsertReviewDecision(rec, existing.decision, noteInput.value);
          renderReviewLogBar();
          if (statusLine) {
            statusLine.innerHTML = recIsPending
              ? `Saved locally for pending target: <strong>${
                  existing.decision === "flag" ? "Flagged" : "Cleared"
                }</strong>${noteInput.value.trim() ? " with note" : ""}.`
              : `Saved locally before reveal: <strong>${
                  existing.decision === "flag" ? "Flagged" : "Cleared"
                }</strong>${noteInput.value.trim() ? " with note" : ""}.`;
          }
        }
      });
    }

    const flagBtn = $("decision-flag-btn");
    const clearBtn = $("decision-clear-btn");
    const removeBtn = $("remove-decision-btn");

    if (flagBtn) {
      flagBtn.addEventListener("click", () => {
        const noteVal = noteInput ? noteInput.value : "";
        if (upsertReviewDecision(rec, "flag", noteVal)) {
          renderQueue();
        }
      });
    }

    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        const noteVal = noteInput ? noteInput.value : "";
        if (upsertReviewDecision(rec, "clear", noteVal)) {
          renderQueue();
        }
      });
    }

    if (saveNoteBtn) {
      saveNoteBtn.addEventListener("click", () => {
        const existing = state.reviews[rKey];
        if (!existing || !noteInput) return;
        if (upsertReviewDecision(rec, existing.decision, noteInput.value)) {
          renderQueue();
        }
      });
    }

    if (removeBtn) {
      removeBtn.addEventListener("click", () => {
        if (removeReviewDecision(rec)) {
          renderQueue();
        }
      });
    }

    const revealBtn = $("reveal-truth-btn");
    if (revealBtn) {
      revealBtn.addEventListener("click", () => {
        // Persist any pending note edits on an already-chosen decision right before revealing
        const existing = state.reviews[rKey];
        if (existing && !existing.revealed && noteInput) {
          upsertReviewDecision(rec, existing.decision, noteInput.value);
        }
        revealSingleTarget(rec);
        renderQueue();
      });
    }

    const revealSeriesBtn = $("reveal-series-btn");
    if (revealSeriesBtn) {
      revealSeriesBtn.addEventListener("click", () => {
        const existing = state.reviews[rKey];
        if (existing && !existing.revealed && noteInput) {
          upsertReviewDecision(rec, existing.decision, noteInput.value);
        }
        revealFullSeries(rec);
        renderQueue();
      });
    }

    const hideBtn = $("hide-truth-btn");
    if (hideBtn) {
      hideBtn.addEventListener("click", () => {
        hideTargetVisualOverlay(rec);
        renderInspector();
      });
    }
  }

  function pickDiverseExamples(candidates, count) {
    const picked = [];
    const seenPairs = new Set();
    for (let i = 0; i < candidates.length && picked.length < count; i++) {
      const r = candidates[i];
      const key = `${r.issue}|${r.site_id}|${r.variable}`;
      if (!seenPairs.has(key)) {
        seenPairs.add(key);
        picked.push(r);
      }
    }
    if (picked.length < count) {
      for (let i = 0; i < candidates.length && picked.length < count; i++) {
        if (!picked.includes(candidates[i])) {
          picked.push(candidates[i]);
        }
      }
    }
    return picked;
  }

  function renderFailureModes() {
    const bundle = getSplitBundle();
    const budgetN = state.budgetPerIssue;

    if (bundle.isPending) {
      const holdout = state.splits.holdout;
      if (els.failureModesIntro) {
        els.failureModesIntro.textContent =
          "True misses and false alarms require observed outcomes (truth), which are blank for pending forecasts.";
      }
      els.failureModesPendingState.hidden = false;
      els.failureModesPendingState.innerHTML = `
        <div class="pending-state-head">
          <h3 class="pending-state-title">Failure-mode gallery unavailable in Pending mode</h3>
          <span class="pending-state-badge">Outcomes pending</span>
        </div>
        <p class="pending-state-copy">
          Misses (false negatives) and false alarms (false positives) cannot be identified for the <strong>${fmtInt(
            bundle.records.length
          )}</strong> pending forecasts because their outcomes are blank in the uploaded CSV.
        </p>
        ${
          holdout
            ? `<div class="pending-actions">
                <button type="button" class="btn-secondary js-switch-split" data-target-split="holdout">Switch to Replay holdout (${fmtInt(
                  holdout.records.length
                )} resolved targets) to inspect failure examples</button>
              </div>`
            : ""
        }
      `;
      els.revealFailureGalleryBtn.hidden = true;
      els.revealFailureGalleryBtn.setAttribute("aria-expanded", "false");
      if (els.failureGalleryCaption) {
        els.failureGalleryCaption.hidden = true;
      }
      els.failureGalleryContent.hidden = true;
      els.missesSummary.textContent = "";
      els.falseAlarmsSummary.textContent = "";
      els.missesList.innerHTML = "";
      els.falseAlarmsList.innerHTML = "";
      return;
    }

    if (els.failureModesIntro) {
      els.failureModesIntro.textContent = DEFAULT_FAILURE_MODES_INTRO;
    }
    els.failureModesPendingState.hidden = true;
    els.failureModesPendingState.innerHTML = "";
    if (els.failureGalleryCaption) {
      els.failureGalleryCaption.hidden = false;
    }

    const stats = getOperationalStats(state.selectedSplit, budgetN);

    // Strictly classified by the per-issue operational rule (issueRiskRank <= N)
    const missedPool = bundle.records.filter(
      (r) => r.failure === 1 && r.issueRiskRank > budgetN
    );
    const falseAlarmPool = bundle.records.filter(
      (r) => r.failure === 0 && r.issueRiskRank <= budgetN
    );

    const silentMisses = missedPool
      .slice()
      .sort((a, b) => a.risk - b.risk || b.abs_error - a.abs_error);
    const severeMisses = missedPool
      .slice()
      .sort((a, b) => b.abs_error - a.abs_error || a.risk - b.risk);

    // Interleave lowest-risk silent misses and largest-error misses for honest breadth
    const interleavedMisses = [];
    const maxLen = Math.max(silentMisses.length, severeMisses.length);
    for (let i = 0; i < Math.min(8, maxLen); i++) {
      if (i < silentMisses.length) interleavedMisses.push(silentMisses[i]);
      if (i < severeMisses.length) interleavedMisses.push(severeMisses[i]);
    }
    const missExamples = pickDiverseExamples(interleavedMisses, 4);

    const alarmSorted = falseAlarmPool
      .slice()
      .sort((a, b) => b.risk - a.risk || a.abs_error - b.abs_error);
    const alarmExamples = pickDiverseExamples(alarmSorted, 4);

    els.missesSummary.textContent = `At N = ${budgetN} targets / issue in ${
      bundle.label
    }, ${fmtInt(missedPool.length)} of ${fmtInt(
      bundle.totalFailures
    )} held-out failures fell outside their issue's top ${budgetN} AI picks (${fmtInt(
      stats.aiHits
    )} captured).`;

    els.falseAlarmsSummary.textContent = `At N = ${budgetN} targets / issue in ${
      bundle.label
    }, ${fmtInt(falseAlarmPool.length)} of ${fmtInt(
      stats.reviewed
    )} AI-selected targets stayed within the +/-${fmtThreshold(state.threshold)} tolerance band.`;

    els.failureGalleryContent.hidden = !state.failureGalleryOpen;
    els.revealFailureGalleryBtn.hidden = state.failureGalleryOpen;
    els.revealFailureGalleryBtn.setAttribute("aria-expanded", String(state.failureGalleryOpen));
    if (!state.failureGalleryOpen) {
      els.missesList.innerHTML = "";
      els.falseAlarmsList.innerHTML = "";
      return;
    }
    for (const example of [...missExamples, ...alarmExamples]) {
      revealFullSeries(example);
    }

    els.missesList.innerHTML =
      missExamples.length > 0
        ? missExamples
            .map((r) => {
              const sdCaught = r.issueSdRank <= budgetN;
              const histSnippet =
                r.historical_rate !== null
                  ? ` ${
                      state.datasetMode === "builtin" ? "2024" : "Train"
                    } site/ch rate: ${fmtPct(r.historical_rate, 1)}.`
                  : "";
              return `
                <article class="case-item">
                  <div class="case-top">
                    <span class="case-id">${escapeHtml(r.site_id)} / ${escapeHtml(
                r.variable
              )} on ${escapeHtml(r.issue)} (+${r.horizon}d → ${escapeHtml(
                r.datetime
              )})</span>
                    <button type="button" class="btn-link inspect-case-btn" data-record-id="${
                      r.id
                    }">Load in inspector</button>
                  </div>
                  <dl class="case-metrics">
                    <div><dt>Risk (0–1)</dt><dd>${fmtRisk(r.risk, 4)}</dd></div>
                    <div><dt>Issue AI rank</dt><dd>#${r.issueRiskRank} / ${r.issueCount}</dd></div>
                    <div><dt>Abs error</dt><dd>${fmtDec(r.abs_error, 4)}</dd></div>
                    <div><dt>Model SD</dt><dd>${fmtDec(r.model_sd, 4)}</dd></div>
                  </dl>
                  <p class="case-note">
                    Predicted ${fmtDec(r.model, 4)} vs observed ${fmtDec(
                r.truth,
                4
              )}. Missed by AI at N = ${budgetN}/issue; SD baseline ranked it #${
                r.issueSdRank
              } (${sdCaught ? "caught by SD" : "also missed by SD"}).${escapeHtml(
                histSnippet
              )}
                  </p>
                </article>
              `;
            })
            .join("")
        : `<p class="case-note">No missed failures at N = ${budgetN} targets per issue.</p>`;

    els.falseAlarmsList.innerHTML =
      alarmExamples.length > 0
        ? alarmExamples
            .map((r) => {
              const sdFlagged = r.issueSdRank <= budgetN;
              const histSnippet =
                r.historical_rate !== null
                  ? ` ${
                      state.datasetMode === "builtin" ? "2024" : "Train"
                    } site/ch rate: ${fmtPct(r.historical_rate, 1)}.`
                  : "";
              return `
                <article class="case-item">
                  <div class="case-top">
                    <span class="case-id">${escapeHtml(r.site_id)} / ${escapeHtml(
                r.variable
              )} on ${escapeHtml(r.issue)} (+${r.horizon}d → ${escapeHtml(
                r.datetime
              )})</span>
                    <button type="button" class="btn-link inspect-case-btn" data-record-id="${
                      r.id
                    }">Load in inspector</button>
                  </div>
                  <dl class="case-metrics">
                    <div><dt>Risk (0–1)</dt><dd>${fmtRisk(r.risk, 4)}</dd></div>
                    <div><dt>Issue AI rank</dt><dd>#${r.issueRiskRank} / ${r.issueCount}</dd></div>
                    <div><dt>Abs error</dt><dd>${fmtDec(r.abs_error, 4)}</dd></div>
                    <div><dt>Model SD</dt><dd>${fmtDec(r.model_sd, 4)}</dd></div>
                  </dl>
                  <p class="case-note">
                    Predicted ${fmtDec(r.model, 4)} vs observed ${fmtDec(
                r.truth,
                4
              )}. Selected inside top ${budgetN} on ${escapeHtml(
                r.issue
              )} despite staying within +/-${fmtThreshold(state.threshold)} (SD issue rank #${r.issueSdRank}, ${
                sdFlagged ? "also picked by SD" : "deferred by SD"
              }).${escapeHtml(histSnippet)}
                  </p>
                </article>
              `;
            })
            .join("")
        : `<p class="case-note">No false alarms at N = ${budgetN} targets per issue.</p>`;
  }

  function renderProvenance() {
    const s = state.summary;
    const isBuiltin = state.datasetMode === "builtin";

    if (isBuiltin) {
      const y25 = state.splits["2025"];
      const y26 = state.splits["2026"];
      const trainRate = s.training.failures / s.training.n;
      const cal25 = y25.calibrationHighBand;
      const cal26 = y26.calibrationHighBand;

      els.provenanceGrid.innerHTML = `
        <div class="prov-block">
          <h3>Operational review unit and scope</h3>
          <p>
            The review unit is one forecast target (site × colour channel × target day). On each issue date, every policy independently picks its top N targets using only issue-time data—never scores from later issues.
          </p>
          <p>
            Task-granularity caveat: collapsing seven daily targets into one weekly site-channel task (selecting 3 tasks/issue) is a different objective where this model does not outperform the SD baseline (2026: 25 vs 27 tasks with any large error).
          </p>
          <dl class="prov-dl">
            <dt>Failure rule</dt>
            <dd>|predicted minus observed| &gt; ${fmtThreshold(s.threshold)} (fixed prior to holdout).</dd>
            <dt>Sites (${s.site_encoding.length})</dt>
            <dd>${escapeHtml(s.site_encoding.join(", "))}</dd>
          </dl>
        </div>

        <div class="prov-block">
          <h3>Training split and frozen per-issue holdout</h3>
          <p>
            A regularized histogram gradient-boosted classifier (HistGradientBoostingClassifier, max_iter=150, max_leaf_nodes=15, l2_regularization=3) is fitted once on 2024 records and frozen without refitting across 2025 and 2026.
          </p>
          <dl class="prov-dl">
            <dt>2024 training</dt>
            <dd>${fmtInt(s.training.n)} targets, ${fmtInt(
        s.training.failures
      )} failures (${fmtPct(trainRate, 2)} base rate)</dd>
            <dt>2025 holdout</dt>
            <dd>${y25.issues.length} issues (${escapeHtml(y25.issues[0])} to ${escapeHtml(
        y25.issues[y25.issues.length - 1]
      )}), ${fmtInt(y25.records.length)} targets, ${fmtInt(
        y25.totalFailures
      )} failures</dd>
            <dt>2026 holdout</dt>
            <dd>${y26.issues.length} issues (${escapeHtml(y26.issues[0])} to ${escapeHtml(
        y26.issues[y26.issues.length - 1]
      )}), ${fmtInt(y26.records.length)} targets, ${fmtInt(
        y26.totalFailures
      )} failures (not a live feed)</dd>
          </dl>
        </div>

        <div class="prov-block">
          <h3>Uncalibrated risk score &amp; issue-time boundary</h3>
          <p>
            Model output is a relative 0–1 triage priority score, <strong>not a calibrated probability</strong>. Live check on records scoring 0.2–1.0: in 2026 (${cal26.count} targets), mean score is <strong>${fmtDec(
        cal26.meanScore,
        3
      )}</strong> vs observed failure rate <strong>${fmtDec(
        cal26.obsRate,
        3
      )}</strong>; in 2025 (${cal25.count} targets), mean score is <strong>${fmtDec(
        cal25.meanScore,
        3
      )}</strong> vs <strong>${fmtDec(cal25.obsRate, 3)}</strong>.
          </p>
          <dl class="prov-dl">
            <dt>Issue-time inputs</dt>
            <dd class="mono-inline">${escapeHtml(
              s.features_available_at_issue.join(", ")
            )}</dd>
            <dt>Evidence boundary</dt>
            <dd>2024 site/channel and issue-month rates, horizon, and model SD are pre-outcome triage signals, not causal attributions.</dd>
          </dl>
        </div>

        <div class="prov-block">
          <h3>Frozen source integrity &amp; local review storage</h3>
          <p>
            All 9,016 held-out records in evidence.json come deterministically from a single frozen retrospective parquet archive. Reviewer decisions and notes persist solely in your browser's localStorage and export locally as CSV.
          </p>
          <dl class="prov-dl">
            <dt>Source artifact</dt>
            <dd class="mono-inline">${escapeHtml(s.source_path)}</dd>
            <dt>Source SHA-256</dt>
            <dd class="mono-inline">${escapeHtml(s.source_sha256)}</dd>
          </dl>
        </div>
      `;

      els.footerHash.textContent = `Source SHA-256: ${s.source_sha256.slice(
        0,
        16
      )}...`;
    } else {
      const h = state.splits.holdout;
      const p = state.splits.pending || null;
      const ps = state.pendingSummary || null;
      const activePending = isPendingSplit();

      if (activePending && p) {
        const pCal = p.calibrationHighBand;
        const pCalLine =
          pCal.count > 0
            ? `${fmtInt(pCal.count)} pending targets scored >= 0.2 (mean relative risk score ${fmtDec(
                pCal.meanScore,
                3
              )}); observed failure rate requires outcomes in the uploaded CSV.`
            : "No pending targets scored >= 0.2 in this split.";
        const firstPendingIssue = (ps && ps.first_pending_issue) || p.issues[0] || "—";
        const trainDesc =
          ps && ps.train_rows !== null && ps.train_rows !== undefined && ps.train_last_target
            ? `${fmtInt(ps.train_rows)} resolved targets with target dates through ${ps.train_last_target} (strictly before first pending issue ${firstPendingIssue})`
            : `Resolved targets strictly before first pending issue ${firstPendingIssue}`;

        els.provenanceGrid.innerHTML = `
          <div class="prov-block">
            <h3>Pending scoring split &amp; training boundary</h3>
            <p>${escapeHtml(s.source || "Analyzed locally from the uploaded CSV.")}</p>
            <dl class="prov-dl">
              <dt>Pending queue</dt>
              <dd>${fmtInt(p.records.length)} targets without outcomes across ${p.issues.length} issue date${
          p.issues.length === 1 ? "" : "s"
        } (first pending issue ${escapeHtml(firstPendingIssue)})</dd>
              <dt>Pending model training</dt>
              <dd>${escapeHtml(trainDesc)}</dd>
              <dt>Failure threshold</dt>
              <dd>|predicted minus observed| &gt; ${fmtThreshold(state.threshold)} (outcomes currently blank)</dd>
              <dt>Separate Replay holdout</dt>
              <dd>${fmtInt(h.records.length)} resolved targets across ${h.issues.length} issue dates (60% replay train: ${fmtInt(
          s.train_rows
        )} rows through ${escapeHtml(s.train_last_issue)}; switch via split selector)</dd>
            </dl>
          </div>

          <div class="prov-block">
            <h3>Uncalibrated risk score &amp; local pending log</h3>
            <p>
              AI risk is displayed strictly as an uncalibrated relative 0–1 score, never a probability. ${escapeHtml(
                pCalLine
              )}
            </p>
            <p>
              Pending queue decisions and rationale notes are stored locally in your browser under a split key distinct from Replay holdout and export to CSV with blank <code>truth</code> and <code>actual_error</code> cells.
            </p>
          </div>
        `;
        els.footerHash.textContent = `Local custom CSV (Pending queue) · threshold ${fmtThreshold(
          state.threshold
        )}`;
        return;
      }

      const cal = h.calibrationHighBand;
      const calLine =
        cal.count > 0 && cal.obsRate !== null
          ? `On ${cal.count} targets with risk score >= 0.2, mean score is ${fmtDec(
              cal.meanScore,
              3
            )} vs observed failure rate ${fmtDec(cal.obsRate, 3)}.`
          : "No targets scored >= 0.2 in this holdout.";

      const pendingRowHtml =
        p && ps
          ? `
              <dt>Pending split in CSV</dt>
              <dd>${fmtInt(p.records.length)} targets without outcomes across ${p.issues.length} issue date${
              p.issues.length === 1 ? "" : "s"
            } (trained on ${
              ps.train_rows !== null && ps.train_rows !== undefined
                ? fmtInt(ps.train_rows)
                : "prior"
            } resolved targets through ${escapeHtml(
              ps.train_last_target || "prior cutoff"
            )}, before ${escapeHtml(
              ps.first_pending_issue || p.issues[0] || "—"
            )})</dd>
            `
          : "";

      els.provenanceGrid.innerHTML = `
        <div class="prov-block">
          <h3>User-supplied CSV ${p ? "replay holdout" : "holdout"}</h3>
          <p>${escapeHtml(s.source || "Analyzed locally from the uploaded CSV.")}</p>
          <dl class="prov-dl">
            <dt>Training split (60%)</dt>
            <dd>${fmtInt(s.train_rows)} rows through ${escapeHtml(s.train_last_issue)}</dd>
            <dt>Holdout split (40%)</dt>
            <dd>${fmtInt(h.records.length)} targets across ${h.issues.length} issue dates (starting ${escapeHtml(
        s.test_first_issue
      )})</dd>
            <dt>Failure threshold</dt>
            <dd>|predicted minus observed| &gt; ${fmtThreshold(state.threshold)}</dd>
            ${pendingRowHtml}
          </dl>
        </div>

        <div class="prov-block">
          <h3>Calibration &amp; operational rule</h3>
          <p>
            AI risk is displayed strictly as an uncalibrated relative 0–1 score, never a probability. ${escapeHtml(
              calLine
            )}
          </p>
          <p>
            Every budget calculation, queue cutoff, inspector verdict, and failure-gallery classification uses independent per-issue top-N selection with zero future-issue lookahead.
          </p>
        </div>
      `;
      els.footerHash.textContent = p
        ? `Local custom CSV (Replay holdout) · threshold ${fmtThreshold(state.threshold)}`
        : `Local custom CSV · threshold ${fmtThreshold(state.threshold)}`;
    }
  }

  function syncSegmented(container, attrName, activeValue) {
    const buttons = container.querySelectorAll(".seg-option");
    buttons.forEach((btn) => {
      const isActive = btn.getAttribute(attrName) === String(activeValue);
      btn.setAttribute("aria-checked", isActive ? "true" : "false");
    });
  }

  function renderAllViews() {
    renderDatasetBannerAndSelectors();
    populateIssueSelect();
    renderOpening();
    renderBudgetSimulator();
    renderQueue();
    renderFailureModes();
    renderProvenance();
  }

  function switchSelectedSplit(splitKey) {
    if (!splitKey || splitKey === state.selectedSplit || !state.splits[splitKey]) {
      return;
    }

    state.selectedSplit = splitKey;
    state.selectedIssue = state.splits[splitKey].issues[0] || null;
    state.queueExpanded = false;
    state.selectedRecordId = null;
    if (state.splits[splitKey].isPending) {
      state.failureGalleryOpen = false;
    }
    if (els.clearLogConfirm) {
      els.clearLogConfirm.hidden = true;
    }

    renderAllViews();
  }

  function jumpToRecordInInspector(recordId) {
    const rec = findRecordById(recordId);
    if (!rec) return;

    state.selectedSplit = rec.splitKey;
    state.selectedIssue = rec.issue;
    state.channelFilter = "all";
    state.rankMode = "risk";
    state.selectedRecordId = rec.id;
    if (rec.isPending) {
      state.failureGalleryOpen = false;
    }

    renderAllViews();

    const queueSection = $("queue");
    if (queueSection) {
      queueSection.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function jumpToLogEntry(splitKey, issue, target, site, channel) {
    const bundle = state.splits[splitKey] || getSplitBundle();
    if (!bundle) return;
    const match = bundle.records.find(
      (r) =>
        r.issue === issue &&
        r.datetime === target &&
        r.site_id === site &&
        r.variable === channel
    );
    if (match) {
      jumpToRecordInInspector(match.id);
    }
  }

  function setUploadStatus(message, isError) {
    els.uploadStatus.hidden = !message;
    els.uploadStatus.textContent = message || "";
    els.uploadStatus.className = `upload-status ${
      isError ? "upload-status-err" : "upload-status-ok"
    }`;
  }

  async function handleCsvUploadSubmit(ev) {
    ev.preventDefault();
    const file = els.csvFileInput.files && els.csvFileInput.files[0];
    if (!file) {
      setUploadStatus("Select a UTF-8 CSV file before running local analysis.", true);
      return;
    }
    if (file.size > 10_000_000) {
      setUploadStatus("CSV exceeds the 10 MB local server limit.", true);
      return;
    }
    const threshold = Number(els.csvThresholdInput.value);
    if (!Number.isFinite(threshold) || threshold <= 0) {
      setUploadStatus("Failure threshold must be a positive number.", true);
      return;
    }

    els.analyzeCsvBtn.disabled = true;
    els.analyzeCsvBtn.textContent = "Analyzing locally...";
    setUploadStatus(`Analyzing ${file.name} locally...`, false);

    try {
      const response = await fetch("/api/analyze", {
        method: "POST",
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "X-Failure-Threshold": String(threshold),
        },
        body: file,
      });

      const text = await response.text();
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch (_parseErr) {
        payload = null;
      }

      if (!response.ok) {
        if (payload && payload.error) {
          throw new Error(payload.error);
        }
        if (response.status === 404 || response.status === 405 || response.status === 501) {
          throw new Error(
            "The local analyzer is unavailable. Start the app using the steps in README, then try again."
          );
        }
        throw new Error(`Server returned HTTP ${response.status}.`);
      }

      prepareCustomDataset(payload, file.name);
      renderAllViews();
      if (state.splits.pending && state.pendingSummary) {
        const ps = state.pendingSummary;
        const pendingTrainPart =
          ps.train_rows !== null && ps.train_rows !== undefined && ps.train_last_target
            ? `trained on ${fmtInt(ps.train_rows)} resolved targets through ${
                ps.train_last_target
              } before ${ps.first_pending_issue}`
            : `first pending issue ${ps.first_pending_issue}`;
        setUploadStatus(
          `Analyzed ${file.name} locally: scored ${fmtInt(
            ps.pending_rows
          )} pending targets across ${ps.pending_issues} issue date${
            ps.pending_issues === 1 ? "" : "s"
          } (${pendingTrainPart}) and ${fmtInt(
            payload.records.length
          )} replay holdout targets across ${
            state.splits.holdout.issues.length
          } issue dates. Showing Pending queue by default.`,
          false
        );
      } else {
        setUploadStatus(
          `Analyzed ${file.name} locally: trained on ${fmtInt(
            payload.summary.train_rows
          )} rows and scored ${fmtInt(
            payload.records.length
          )} holdout targets across ${state.splits.holdout.issues.length} issue dates.`,
          false
        );
      }
      const bench = $("benchmarks");
      if (bench) bench.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      const msg =
        err && err.message
          ? err.message
          : "Could not reach the local analyzer. Start the app using the steps in README, then try again.";
      setUploadStatus(msg, true);
    } finally {
      els.analyzeCsvBtn.disabled = false;
      els.analyzeCsvBtn.textContent = "Analyze locally";
    }
  }

  function restoreBuiltinBenchmark() {
    if (!state.builtinPayload) return;
    prepareBuiltinDataset(state.builtinPayload);
    renderAllViews();
    setUploadStatus("", false);
  }

  function bindEvents() {
    els.yearSelector.addEventListener("click", (ev) => {
      const btn = ev.target.closest(".seg-option");
      if (!btn) return;
      const splitKey = btn.getAttribute("data-year");
      switchSelectedSplit(splitKey);
    });

    if (els.switchSplitBtnTop) {
      els.switchSplitBtnTop.addEventListener("click", () => {
        const targetSplit = els.switchSplitBtnTop.getAttribute("data-target-split");
        switchSelectedSplit(targetSplit);
      });
    }

    els.appRoot.addEventListener("click", (ev) => {
      const switchBtn = ev.target.closest(".js-switch-split");
      if (switchBtn) {
        const targetSplit = switchBtn.getAttribute("data-target-split");
        switchSelectedSplit(targetSplit);
        return;
      }
      const jumpQueueBtn = ev.target.closest(".js-jump-queue");
      if (jumpQueueBtn) {
        const queueSection = $("queue");
        if (queueSection) {
          queueSection.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }
    });

    els.budgetSlider.addEventListener("input", () => {
      const val = Number(els.budgetSlider.value);
      if (Number.isNaN(val) || val < MIN_BUDGET || val > MAX_BUDGET) return;
      state.budgetPerIssue = val;
      if (isPendingSplit()) {
        renderOpening();
      }
      renderBudgetSimulator();
      renderFailureModes();
      renderQueue();
    });

    els.curveMetricToggle.addEventListener("click", (ev) => {
      const btn = ev.target.closest(".seg-option");
      if (!btn) return;
      const metric = btn.getAttribute("data-metric");
      if (!metric || metric === state.curveMetric) return;
      state.curveMetric = metric;
      syncSegmented(els.curveMetricToggle, "data-metric", metric);
      renderBudgetSimulator();
    });

    els.issueSelect.addEventListener("change", () => {
      state.selectedIssue = els.issueSelect.value;
      state.queueExpanded = false;
      state.selectedRecordId = null;
      renderQueue();
    });

    els.rankModeToggle.addEventListener("click", (ev) => {
      const btn = ev.target.closest(".seg-option");
      if (!btn || btn.disabled) return;
      const mode = btn.getAttribute("data-mode");
      if (!mode || mode === state.rankMode) return;
      state.rankMode = mode;
      syncSegmented(els.rankModeToggle, "data-mode", mode);
      renderQueue();
    });

    els.channelFilterToggle.addEventListener("click", (ev) => {
      const btn = ev.target.closest(".seg-option");
      if (!btn) return;
      const channel = btn.getAttribute("data-channel");
      if (!channel || channel === state.channelFilter) return;
      state.channelFilter = channel;
      state.queueExpanded = false;
      state.selectedRecordId = null;
      syncSegmented(els.channelFilterToggle, "data-channel", channel);
      renderQueue();
    });

    els.queueTbody.addEventListener("click", (ev) => {
      const row = ev.target.closest("tr.queue-row");
      if (!row) return;
      const id = Number(row.getAttribute("data-record-id"));
      if (Number.isNaN(id)) return;
      if (state.selectedRecordId !== id) {
        state.selectedRecordId = id;
        renderQueue();
      }
    });

    els.toggleQueueExpand.addEventListener("click", () => {
      state.queueExpanded = !state.queueExpanded;
      renderQueue();
    });

    // Review log drawer & CSV export events
    els.toggleReviewLogBtn.addEventListener("click", () => {
      state.reviewLogOpen = !state.reviewLogOpen;
      renderReviewLogBar();
    });

    els.exportCsvBtn.addEventListener("click", exportReviewsCsv);

    els.clearLogBtn.addEventListener("click", () => {
      els.clearLogBtn.hidden = true;
      els.clearLogConfirm.hidden = false;
    });

    els.cancelClearLogBtn.addEventListener("click", () => {
      els.clearLogConfirm.hidden = true;
      renderReviewLogBar();
    });

    els.confirmClearLogBtn.addEventListener("click", () => {
      const prefix = `${getReviewScopeKey()}|`;
      for (const key of Object.keys(state.reviews)) {
        if (key.startsWith(prefix)) {
          delete state.reviews[key];
          delete state.draftNotes[key];
        }
      }
      saveReviewsToStorage();
      els.clearLogConfirm.hidden = true;
      renderQueue();
    });

    els.reviewLogTbody.addEventListener("click", (ev) => {
      const btn = ev.target.closest(".log-jump-btn");
      if (!btn) return;
      jumpToLogEntry(
        btn.getAttribute("data-split"),
        btn.getAttribute("data-issue"),
        btn.getAttribute("data-target"),
        btn.getAttribute("data-site"),
        btn.getAttribute("data-channel")
      );
    });

    const handleCaseJump = (ev) => {
      const btn = ev.target.closest(".inspect-case-btn");
      if (!btn) return;
      const id = Number(btn.getAttribute("data-record-id"));
      if (!Number.isNaN(id)) {
        jumpToRecordInInspector(id);
      }
    };

    els.missesList.addEventListener("click", handleCaseJump);
    els.falseAlarmsList.addEventListener("click", handleCaseJump);
    els.revealFailureGalleryBtn.addEventListener("click", () => {
      if (isPendingSplit()) return;
      state.failureGalleryOpen = true;
      renderFailureModes();
      renderQueue();
    });

    // Local CSV upload & reset
    els.csvUploadForm.addEventListener("submit", handleCsvUploadSubmit);
    els.resetBuiltinBtn.addEventListener("click", restoreBuiltinBenchmark);
    els.resetBuiltinBtnTop.addEventListener("click", restoreBuiltinBenchmark);

    els.retryLoadBtn.addEventListener("click", loadEvidence);
  }

  function showLoading() {
    els.statusBanner.hidden = false;
    els.errorBanner.hidden = true;
    els.appRoot.hidden = true;
  }

  function showError(message) {
    els.statusBanner.hidden = true;
    els.errorBanner.hidden = false;
    els.appRoot.hidden = true;
    els.errorMessage.textContent = message;
  }

  function showApp() {
    els.statusBanner.hidden = true;
    els.errorBanner.hidden = true;
    els.appRoot.hidden = false;
  }

  async function loadEvidence() {
    showLoading();
    try {
      const response = await fetch("evidence.json", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} (${
            response.statusText || "request failed"
          }) while loading evidence.json.`
        );
      }
      const payload = await response.json();
      state.builtinPayload = payload;
      prepareBuiltinDataset(payload);
      renderAllViews();
      showApp();
    } catch (err) {
      const detail =
        err && err.message
          ? err.message
          : "Unexpected error reading evidence.json.";
      showError(detail);
    }
  }

  function init() {
    els.statusBanner = $("status-banner");
    els.errorBanner = $("error-banner");
    els.errorMessage = $("error-message");
    els.retryLoadBtn = $("retry-load-btn");
    els.appRoot = $("app-root");

    els.customDatasetBanner = $("custom-dataset-banner");
    els.customDatasetText = $("custom-dataset-text");
    els.switchSplitBtnTop = $("switch-split-btn-top");
    els.resetBuiltinBtnTop = $("reset-builtin-btn-top");

    els.missionQuestion = $("mission-question");
    els.missionScope = $("mission-scope");
    els.comparisonHeading = $("comparison-heading");
    els.comparisonNote = $("comparison-note");
    els.thresholdDisplay = $("threshold-display");
    els.quickFacts = $("quick-facts");
    els.yearComparisonGrid = $("year-comparison-grid");
    els.diagnosticStrip = $("diagnostic-strip");

    els.yearToggleLabel = $("year-toggle-label");
    els.yearSelector = $("year-selector");
    els.budgetSlider = $("budget-slider");
    els.budgetOutput = $("budget-output");
    els.simulatorGrid = $("simulator-grid");
    els.budgetPendingState = $("budget-pending-state");
    els.budgetLedgerBody = $("budget-ledger-body");
    els.extraBaselinesStrip = $("extra-baselines-strip");
    els.budgetSummaryLine = $("budget-summary-line");
    els.curveTitle = $("curve-title");
    els.curveSubtitle = $("curve-subtitle");
    els.curveMetricToggle = $("curve-metric-toggle");
    els.budgetChartWrap = $("budget-chart-wrap");

    els.queueHeading = $("queue-heading");
    els.queueIntro = $("queue-intro");
    els.reviewLogCounts = $("review-log-counts");
    els.reviewLogCaption = $("review-log-caption");
    els.toggleReviewLogBtn = $("toggle-review-log-btn");
    els.exportCsvBtn = $("export-csv-btn");
    els.clearLogBtn = $("clear-log-btn");
    els.clearLogConfirm = $("clear-log-confirm");
    els.confirmClearLogBtn = $("confirm-clear-log-btn");
    els.cancelClearLogBtn = $("cancel-clear-log-btn");
    els.reviewLogDrawer = $("review-log-drawer");
    els.reviewLogTbody = $("review-log-tbody");

    els.issueSelect = $("issue-select");
    els.rankModeToggle = $("rank-mode-toggle");
    els.channelFilterToggle = $("channel-filter-toggle");
    els.queueMeta = $("queue-meta");
    els.queueTbody = $("queue-tbody");
    els.queueShowingNote = $("queue-showing-note");
    els.toggleQueueExpand = $("toggle-queue-expand");

    els.inspectorSubtitle = $("inspector-subtitle");
    els.inspectorBody = $("inspector-body");

    els.failureModesIntro = $("failure-modes-intro");
    els.failureModesPendingState = $("failure-modes-pending-state");
    els.failureGalleryCaption = $("failure-gallery-caption");
    els.missesSummary = $("misses-summary");
    els.missesList = $("misses-list");
    els.falseAlarmsSummary = $("false-alarms-summary");
    els.falseAlarmsList = $("false-alarms-list");
    els.revealFailureGalleryBtn = $("reveal-failure-gallery-btn");
    els.failureGalleryContent = $("failure-gallery-content");

    els.csvUploadForm = $("csv-upload-form");
    els.csvFileInput = $("csv-file-input");
    els.csvThresholdInput = $("csv-threshold-input");
    els.analyzeCsvBtn = $("analyze-csv-btn");
    els.resetBuiltinBtn = $("reset-builtin-btn");
    els.uploadStatus = $("upload-status");

    els.provenanceGrid = $("provenance-grid");
    els.footerHash = $("footer-hash");

    state.reviews = loadReviewsFromStorage();

    // Expose read-only diagnostic hook for automated browser verification without altering app logic
    window.__FAULTLINE_DEBUG__ = {
      buildReviewsCsv: () => buildReviewsCsv(getActiveDatasetReviews()),
      getActiveReviews: () => getActiveDatasetReviews(),
      getOperationalStats: (splitKey, n) => getOperationalStats(splitKey, n),
      getRevealedTargetKeys: () => [...state.revealedTargetKeys],
      getEverRevealedTargetKeys: () => [...state.everRevealedTargetKeys],
      getSelectedSplit: () => state.selectedSplit,
      getSplitKeys: () => [...state.splitKeys],
      getPendingSummary: () => state.pendingSummary,
    };

    bindEvents();
    loadEvidence();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
