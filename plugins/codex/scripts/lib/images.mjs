/**
 * @typedef {{ path: string, mimeType: string }} SavedImage
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { t } from "./i18n.mjs";

const DEFAULT_OUTPUT = "codex-imagine";
const MAX_REFERENCE_IMAGES = 5;
const EXTENSIONS = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };

function imageType(bytes) {
  const hex = bytes.toString("hex", 0, 8);
  if (hex === "89504e470d0a1a0a") {
    return "image/png";
  }
  if (hex.startsWith("ffd8ff")) {
    return "image/jpeg";
  }
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) {
    return "image/gif";
  }
  return bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP" ? "image/webp" : null;
}

function readHeader(file) {
  const header = Buffer.alloc(12);
  const descriptor = fs.openSync(file, "r");
  try {
    fs.readSync(descriptor, header, 0, header.length, 0);
  } finally {
    fs.closeSync(descriptor);
  }
  return header;
}

export function resolveReferenceImages(values, cwd) {
  if (values.length > MAX_REFERENCE_IMAGES) {
    throw new Error(t("image.too_many", { max: MAX_REFERENCE_IMAGES }));
  }
  return values.map((value) => {
    const file = path.resolve(cwd, value);
    let type;
    try {
      type = fs.statSync(file).isFile() ? imageType(readHeader(file)) : null;
    } catch (error) {
      throw new Error(t("image.unreadable", { detail: error.message }));
    }
    if (!type || type === "image/gif") {
      throw new Error(t("image.wrong_type", { path: file }));
    }
    return file;
  });
}

function canonical(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(canonical(parent), path.basename(target));
  }
}

export function resolveOutputDirectory(value, cwd, workspaceRoot) {
  if (value !== undefined && !value.trim()) {
    throw new Error(t("image.output_empty"));
  }
  const directory = path.resolve(cwd, value ?? DEFAULT_OUTPUT);
  if (/\.(png|jpe?g|webp|gif)$/i.test(directory)) {
    throw new Error(t("image.output_is_file"));
  }
  const target = canonical(directory);
  const parts = path.relative(canonical(workspaceRoot), target).split(path.sep);
  const checked = fs.existsSync(path.join(workspaceRoot, ".git")) ? parts : target.split(path.sep);
  if (parts[0] === ".." || path.isAbsolute(parts.join(path.sep)) || checked.some((part) => /^\.git[. ]*$/i.test(part))) {
    throw new Error(t("image.output_outside", { path: directory }));
  }
  if (process.platform === "win32" && parts.some((part) => /[. ]$|[<>:"|?*]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) {
    throw new Error(t("image.output_bad_name", { path: directory }));
  }
  for (let current = target; ; current = path.dirname(current)) {
    const stats = fs.statSync(current, { throwIfNoEntry: false });
    if (stats?.isDirectory()) {
      return target;
    }
    if (stats) {
      throw new Error(t("image.output_not_directory", { path: current }));
    }
  }
}

function entryStats(target) {
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false });
  } catch (error) {
    if (error.code === "ENAMETOOLONG") {
      return undefined;
    }
    throw error;
  }
}

export function createOutputDirectory(directory) {
  const missing = [];
  for (let current = directory; current !== path.dirname(current) && !entryStats(current); current = path.dirname(current)) {
    missing.push(current);
  }
  const removeEmpty = () => {
    try {
      const created = missing.filter((entry) => entryStats(entry));
      if (!created.every((entry) => entryStats(entry)?.isDirectory())) {
        return;
      }
      for (const entry of created) {
        fs.rmdirSync(entry);
      }
    } catch {
    }
  };
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.accessSync(directory, fs.constants.W_OK);
  } catch (error) {
    removeEmpty();
    throw new Error(t("image.output_unusable", { detail: error.message }));
  }
  return removeEmpty;
}

function readGeneratedImage(item) {
  if (typeof item.result === "string" && item.result.trim()) {
    return Buffer.from(item.result, "base64");
  }
  if (typeof item.savedPath === "string" && item.savedPath) {
    return fs.readFileSync(item.savedPath);
  }
  throw new Error(t("image.no_data"));
}

function writeNewFile(directory, extension, bytes) {
  for (let number = 1; ; number += 1) {
    const target = path.join(directory, `image${number === 1 ? "" : `-${number}`}${extension}`);
    let descriptor;
    try {
      descriptor = fs.openSync(target, "wx");
    } catch (error) {
      if (fs.lstatSync(target, { throwIfNoEntry: false })) {
        continue;
      }
      throw error;
    }
    try {
      try {
        fs.writeFileSync(descriptor, bytes);
      } finally {
        fs.closeSync(descriptor);
      }
      return target;
    } catch (error) {
      fs.rmSync(target, { force: true });
      throw error;
    }
  }
}

/**
 * @returns {{ images: SavedImage[], unsavedPaths: string[], error: string | null }}
 */
export function saveGeneratedImages(items, directory) {
  const images = [];
  const unsavedPaths = [];
  let error = null;
  for (const item of items) {
    try {
      const bytes = readGeneratedImage(item);
      const mimeType = imageType(bytes);
      if (!mimeType) {
        throw new Error(t("image.not_an_image"));
      }
      fs.mkdirSync(directory, { recursive: true });
      if (path.relative(canonical(directory), directory) !== "") {
        throw new Error(t("image.output_replaced"));
      }
      images.push({ path: writeNewFile(directory, EXTENSIONS[mimeType], bytes), mimeType });
    } catch (cause) {
      error ??= t("image.save_failed", { detail: cause.message });
      if (typeof item.savedPath === "string" && fs.existsSync(item.savedPath)) {
        unsavedPaths.push(item.savedPath);
      }
    }
  }
  return { images, unsavedPaths, error };
}
