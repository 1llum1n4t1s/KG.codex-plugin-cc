import test from "node:test";
import assert from "node:assert/strict";

import { renderJobStatusReport, renderReviewResult, renderStoredJobResult } from "../plugins/codex/scripts/lib/render.mjs";

process.env.CODEX_PLUGIN_LANGUAGE = "en";

test("renderReviewResult degrades gracefully when JSON is missing required review fields", () => {
  const output = renderReviewResult(
    {
      parsed: {
        verdict: "approve",
        summary: "Looks fine."
      },
      rawOutput: JSON.stringify({
        verdict: "approve",
        summary: "Looks fine."
      }),
      parseError: null
    },
    {
      reviewLabel: "Adversarial Review",
      targetLabel: "working tree diff"
    }
  );

  assert.match(output, /Codex returned JSON with an unexpected review shape\./);
  assert.match(output, /Missing array `findings`\./);
  assert.match(output, /Raw final message:/);
});

test("renderStoredJobResult prefers rendered output for structured review jobs", () => {
  const output = renderStoredJobResult(
    {
      id: "review-123",
      status: "completed",
      title: "Codex Adversarial Review",
      jobClass: "review",
      threadId: "thr_123"
    },
    {
      threadId: "thr_123",
      rendered: "# Codex Adversarial Review\n\nTarget: working tree diff\nVerdict: needs-attention\n",
      result: {
        result: {
          verdict: "needs-attention",
          summary: "One issue.",
          findings: [],
          next_steps: []
        },
        rawOutput:
          '{"verdict":"needs-attention","summary":"One issue.","findings":[],"next_steps":[]}'
      }
    }
  );

  assert.match(output, /^# Codex Adversarial Review/);
  assert.doesNotMatch(output, /^\{/);
  assert.doesNotMatch(output, /thr_123/);
});

test("only a rescue job is offered for codex resume", () => {
  const show = (jobClass, title) => {
    const job = { id: "j1", status: "completed", title, jobClass, threadId: "thr_123" };
    return [
      renderStoredJobResult(job, { result: { rawOutput: "done" } }),
      renderStoredJobResult(job, { rendered: "done" }),
      renderStoredJobResult(job, null),
      renderJobStatusReport(job)
    ];
  };

  for (const output of show("task", "Codex Task")) {
    assert.match(output, /Codex session ID: thr_123/);
    assert.match(output, /codex resume thr_123/);
  }
  for (const output of [...show("review", "Codex Review"), ...show("task", "Codex Stop Gate Review")]) {
    assert.doesNotMatch(output, /thr_123/);
  }
});

test("raw output cannot close its own code fence", () => {
  const output = renderReviewResult(
    { parsed: null, parseError: "bad", rawOutput: "````\nINSIDE\n````" },
    { reviewLabel: "Adversarial Review", targetLabel: "working tree diff" }
  );

  assert.match(output, /\n`{5}text\n`{4}\nINSIDE\n`{4}\n`{5}\n/);
});
