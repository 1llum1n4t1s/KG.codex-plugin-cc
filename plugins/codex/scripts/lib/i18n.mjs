/**
 * @typedef {"ja" | "en" | "zh-CN" | "zh-TW" | "ko" | "es" | "fr" | "de" | "pt-BR"} Language
 */
import fs from "node:fs";
import process from "node:process";

/**
 * @type {Language[]}
 */
export const SUPPORTED_LANGUAGES = ["ja", "en", "zh-CN", "zh-TW", "ko", "es", "fr", "de", "pt-BR"];

const LANGUAGE_VARIABLES = ["CODEX_PLUGIN_LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG"];
const LOCALES_DIR = new URL("../locales/", import.meta.url);

/** @type {Map<string, Language>} */
const LANGUAGES_BY_NAME = new Map([
  ["ja", "ja"],
  ["japanese", "ja"],
  ["ko", "ko"],
  ["korean", "ko"],
  ["es", "es"],
  ["spanish", "es"],
  ["fr", "fr"],
  ["french", "fr"],
  ["de", "de"],
  ["german", "de"],
  ["pt", "pt-BR"],
  ["portuguese", "pt-BR"]
]);

/**
 * @returns {Language | null}
 */
export function matchLanguageTag(value) {
  const locale = String(value ?? "").trim().split(/[.@]/, 1)[0].toLowerCase();
  if (!locale || locale === "c" || locale === "posix") {
    return null;
  }
  const [primary, ...rest] = locale.split(/[_-]/);
  if (primary !== "zh" && !primary.startsWith("chinese")) {
    return LANGUAGES_BY_NAME.get(primary) ?? "en";
  }
  if (rest.includes("hans")) {
    return "zh-CN";
  }
  const traditional =
    /traditional|hong kong/.test(locale) ||
    rest.some((tag) => ["hant", "tw", "hk", "mo", "taiwan", "macao", "macau"].includes(tag));
  return traditional ? "zh-TW" : "zh-CN";
}

/** @returns {Language} */
export function detectLanguage(env = process.env) {
  for (const name of LANGUAGE_VARIABLES) {
    const language = matchLanguageTag(env[name]);
    if (language) {
      return language;
    }
  }
  return matchLanguageTag(Intl.DateTimeFormat().resolvedOptions().locale) ?? "en";
}

/** @type {Map<Language, Record<string, string>>} */
const dictionaries = new Map();

function loadDictionary(language) {
  let dictionary = dictionaries.get(language);
  if (!dictionary) {
    try {
      dictionary = JSON.parse(fs.readFileSync(new URL(`${language}.json`, LOCALES_DIR), "utf8"));
    } catch {
      dictionary = {};
    }
    dictionaries.set(language, dictionary);
  }
  return dictionary;
}

export function t(key, values = {}, language = detectLanguage()) {
  const template = loadDictionary(language)[key] ?? loadDictionary("en")[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (placeholder, name) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : placeholder
  );
}
