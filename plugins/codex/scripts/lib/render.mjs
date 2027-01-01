import { t } from "./i18n.mjs";

const TITLE_KEYS = new Map([
  ["Codex Review", "title.review"],
  ["Codex Adversarial Review", "title.adversarial_review"],
  ["Codex Audit", "title.audit"],
  ["Codex Task", "title.task"],
  ["Codex Resume", "title.resume"],
  ["Codex Imagine", "title.imagine"],
  ["Codex Stop Gate Review", "title.stop_gate"]
]);

/** Job titles are stored in English, because the code compares them. */
export function displayTitle(title) {
  const key = TITLE_KEYS.get(title);
  return key ? t(key) : title;
}

/** The label of a target goes into the prompt, so it stays in English. */
export function describeTarget(target) {
  switch (target.mode) {
    case "branch":
      return t("target.branch", { base: target.baseRef });
    case "repository":
      return t("target.repository");
    default:
      return t("target.working_tree");
  }
}

function severityRank(severity) {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    default:
      return 3;
  }
}

function formatLineRange(finding) {
  if (!finding.line_start) {
    return "";
  }
  if (!finding.line_end || finding.line_end === finding.line_start) {
    return `:${finding.line_start}`;
  }
  return `:${finding.line_start}-${finding.line_end}`;
}

const VERDICTS = ["approve", "needs-attention"];
const SEVERITIES = ["critical", "high", "medium", "low"];

/** Returns why the data is not a usable review, or null. */
export function validateReviewResultShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return t("shape.not_object");
  }
  if (typeof data.verdict !== "string" || !data.verdict.trim()) {
    return t("shape.missing_string", { field: "verdict" });
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return t("shape.missing_string", { field: "summary" });
  }
  if (!Array.isArray(data.findings)) {
    return t("shape.missing_array", { field: "findings" });
  }
  if (!Array.isArray(data.next_steps)) {
    return t("shape.missing_array", { field: "next_steps" });
  }
  if (!VERDICTS.includes(data.verdict.trim())) {
    return t("shape.unknown_verdict", { verdict: data.verdict.trim() });
  }
  for (const [index, finding] of data.findings.entries()) {
    if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
      return t("shape.finding_not_object", { number: index + 1 });
    }
    const missing = ["title", "body", "file"].find((key) => typeof finding[key] !== "string" || !finding[key].trim());
    if (missing) {
      return t("shape.finding_missing", { number: index + 1, field: missing });
    }
    if (!SEVERITIES.includes(finding.severity)) {
      return t("shape.finding_severity", { number: index + 1 });
    }
  }
  return null;
}

function normalizeReviewFinding(finding, index) {
  const source = finding && typeof finding === "object" && !Array.isArray(finding) ? finding : {};
  const lineStart = Number.isInteger(source.line_start) && source.line_start > 0 ? source.line_start : null;
  const lineEnd =
    Number.isInteger(source.line_end) && source.line_end > 0 && (!lineStart || source.line_end >= lineStart)
      ? source.line_end
      : lineStart;

  return {
    severity: typeof source.severity === "string" && source.severity.trim() ? source.severity.trim() : "low",
    title: typeof source.title === "string" && source.title.trim() ? source.title.trim() : `Finding ${index + 1}`,
    body: typeof source.body === "string" && source.body.trim() ? source.body.trim() : "No details provided.",
    file: typeof source.file === "string" && source.file.trim() ? source.file.trim() : "unknown",
    line_start: lineStart,
    line_end: lineEnd,
    recommendation: typeof source.recommendation === "string" ? source.recommendation.trim() : ""
  };
}

function normalizeReviewResultData(data) {
  return {
    verdict: data.verdict.trim(),
    summary: data.summary.trim(),
    findings: data.findings.map((finding, index) => normalizeReviewFinding(finding, index)),
    next_steps: data.next_steps
      .filter((step) => typeof step === "string" && step.trim())
      .map((step) => step.trim())
  };
}

function isStructuredReviewStoredResult(storedJob) {
  const result = storedJob?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  return (
    Object.prototype.hasOwnProperty.call(result, "result") ||
    Object.prototype.hasOwnProperty.call(result, "parseError")
  );
}

function formatJobLine(job) {
  const parts = [job.id, `${job.status || "unknown"}`];
  if (job.kindLabel) {
    parts.push(job.kindLabel);
  }
  if (job.title) {
    parts.push(displayTitle(job.title));
  }
  return parts.join(" | ");
}

function escapeMarkdownCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function formatCodexResumeCommand(job) {
  if (!job?.threadId) {
    return null;
  }
  return `codex resume ${job.threadId}`;
}

function appendActiveJobsTable(lines, jobs) {
  lines.push(t("status.active"));
  lines.push(t("status.table"));
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const job of jobs) {
    const actions = [`/codex:status ${job.id}`];
    if (job.status === "queued" || job.status === "running") {
      actions.push(`/codex:cancel ${job.id}`);
    }
    lines.push(
      `| ${escapeMarkdownCell(job.id)} | ${escapeMarkdownCell(job.kindLabel)} | ${escapeMarkdownCell(job.status)} | ${escapeMarkdownCell(job.phase ?? "")} | ${escapeMarkdownCell(job.elapsed ?? "")} | ${escapeMarkdownCell(job.threadId ?? "")} | ${escapeMarkdownCell(job.summary ?? "")} | ${actions.map((action) => `\`${action}\``).join("<br>")} |`
    );
  }
}

function pushJobDetails(lines, job, options = {}) {
  lines.push(`- ${formatJobLine(job)}`);
  if (job.summary) {
    lines.push(`  ${t("status.summary", { value: job.summary })}`);
  }
  if (job.phase) {
    lines.push(`  ${t("status.phase", { value: job.phase })}`);
  }
  if (options.showElapsed && job.elapsed) {
    lines.push(`  ${t("status.elapsed", { value: job.elapsed })}`);
  }
  if (options.showDuration && job.duration) {
    lines.push(`  ${t("status.duration", { value: job.duration })}`);
  }
  if (job.threadId) {
    lines.push(`  ${t("status.session", { value: job.threadId })}`);
  }
  const resumeCommand = formatCodexResumeCommand(job);
  if (resumeCommand) {
    lines.push(`  ${t("status.resume", { value: resumeCommand })}`);
  }
  if (job.logFile && options.showLog) {
    lines.push(`  ${t("status.log", { value: job.logFile })}`);
  }
  if ((job.status === "queued" || job.status === "running") && options.showCancelHint) {
    lines.push(`  ${t("status.cancel", { value: `/codex:cancel ${job.id}` })}`);
  }
  if (job.status !== "queued" && job.status !== "running" && options.showResultHint) {
    lines.push(`  ${t("status.result", { value: `/codex:result ${job.id}` })}`);
  }
  if (job.status !== "queued" && job.status !== "running" && job.jobClass === "task" && job.write && options.showReviewHint) {
    lines.push(`  ${t("status.review_changes", { value: "/codex:review --wait" })}`);
    lines.push(`  ${t("status.stricter_review", { value: "/codex:adversarial-review --wait" })}`);
  }
  if (job.progressPreview?.length) {
    lines.push(`  ${t("status.progress")}`);
    for (const line of job.progressPreview) {
      lines.push(`    ${line}`);
    }
  }
}

function appendReasoningSection(lines, reasoningSummary) {
  if (!Array.isArray(reasoningSummary) || reasoningSummary.length === 0) {
    return;
  }

  lines.push("", t("render.reasoning"));
  for (const section of reasoningSummary) {
    lines.push(`- ${section}`);
  }
}

function appendAccountDetails(lines, report) {
  lines.push(
    report.availableModels.length > 0
      ? t("setup.models", { models: report.availableModels.join(", ") })
      : t("setup.models_unavailable"),
    report.defaultModel ? t("setup.default_model", { model: report.defaultModel }) : t("setup.default_model_unavailable")
  );
  if (report.planUsage.available) {
    lines.push(t("setup.plan_usage"), ...report.planUsage.text.split("\n").map((line) => `- ${line}`));
  } else {
    lines.push(t("setup.plan_usage_unavailable"));
  }
  lines.push("");
}

export function renderSetupReport(report) {
  const lines = [
    `# ${t("setup.title")}`,
    "",
    t("status.status", { value: report.ready ? t("setup.ready") : t("setup.needs_attention") }),
    "",
    t("setup.checks"),
    `- node: ${report.node.detail}`,
    `- npm: ${report.npm.detail}`,
    `- codex: ${report.codex.detail}`,
    `- ${t("setup.auth", { value: report.auth.detail })}`,
    `- ${t("setup.session_runtime", { value: report.sessionRuntime.label })}`,
    `- ${t("setup.review_gate", { value: report.reviewGateEnabled ? t("setup.enabled") : t("setup.disabled") })}`,
    ""
  ];

  if (report.codex.available) {
    appendAccountDetails(lines, report);
  }

  if (report.actionsTaken.length > 0) {
    lines.push(t("setup.actions_taken"));
    for (const action of report.actionsTaken) {
      lines.push(`- ${action}`);
    }
    lines.push("");
  }

  if (report.nextSteps.length > 0) {
    lines.push(t("render.next_steps"));
    for (const step of report.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderReviewResult(parsedResult, meta) {
  const heading = `# ${displayTitle(`Codex ${meta.reviewLabel}`)}`;
  if (meta.failure) {
    // A verdict from a turn that did not finish would look like a completed review.
    const lines = [
      heading,
      "",
      t("render.target", { value: meta.targetLabel }),
      t("render.no_verdict"),
      "",
      t("render.reason", { value: meta.failure.message })
    ];
    if (parsedResult.rawOutput) {
      lines.push("", t("render.incomplete_output"), "", "```text", parsedResult.rawOutput, "```");
    }
    appendReasoningSection(lines, meta.reasoningSummary);
    return `${lines.join("\n").trimEnd()}\n`;
  }

  if (!parsedResult.parsed) {
    const lines = [
      heading,
      "",
      t("render.invalid_json"),
      "",
      `- ${t("render.parse_error", { value: parsedResult.parseError })}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", t("render.raw_message"), "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const validationError = validateReviewResultShape(parsedResult.parsed);
  if (validationError) {
    const lines = [
      heading,
      "",
      t("render.target", { value: meta.targetLabel }),
      t("render.unexpected_shape"),
      "",
      `- ${t("render.validation_error", { value: validationError })}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", t("render.raw_message"), "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const data = normalizeReviewResultData(parsedResult.parsed);
  const findings = [...data.findings].sort((left, right) => severityRank(left.severity) - severityRank(right.severity));
  const lines = [
    heading,
    "",
    t("render.target", { value: meta.targetLabel }),
    t("render.verdict", { value: data.verdict }),
    "",
    data.summary,
    ""
  ];

  if (findings.length === 0) {
    lines.push(t("render.no_material_findings"));
  } else {
    lines.push(t("render.findings"));
    for (const finding of findings) {
      const lineSuffix = formatLineRange(finding);
      lines.push(`- [${finding.severity}] ${finding.title} (${finding.file}${lineSuffix})`);
      lines.push(`  ${finding.body}`);
      if (finding.recommendation) {
        lines.push(`  ${t("render.recommendation", { value: finding.recommendation })}`);
      }
    }
  }

  if (data.next_steps.length > 0) {
    lines.push("", t("render.next_steps"));
    for (const step of data.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderNativeReviewResult(result, meta) {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  const lines = [
    `# ${displayTitle(`Codex ${meta.reviewLabel}`)}`,
    "",
    t("render.target", { value: meta.targetLabel }),
    ""
  ];

  if (meta.failure) {
    lines.push(t("render.review_unfinished"), "", t("render.reason", { value: meta.failure.message }));
    if (stdout) {
      lines.push("", t("render.incomplete_output"), "", stdout);
    }
  } else {
    lines.push(stdout);
  }

  if (stderr && !meta.failure?.message.includes(stderr)) {
    lines.push("", "stderr:", "", "```text", stderr, "```");
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderTaskResult(parsedResult, meta) {
  const rawOutput = typeof parsedResult?.rawOutput === "string" ? parsedResult.rawOutput : "";
  if (meta?.failure) {
    const lines = [t("render.task_unfinished"), "", t("render.reason", { value: meta.failure.message })];
    if (rawOutput) {
      lines.push("", t("render.incomplete_output"), "", rawOutput.trimEnd());
    }
    return `${lines.join("\n")}\n`;
  }
  if (rawOutput) {
    return rawOutput.endsWith("\n") ? rawOutput : `${rawOutput}\n`;
  }

  const message = String(parsedResult?.failureMessage ?? "").trim() || t("diag.no_answer");
  return `${message}\n`;
}

export function renderImagineResult(payload) {
  const lines = payload.images.map((image) => t("image.saved", { path: image.path }));
  if (payload.error) {
    lines.push(payload.images.length ? t("image.unfinished", { detail: payload.error }) : t("image.none_saved", { detail: payload.error }));
  }
  for (const file of payload.unsavedPaths ?? []) {
    lines.push(t("image.not_in_workspace", { path: file }));
  }
  return `${lines.join("\n")}\n`;
}

export function renderStatusReport(report) {
  const lines = [
    `# ${t("status.title")}`,
    "",
    t("status.session_runtime", { value: report.sessionRuntime.label }),
    t("status.review_gate", { value: report.config.stopReviewGate ? t("setup.enabled") : t("setup.disabled") }),
    ""
  ];

  if (report.running.length > 0) {
    appendActiveJobsTable(lines, report.running);
    lines.push("");
    lines.push(t("status.details"));
    for (const job of report.running) {
      pushJobDetails(lines, job, {
        showElapsed: true,
        showLog: true
      });
    }
    lines.push("");
  }

  if (report.latestFinished) {
    lines.push(t("status.latest"));
    pushJobDetails(lines, report.latestFinished, {
      showDuration: true,
      showLog: report.latestFinished.status === "failed"
    });
    lines.push("");
  }

  if (report.recent.length > 0) {
    lines.push(t("status.recent"));
    for (const job of report.recent) {
      pushJobDetails(lines, job, {
        showDuration: true,
        showLog: job.status === "failed"
      });
    }
    lines.push("");
  } else if (report.running.length === 0 && !report.latestFinished) {
    lines.push(t("status.none"), "");
  }

  if (report.needsReview) {
    lines.push(t("status.gate_on"));
    lines.push(t("status.gate_effect"));
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderJobStatusReport(job) {
  const lines = [`# ${t("status.job_title")}`, ""];
  pushJobDetails(lines, job, {
    showElapsed: job.status === "queued" || job.status === "running",
    showDuration: job.status !== "queued" && job.status !== "running",
    showLog: true,
    showCancelHint: true,
    showResultHint: true,
    showReviewHint: true
  });
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderStoredJobResult(job, storedJob) {
  const threadId = storedJob?.threadId ?? job.threadId ?? null;
  const sessionLines = threadId
    ? [t("status.session", { value: threadId }), t("status.resume", { value: `codex resume ${threadId}` })]
    : [];
  // The rendered text of an unfinished job says so, unlike its raw output.
  const useRendered = job.status !== "completed" || isStructuredReviewStoredResult(storedJob);
  if (useRendered && storedJob?.rendered) {
    const output = storedJob.rendered.endsWith("\n") ? storedJob.rendered : `${storedJob.rendered}\n`;
    if (!threadId) {
      return output;
    }
    return `${output}\n${sessionLines.join("\n")}\n`;
  }

  const rawOutput =
    (typeof storedJob?.result?.rawOutput === "string" && storedJob.result.rawOutput) ||
    (typeof storedJob?.result?.codex?.stdout === "string" && storedJob.result.codex.stdout) ||
    "";
  if (rawOutput) {
    const output = rawOutput.endsWith("\n") ? rawOutput : `${rawOutput}\n`;
    if (!threadId) {
      return output;
    }
    return `${output}\n${sessionLines.join("\n")}\n`;
  }

  if (storedJob?.rendered) {
    const output = storedJob.rendered.endsWith("\n") ? storedJob.rendered : `${storedJob.rendered}\n`;
    if (!threadId) {
      return output;
    }
    return `${output}\n${sessionLines.join("\n")}\n`;
  }

  const lines = [
    `# ${job.title ? displayTitle(job.title) : t("status.result_title")}`,
    "",
    t("status.job", { value: job.id }),
    t("status.status", { value: job.status })
  ];

  lines.push(...sessionLines);

  if (job.summary) {
    lines.push(t("status.summary", { value: job.summary }));
  }

  if (job.errorMessage) {
    lines.push("", job.errorMessage);
  } else if (storedJob?.errorMessage) {
    lines.push("", storedJob.errorMessage);
  } else {
    lines.push("", t("status.no_payload"));
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderCancelReport(job) {
  const lines = [
    `# ${t("cancel.title")}`,
    "",
    t("cancel.done", { id: job.id }),
    ""
  ];

  if (job.title) {
    lines.push(`- ${t("cancel.job_title", { value: displayTitle(job.title) })}`);
  }
  if (job.summary) {
    lines.push(`- ${t("status.summary", { value: job.summary })}`);
  }
  lines.push(`- ${t("cancel.check")}`);

  return `${lines.join("\n").trimEnd()}\n`;
}
