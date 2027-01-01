import { t } from "./i18n.mjs";

/**
 * With `stopAtFirstPositional`, everything from the first non-option onwards is
 * text. Without it, a phrase such as "explain what --write does" would switch
 * the run to write access.
 *
 * A `listOptions` option takes a value, can be repeated, and gives an array.
 */
export function parseArgs(argv, config = {}) {
  const listOptions = new Set(config.listOptions ?? []);
  const valueOptions = new Set([...(config.valueOptions ?? []), ...listOptions]);
  const booleanOptions = new Set(config.booleanOptions ?? []);
  const aliasMap = config.aliasMap ?? {};
  const options = {};
  const positionals = [];
  let passthrough = false;

  const pushPositional = (token) => {
    positionals.push(token);
    passthrough = passthrough || config.stopAtFirstPositional === true;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (passthrough) {
      positionals.push(token);
      continue;
    }

    if (token === "--") {
      passthrough = true;
      continue;
    }

    const option = readOption(token, valueOptions, booleanOptions, aliasMap);
    if (!option) {
      pushPositional(token);
      continue;
    }

    if (!option.takesValue) {
      options[option.key] = option.inlineValue === undefined ? true : option.inlineValue !== "false";
      continue;
    }

    const value = option.inlineValue ?? argv[index + 1];
    if (!value || (option.inlineValue === undefined && value.startsWith("--"))) {
      throw new Error(t("cli.missing_value", { option: option.name }));
    }
    options[option.key] = listOptions.has(option.key) ? [...(options[option.key] ?? []), value] : value;
    if (option.inlineValue === undefined) {
      index += 1;
    }
  }

  return { options, positionals };
}

function readOption(token, valueOptions, booleanOptions, aliasMap) {
  if (!token.startsWith("-") || token === "-") {
    return null;
  }
  const isLong = token.startsWith("--");
  const separator = isLong ? token.indexOf("=") : -1;
  const name = separator === -1 ? token : token.slice(0, separator);
  const rawKey = name.slice(isLong ? 2 : 1);
  const key = aliasMap[rawKey] ?? rawKey;
  const takesValue = valueOptions.has(key);
  if (!takesValue && !booleanOptions.has(key)) {
    return null;
  }
  return { key, name, takesValue, inlineValue: separator === -1 ? undefined : token.slice(separator + 1) };
}

/** Read one shell-like token. Returns null at the end of the text. */
function readToken(raw, from) {
  let index = from;
  while (index < raw.length && /\s/.test(raw[index])) {
    index += 1;
  }
  if (index >= raw.length) {
    return null;
  }

  const start = index;
  let text = "";
  let quote = null;
  for (; index < raw.length; index += 1) {
    const character = raw[index];
    if (character === "\\") {
      const next = raw[index + 1];
      // A backslash is kept as is unless it clearly escapes something, so Windows paths survive.
      if (next === "\\" || (quote ? next === quote : next !== undefined && /["'\s]/.test(next))) {
        text += next;
        index += 1;
      } else {
        text += character;
      }
    } else if (quote) {
      if (character === quote) {
        quote = null;
      } else {
        text += character;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (/\s/.test(character)) {
      break;
    } else {
      text += character;
    }
  }
  return { text, start, end: index };
}

export function splitRawArgumentString(raw) {
  const tokens = [];
  for (let token = readToken(raw, 0); token; token = readToken(raw, token.end)) {
    if (token.text) {
      tokens.push(token.text);
    }
  }
  return tokens;
}

/**
 * Split only the leading options of a raw argument string. The text after them
 * is returned as one argument, with its quotes, spacing, and newlines intact.
 */
export function splitLeadingOptions(raw, config = {}) {
  const valueOptions = new Set([...(config.valueOptions ?? []), ...(config.listOptions ?? [])]);
  const booleanOptions = new Set(config.booleanOptions ?? []);
  const argv = [];
  let position = 0;
  let token = readToken(raw, position);
  while (token) {
    // A quoted token is text even when it looks like an option.
    const option =
      raw[token.start] === "-" ? readOption(token.text, valueOptions, booleanOptions, config.aliasMap ?? {}) : null;
    if (!option) {
      break;
    }
    argv.push(token.text);
    position = token.end;
    token = readToken(raw, position);
    if (option.takesValue && option.inlineValue === undefined && token) {
      argv.push(token.text);
      position = token.end;
      token = readToken(raw, position);
    }
  }
  if (!token) {
    return argv;
  }
  const rest = raw.slice(token.text === "--" ? token.end : token.start).trim();
  const quoted = /^["']/.test(rest) ? splitRawArgumentString(rest) : [];
  return [...argv, "--", quoted.length === 1 ? quoted[0] : rest];
}
