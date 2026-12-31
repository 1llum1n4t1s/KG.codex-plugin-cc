/**
 * Reference images and the output directory of `imagine`, and saving what Codex generated.
 *
 * @typedef {{ path: string, mimeType: string }} SavedImage
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const DEFAULT_OUTPUT = "codex-imagine";
/** The Codex image tool takes at most this many images for one edit. */
const MAX_REFERENCE_IMAGES = 5;
const EXTENSIONS = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };

/** Tell the type from the first bytes, because an extension can be wrong. */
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

/** Turn `--image` values into absolute paths, and reject what Codex could not use before a run starts. */
export function resolveReferenceImages(values, cwd) {
  if (values.length > MAX_REFERENCE_IMAGES) {
    throw new Error(`Codex accepts at most ${MAX_REFERENCE_IMAGES} reference images.`);
  }
  return values.map((value) => {
    const file = path.resolve(cwd, value);
    let type;
    try {
      type = fs.statSync(file).isFile() ? imageType(readHeader(file)) : null;
    } catch (error) {
      throw new Error(`The reference image could not be read: ${error.message}`);
    }
    if (!type || type === "image/gif") {
      throw new Error(`--image must be a PNG, JPEG, or WebP file: ${file}`);
    }
    return file;
  });
}

/** The real path. Parts that do not exist yet are kept as they are. */
function canonical(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(canonical(parent), path.basename(target));
  }
}

/** Find the output directory. It must stay in the workspace and out of `.git`, also through links. */
export function resolveOutputDirectory(value, cwd, workspaceRoot) {
  if (value !== undefined && !value.trim()) {
    throw new Error("--output must not be empty.");
  }
  const directory = path.resolve(cwd, value ?? DEFAULT_OUTPUT);
  if (/\.(png|jpe?g|webp|gif)$/i.test(directory)) {
    throw new Error("--output takes a directory, not an image file name.");
  }
  const target = canonical(directory);
  const parts = path.relative(canonical(workspaceRoot), target).split(path.sep);
  // Outside a work tree the current directory is the workspace, and it can itself be in `.git`.
  const checked = fs.existsSync(path.join(workspaceRoot, ".git")) ? parts : target.split(path.sep);
  // Windows ignores dots and spaces at the end of a name.
  if (parts[0] === ".." || path.isAbsolute(parts.join(path.sep)) || checked.some((part) => /^\.git[. ]*$/i.test(part))) {
    throw new Error(`--output must be inside the workspace and outside .git: ${directory}`);
  }
  // Node can create such names on Windows, but most programs cannot open or delete them.
  if (process.platform === "win32" && parts.some((part) => /[. ]$|[<>:"|?*]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) {
    throw new Error(`--output has a name that Windows does not support: ${directory}`);
  }
  for (let current = target; ; current = path.dirname(current)) {
    const stats = fs.statSync(current, { throwIfNoEntry: false });
    if (stats?.isDirectory()) {
      return target;
    }
    if (stats) {
      throw new Error(`--output is not a directory: ${current}`);
    }
  }
}

/** The entry itself, not what a link points to. A name that is too long cannot exist. */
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

/**
 * Create the directory before a run spends quota. The returned function removes the directories that
 * did not exist before and are still empty.
 */
export function createOutputDirectory(directory) {
  const missing = [];
  // The root is its own parent, so stop there even when its drive is gone.
  for (let current = directory; current !== path.dirname(current) && !entryStats(current); current = path.dirname(current)) {
    missing.push(current);
  }
  const removeEmpty = () => {
    try {
      const created = missing.filter((entry) => entryStats(entry));
      if (!created.every((entry) => entryStats(entry)?.isDirectory())) {
        // Something else, such as a link, took the place of one, so a path below it can lead elsewhere.
        return;
      }
      for (const entry of created) {
        // Fails when something is inside, and so keeps it.
        fs.rmdirSync(entry);
      }
    } catch {
      // The directory is in use.
    }
  };
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.accessSync(directory, fs.constants.W_OK);
  } catch (error) {
    removeEmpty();
    throw new Error(`The output directory cannot be used: ${error.message}`);
  }
  return removeEmpty;
}

/** Codex sends the image itself, or only the place where it saved the image. */
function readGeneratedImage(item) {
  if (typeof item.result === "string" && item.result.trim()) {
    return Buffer.from(item.result, "base64");
  }
  if (typeof item.savedPath === "string" && item.savedPath) {
    return fs.readFileSync(item.savedPath);
  }
  throw new Error("Codex reported an image without its data.");
}

/** Write to a new file. An existing file is never replaced; the name gets a number instead. */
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
      // This call created the file, so removing the partial one touches nothing else.
      fs.rmSync(target, { force: true });
      throw error;
    }
  }
}

/**
 * Save each image on its own, so one failure does not lose the others.
 *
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
        throw new Error("Codex returned data that is not an image.");
      }
      fs.mkdirSync(directory, { recursive: true });
      // The directory was checked before the run and can have become a link since then.
      if (path.relative(canonical(directory), directory) !== "") {
        throw new Error("The output directory was replaced by a link.");
      }
      images.push({ path: writeNewFile(directory, EXTENSIONS[mimeType], bytes), mimeType });
    } catch (cause) {
      error ??= `The generated image could not be saved: ${cause.message}`;
      if (typeof item.savedPath === "string" && fs.existsSync(item.savedPath)) {
        unsavedPaths.push(item.savedPath);
      }
    }
  }
  return { images, unsavedPaths, error };
}
