import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { detectLanguage, matchLanguageTag, SUPPORTED_LANGUAGES, t } from "../plugins/codex/scripts/lib/i18n.mjs";

const SCRIPTS = fileURLToPath(new URL("../plugins/codex/scripts/", import.meta.url));
const COMPANION = path.join(SCRIPTS, "codex-companion.mjs");
const STOP_HOOK = path.join(SCRIPTS, "stop-review-gate-hook.mjs");

const dictionaries = new Map(
  SUPPORTED_LANGUAGES.map((language) => [
    language,
    JSON.parse(fs.readFileSync(path.join(SCRIPTS, "locales", `${language}.json`), "utf8"))
  ])
);
const english = dictionaries.get("en");

function placeholders(text) {
  return [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();
}

/** Commands, options, and paths to type stay the same in every language. */
function literals(text) {
  return [...new Set(text.match(/`[^`]+`|\/codex:[a-z-]+|--[a-z-]+/g) ?? [])].sort();
}

test("every language has the same keys, placeholders, and commands", () => {
  const files = fs.readdirSync(path.join(SCRIPTS, "locales")).sort();
  assert.deepEqual(files, SUPPORTED_LANGUAGES.map((language) => `${language}.json`).sort());

  for (const [language, dictionary] of dictionaries) {
    assert.deepEqual(Object.keys(dictionary), Object.keys(english), language);
    for (const [key, text] of Object.entries(dictionary)) {
      assert.ok(text.trim(), `${language} ${key} is empty`);
      assert.deepEqual(placeholders(text), placeholders(english[key]), `${language} ${key}`);
      assert.deepEqual(literals(text), literals(english[key]), `${language} ${key}`);
    }
    assert.equal(dictionary["status.table"].split("|").length, english["status.table"].split("|").length, language);
  }
});

test("the code uses every key and no unknown one", () => {
  const files = fs.readdirSync(SCRIPTS, { recursive: true }).filter((file) => String(file).endsWith(".mjs"));
  const source = files.map((file) => fs.readFileSync(path.join(SCRIPTS, String(file)), "utf8")).join("\n");
  const used = new Set([...source.matchAll(/\bt\(\s*"([^"]+)"/g), ...source.matchAll(/"(title\.\w+)"/g)].map((match) => match[1]));

  assert.ok(used.size > 200);
  assert.deepEqual([...used].sort(), Object.keys(english).sort());
});

test("locale names map to a supported language", () => {
  for (const [value, expected] of [
    ["ja", "ja"],
    ["ja_JP.UTF-8", "ja"],
    ["Japanese_Japan.932", "ja"],
    ["zh", "zh-CN"],
    ["zh_CN.UTF-8", "zh-CN"],
    ["zh-Hans-HK", "zh-CN"],
    ["zh-Hant", "zh-TW"],
    ["zh_HK", "zh-TW"],
    ["Chinese (Simplified)_China.936", "zh-CN"],
    ["Chinese (Traditional)_Taiwan.950", "zh-TW"],
    ["Chinese (Traditional)_Hong Kong SAR.950", "zh-TW"],
    ["ko-KR", "ko"],
    ["es_MX@euro", "es"],
    ["fr-CA", "fr"],
    ["de_AT", "de"],
    ["pt-PT", "pt-BR"],
    ["en-GB", "en"],
    ["it-IT", "en"],
    ["", null],
    [undefined, null],
    ["C", null],
    ["C.UTF-8", null],
    ["POSIX", null]
  ]) {
    assert.equal(matchLanguageTag(value), expected, String(value));
  }
});

test("the first variable that names a language decides, then the system", () => {
  const all = { CODEX_PLUGIN_LANGUAGE: "ja", LC_ALL: "ko_KR", LC_MESSAGES: "fr_FR", LANG: "de_DE" };
  assert.equal(detectLanguage(all), "ja");
  assert.equal(detectLanguage({ ...all, CODEX_PLUGIN_LANGUAGE: "" }), "ko");
  assert.equal(detectLanguage({ LC_ALL: "C", LC_MESSAGES: "fr_FR", LANG: "de_DE" }), "fr");
  assert.equal(detectLanguage({ LC_MESSAGES: "POSIX", LANG: "de_DE" }), "de");
  assert.equal(detectLanguage({}), matchLanguageTag(Intl.DateTimeFormat().resolvedOptions().locale) ?? "en");
});

test("t fills in values as they are and falls back to the key", () => {
  assert.equal(t("render.target", { value: "$& {value}" }, "en"), "Target: $& {value}");
  assert.equal(t("render.target", {}, "ja"), "対象: {value}");
  assert.equal(t("no.such.key", {}, "ja"), "no.such.key");
});

test("the companion and the stop hook follow the language and keep machine values in English", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  const env = { ...buildEnv(binDir), CODEX_PLUGIN_LANGUAGE: "ja", CODEX_COMPANION_DIRECT: "1" };
  const companion = (...args) => run(process.execPath, [COMPANION, ...args], { cwd: repo, env });

  const setup = companion("setup", "--enable-review-gate");
  assert.equal(setup.status, 0, setup.stderr);
  assert.match(setup.stdout, /^# Codex のセットアップ\n\n状態: 使えます\n/);
  assert.match(setup.stdout, /使えるモデル: gpt-5\.4, gpt-5\.4-mini\n既定のモデル: gpt-5\.4\n残り枠:\n- 5 時間: 残り 75%（?.*にリセット/);

  const review = companion("adversarial-review");
  assert.equal(review.status, 0, review.stderr);
  assert.match(review.stdout, /^# Codex 敵対的レビュー\n\n対象: 作業ツリーの差分\n判定: needs-attention\n/);
  assert.match(review.stdout, /指摘:\n- \[high\] [\s\S]*推奨: [\s\S]*次の手順:/);
  const { prompt } = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8")).lastTurnStart;
  assert.match(prompt, /Target: working tree diff/);

  const status = companion("status");
  assert.match(status.stdout, /^# Codex の状況\n[\s\S]*最後に終わったジョブ:\n- review-\S+ \| completed \| adversarial-review \| Codex 敵対的レビュー\n/);
  const job = JSON.parse(companion("status", "--json").stdout).latestFinished;
  assert.equal(job.status, "completed");
  assert.equal(job.title, "Codex Adversarial Review");

  const unknown = companion("result", "review-none");
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /「review-none」に一致するジョブがありません。/);

  const hook = run(process.execPath, [STOP_HOOK], {
    cwd: repo,
    env,
    input: JSON.stringify({ hook_event_name: "Stop", cwd: repo, last_assistant_message: "Done." })
  });
  const decision = JSON.parse(hook.stdout);
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, /^Codex の停止時レビューで、.*Missing empty-state guard/);
});
