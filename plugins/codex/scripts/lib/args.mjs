import { t } from "./i18n.mjs";

export function parseArgs(argv, config = {}) {
  const listOptions = new Set(config.listOptions ?? []);
  const valueOptions = new Set([...(config.valueOptions ?? []), ...listOptions]);
  const booleanOptions = new Set(config.booleanOptions ?? []);
  const aliasMap = config.aliasMap ?? {};
  const options = {};
  const positionals = [];
  let passthrough = false;

  const pushPositional = (token) => {
    if (config.stopAtFirstPositional === true && token.startsWith("-")) {
      config.onTextStart?.(token);
    }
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
      if (![undefined, "true", "false"].includes(option.inlineValue)) {
        throw new Error(t("cli.boolean_value", { option: option.name }));
      }
      options[option.key] = option.inlineValue !== "false";
      continue;
    }

    const value = option.inlineValue ?? argv[index + 1];
    if (!value?.trim() || (option.inlineValue === undefined && value.startsWith("--"))) {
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
  let firstClose = null;
  let quoted = false;
  let openedAt = null;
  for (; index < raw.length; index += 1) {
    const character = raw[index];
    if (character === "\\") {
      const next = raw[index + 1];
      const startsValue = index === start || raw[index - 1] === "=" || (quote && index - 1 === openedAt);
      if (startsValue && next === "\\" && /[^\\"'\s]/.test(raw[index + 2] ?? "")) {
        text += "\\\\";
        index += 1;
      } else if (next === "\\" ||(quote ? next === quote : next !== undefined && /["'\s]/.test(next))) {
        text += next;
        index += 1;
      } else {
        text += character;
      }
    } else if (quote) {
      if (character === quote) {
        quote = null;
        firstClose ??= index;
      } else {
        text += character;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
      openedAt = index;
      quoted = true;
    } else if (/\s/.test(character)) {
      break;
    } else {
      text += character;
    }
  }
  return { text, start, end: index, firstClose, quoted };
}

export function splitRawArgumentString(raw) {
  const tokens = [];
  for (let token = readToken(raw, 0); token; token = readToken(raw, token.end)) {
    if (token.text || token.quoted) {
      tokens.push(token.text);
    }
  }
  return tokens;
}

export function splitLeadingOptions(raw, config = {}) {
  const valueOptions = new Set([...(config.valueOptions ?? []), ...(config.listOptions ?? [])]);
  const booleanOptions = new Set(config.booleanOptions ?? []);
  const argv = [];
  let position = 0;
  let token = readToken(raw, position);
  while (token) {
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
  const mistyped = config.refuseUnknown && raw.startsWith("--", token.start);
  if (raw[token.start] === "-" && token.text !== "--" && (mistyped || argv.length > 0 || !/\s/.test(raw.trim()))) {
    config.onTextStart?.(token.text);
  }
  const rest = raw.slice(token.text === "--" ? token.end : token.start).trim();
  const quoted = /^["']/.test(rest) ? readToken(rest, 0) : null;
  return [...argv, "--", quoted?.firstClose === rest.length - 1 ? quoted.text : rest];
}
