import { parseArgs, splitLeadingOptions, splitRawArgumentString } from "./args.mjs";
import { t } from "./i18n.mjs";

function normalizeArgv(argv, config) {
  if (argv.length !== 1) {
    return argv;
  }
  const [raw] = argv;
  if (!raw || !raw.trim()) {
    return [];
  }
  return config.stopAtFirstPositional ? splitLeadingOptions(raw, config) : splitRawArgumentString(raw);
}

const ALIASES = { C: "cwd", m: "model" };
const REVIEW_OPTIONS = {
  valueOptions: ["base", "scope", "model", "effort", "language", "cwd"],
  booleanOptions: ["json", "background", "wait"]
};
const JOB_OPTIONS = { valueOptions: ["cwd"], booleanOptions: ["json"] };

/** @type {Record<string, { valueOptions: string[], booleanOptions: string[], listOptions?: string[], text?: boolean, refuseUnknown?: boolean, words?: number }>} */
const COMMANDS = {
  setup: { valueOptions: ["cwd"], booleanOptions: ["json", "enable-review-gate", "disable-review-gate"], words: 0 },
  review: { ...REVIEW_OPTIONS, text: true, refuseUnknown: true },
  "adversarial-review": { ...REVIEW_OPTIONS, text: true },
  audit: { ...REVIEW_OPTIONS, text: true },
  task: {
    valueOptions: ["model", "effort", "cwd", "prompt-file"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "wait"],
    text: true
  },
  imagine: {
    valueOptions: ["model", "effort", "cwd", "prompt-file", "output", "aspect"],
    listOptions: ["image"],
    booleanOptions: ["json"],
    text: true
  },
  transfer: { valueOptions: ["cwd", "source"], booleanOptions: ["json"] },
  "task-worker": { valueOptions: ["cwd", "job-id"], booleanOptions: [], words: 0 },
  status: { valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"], booleanOptions: ["json", "all", "wait"], words: 1 },
  result: { ...JOB_OPTIONS, words: 1 },
  "task-resume-candidate": { ...JOB_OPTIONS, words: 0 },
  cancel: { ...JOB_OPTIONS, words: 1 }
};

const KNOWN_OPTIONS = new Set([
  ...Object.values(COMMANDS).flatMap((spec) =>
    [...spec.valueOptions, ...(spec.listOptions ?? []), ...spec.booleanOptions].flatMap((name) => [`--${name}`, `-${name}`])
  ),
  ...Object.keys(ALIASES).map((name) => `-${name}`)
]);

function refuseTextStart(spec, token) {
  const name = token.split("=", 1)[0];
  if (/\s/.test(name) || name === "-") {
    return;
  }
  if (KNOWN_OPTIONS.has(name)) {
    throw new Error(t("cli.option_not_accepted_text", { option: name }));
  }
  if (spec.refuseUnknown) {
    throw new Error(t("cli.option_unknown", { option: name }));
  }
}

function checkWords(words, maximum) {
  const given = words.filter((word) => word.trim());
  const option = given.find((word) => word.startsWith("-") && word !== "-");
  if (option) {
    throw new Error(t("cli.option_not_accepted", { option: option.split("=", 1)[0] }));
  }
  if (given.length > maximum) {
    throw new Error(t("cli.unexpected_argument", { argument: given[maximum] }));
  }
  return given;
}

export function parseCommandInput(command, argv) {
  const spec = COMMANDS[command];
  const parserConfig = {
    ...spec,
    aliasMap: ALIASES,
    stopAtFirstPositional: spec.text === true,
    onTextStart: (token) => refuseTextStart(spec, token)
  };
  const { options, positionals } = parseArgs(normalizeArgv(argv, parserConfig), parserConfig);
  return { options, positionals: spec.words === undefined ? positionals : checkWords(positionals, spec.words) };
}
