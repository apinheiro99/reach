// Root-confined, read-only filesystem access: list, find, bounded read, search and image read. In-process fs reads
// only: no subprocess, no write. Every public method takes a user path RELATIVE to the project root.
//
// Symlinks are never followed. A direct operation that meets one refuses (SYMLINK_REFUSED); list, find and search
// skip symlink entries without traversing them. On Windows, Node reports junctions as symbolic links, so the same
// rule covers junctions and reparse points that Node can see.
import { closeSync, constants, fstatSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { PinnedDir } from "./confine.ts";
import { FsError } from "./errors.ts";
import { IMAGE_EXT, imageDimensions, sniffImage, type ImageMime } from "./image.ts";
import { type FsLimits, resolveLimits } from "./limits.ts";
import { RE2JS } from "re2js";
import { buildPathPolicy, globToRegExp, HOST_PLATFORM, normalizeRelativePath, SKIP_DIRS, type PathPlatform, type PathPolicy } from "./path-policy.ts";
import { hasPrivateKey, redactText } from "./secret-policy.ts";

export type FsReaderOptions = {
  /** Absolute project root. */
  root: string;
  limits?: Partial<FsLimits>;
  /** Additive to the built-in deny list; can never remove a built-in rule. */
  extraDenyGlobs?: string[];
  /** Explicit allow rules of the project (see path-policy precedence). */
  extraAllowGlobs?: string[];
  /** Path rules to apply; defaults to the host platform. */
  platform?: PathPlatform;
};

export type SearchOptions = {
  patterns: string[];
  mode?: "text" | "regex";
  caseSensitive?: boolean;
  path?: string;
  include?: string[];
  exclude?: string[];
  contextLines?: number;
  limit?: number;
};

export type SearchMatch = { pattern: string; path: string; line: number; text: string; before?: string[]; after?: string[] };
export type Entry = { path: string; type: "file" | "dir"; size?: number };

export const BINARY_SNIFF_BYTES = 8192;
/** Non-blocking so a FIFO swapped in for a file cannot hang the open; fstat then refuses anything that is not a regular file. */
const FILE_READ = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const SYMLINK_MESSAGE = "path is or passes through a symlink; access through symlinks is not permitted. Expose the real target as its own project root instead";

export class FilesystemReader {
  readonly root: string;
  private readonly limits: FsLimits;
  private readonly policy: PathPolicy;
  private readonly platform: PathPlatform;

  constructor(options: FsReaderOptions) {
    this.platform = options.platform ?? HOST_PLATFORM;
    this.root = realpathSync(options.root);
    if (!statSync(this.root).isDirectory()) throw new FsError("INVALID_ARGUMENT", "root is not a directory");
    this.limits = resolveLimits(options.limits);
    this.policy = buildPathPolicy(options.extraDenyGlobs, options.extraAllowGlobs);
  }

  get fsLimits(): FsLimits {
    return this.limits;
  }

  get denyGlobs(): string[] {
    return this.policy.denyGlobs;
  }

  isDenied(rel: string): boolean {
    return this.policy.isDenied(rel);
  }

  /**
   * Opens a user path below the root: the deny policy runs on the lexical path BEFORE any filesystem access (so denied
   * paths look the same whether or not they exist); then the path is reached through pinned directory handles (see
   * confine.ts), so a symlink anywhere on the way is refused and a component swapped after the check cannot redirect
   * the use. Returns a pinned directory or the fd of the opened entry; the caller closes it.
   */
  private open(input: string): { rel: string; dir: PinnedDir } | { rel: string; fd: number } {
    const rel = normalizeRelativePath(input, this.platform);
    if (rel && this.policy.isDenied(rel)) throw new FsError("DENIED", "path is blocked by the filesystem security policy");
    const segments = rel === "" ? [] : rel.split("/");
    const name = segments.pop();
    const parent = PinnedDir.open(this.root, segments, this.platform);
    if (name === undefined) return { rel, dir: parent };
    try {
      const st = lstatSync(parent.at(name), { throwIfNoEntry: false });
      if (!st) throw new FsError("NOT_FOUND", `no such path: ${rel}`);
      if (st.isSymbolicLink()) throw new FsError("SYMLINK_REFUSED", SYMLINK_MESSAGE);
      if (st.isDirectory()) return { rel, dir: parent.child(name) };
      return { rel, fd: parent.openFile(name, FILE_READ) };
    } finally {
      parent.close();
    }
  }

  /**
   * Validates a user path through the same pinned walk and returns its pathname, for consumers that must hand a PATH to
   * another process (command cwd, Git). That process resolves the path again, so this is NOT race-free; the reads of
   * this module never use it.
   */
  resolve(input: string): { rel: string; abs: string } {
    const target = this.open(input);
    if ("fd" in target) closeSync(target.fd);
    else target.dir.close();
    return { rel: target.rel, abs: target.rel ? path.join(this.root, ...target.rel.split("/")) : this.root };
  }

  /** Runs `fn` on the pinned directory a user path names, and closes it. */
  private inDirectory<T>(input: string, fn: (rel: string, dir: PinnedDir) => T): T {
    const target = this.open(input);
    if ("fd" in target) {
      closeSync(target.fd);
      throw new FsError("NOT_DIRECTORY", `not a directory: ${target.rel}`);
    }
    try {
      return fn(target.rel, target.dir);
    } finally {
      target.dir.close();
    }
  }

  /**
   * Reads one regular file through the descriptor that was checked: `check` sees its real size before any byte is read
   * and throws to refuse it. The single read path for text, image and PDF.
   */
  readFileAt(input: string, check: (rel: string, size: number) => void): { rel: string; data: Buffer } {
    const target = this.open(input);
    if ("dir" in target) {
      target.dir.close();
      throw new FsError("NOT_FILE", target.rel ? `not a regular file: ${target.rel}` : "a file path is required");
    }
    try {
      const st = fstatSync(target.fd);
      if (!st.isFile()) throw new FsError("NOT_FILE", `not a regular file: ${target.rel}`);
      check(target.rel, st.size);
      return { rel: target.rel, data: readFileSync(target.fd) };
    } finally {
      closeSync(target.fd);
    }
  }

  /** The pinned sub-directory `rel` (already deny-checked by the walk that found it). */
  private reopen(rel: string): PinnedDir {
    return PinnedDir.open(this.root, rel === "" ? [] : rel.split("/"), this.platform);
  }

  /** A listing entry, or null when the entry is denied, is a symlink-like entry (skipped, never traversed) or is neither file nor directory. */
  private entryFor(parentRel: string, name: string, parent: PinnedDir): Entry | null {
    const rel = parentRel ? `${parentRel}/${name}` : name;
    if (this.policy.isDenied(rel)) return null;
    const stat = lstatSync(parent.at(name), { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return null;
    if (stat.isDirectory()) return { path: rel, type: "dir" };
    if (stat.isFile()) return { path: rel, type: "file", size: stat.size };
    return null;
  }

  list(input = "", depth = 1): { path: string; entries: Entry[]; truncated: boolean } {
    return this.inDirectory(input, (rel, root) => {
      const entries: Entry[] = [];
      let truncated = false;
      const walk = (dirRel: string, dir: PinnedDir, level: number): void => {
        for (const name of readdirSync(dir.at()).sort()) {
          if (entries.length >= this.limits.maxDirEntries) {
            truncated = true;
            return;
          }
          const entry = this.entryFor(dirRel, name, dir);
          if (!entry) continue;
          entries.push(entry);
          if (entry.type !== "dir" || level >= depth || SKIP_DIRS.has(name)) continue;
          const sub = dir.child(name);
          try {
            walk(entry.path, sub, level + 1);
          } finally {
            sub.close();
          }
        }
      };
      walk(rel, root, 1);
      return { path: rel || ".", entries, truncated };
    });
  }

  /** Files whose path matches `pattern`: a glob if it has glob characters, else a case-insensitive substring. */
  find(pattern: string, input = "", limit?: number): { path: string; pattern: string; matches: Entry[]; truncated: boolean; scanned: number } {
    if (!pattern.trim()) throw new FsError("INVALID_ARGUMENT", "pattern must not be empty");
    const rel = this.inDirectory(input, (r) => r);
    const max = Math.min(limit ?? this.limits.maxSearchResults, this.limits.maxSearchResults);
    const re = /[*?]/.test(pattern) ? globToRegExp(pattern.includes("/") ? pattern : `**/${pattern}`) : null;
    const needle = pattern.toLowerCase();
    const matches: Entry[] = [];
    let scanned = 0;
    let truncated = false;
    const stack: string[] = [rel];
    while (stack.length > 0 && !truncated) {
      const dirRel = stack.pop() as string;
      const dir = this.reopen(dirRel);
      try {
        for (const name of readdirSync(dir.at()).sort()) {
          const entry = this.entryFor(dirRel, name, dir);
          if (!entry) continue;
          if (++scanned > this.limits.maxScanEntries) {
            truncated = true;
            break;
          }
          if (entry.type === "dir") {
            if (!SKIP_DIRS.has(name)) stack.push(entry.path);
            continue;
          }
          if (re ? re.test(entry.path) : entry.path.toLowerCase().includes(needle)) {
            if (matches.length >= max) {
              truncated = true;
              break;
            }
            matches.push(entry);
          }
        }
      } finally {
        dir.close();
      }
    }
    matches.sort((a, b) => a.path.localeCompare(b.path));
    return { path: rel || ".", pattern, matches, truncated, scanned };
  }

  /** Reads a PNG/JPEG/WebP file as original bytes; extension AND magic bytes must agree. */
  readImage(input: string): { path: string; mimeType: ImageMime; bytes: number; width?: number; height?: number; data: Buffer } {
    let byExt: ImageMime | undefined;
    const { rel, data } = this.readFileAt(input, (r, size) => {
      byExt = IMAGE_EXT[path.extname(r).toLowerCase()];
      if (!byExt) throw new FsError("UNSUPPORTED_FORMAT", "only PNG, JPEG and WebP images are supported");
      if (size > this.limits.maxImageBytes) throw new FsError("TOO_LARGE", `image is ${size} bytes, above the ${this.limits.maxImageBytes}-byte limit`);
    });
    const byMagic = sniffImage(data);
    if (byMagic !== byExt) throw new FsError("UNSUPPORTED_FORMAT", byMagic ? "file extension does not match the image content" : "file content is not a PNG, JPEG or WebP image");
    const dim = imageDimensions(data, byMagic);
    const { maxImageWidth, maxImageHeight, maxImagePixels } = this.limits;
    if (dim && (dim.width > maxImageWidth || dim.height > maxImageHeight || dim.width * dim.height > maxImagePixels)) {
      throw new FsError("DIMENSIONS_TOO_LARGE", `image is ${dim.width}x${dim.height}, above ${maxImageWidth}x${maxImageHeight} / ${maxImagePixels} pixels`);
    }
    return { path: rel, mimeType: byMagic, bytes: data.length, ...(dim ?? {}), data };
  }

  /** Reads a text file by 1-based inclusive line range, bounded by the configured limits. */
  read(input: string, startLine = 1, endLine?: number): { path: string; startLine: number; endLine: number; totalLines: number; truncated: boolean; nextStartLine: number | null; redactions: number; content: string } {
    const { rel, data: buf } = this.readFileAt(input, (_, size) => {
      if (size > this.limits.maxFileBytes) throw new FsError("TOO_LARGE", `file is ${size} bytes, above the ${this.limits.maxFileBytes}-byte limit`);
      if (!Number.isInteger(startLine) || startLine < 1) throw new FsError("INVALID_ARGUMENT", "startLine must be an integer >= 1");
      if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < startLine)) throw new FsError("INVALID_ARGUMENT", "endLine must be an integer >= startLine");
    });
    if (buf.subarray(0, BINARY_SNIFF_BYTES).includes(0)) throw new FsError("BINARY", `binary file, content not returned: ${rel}`);
    const raw = buf.toString("utf8");
    // A file holding a private key is refused whole: never return the text around a key block.
    if (hasPrivateKey(raw)) throw new FsError("DENIED", "file contains private key material and is blocked by the filesystem security policy");
    const redacted = redactText(raw);
    const lines = redacted.text.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const totalLines = lines.length;
    const requestedEnd = endLine ?? startLine + this.limits.maxReadLines - 1;
    const cappedEnd = Math.min(requestedEnd, startLine + this.limits.maxReadLines - 1, totalLines);
    if (startLine > totalLines && totalLines > 0) throw new FsError("INVALID_ARGUMENT", `startLine ${startLine} is past the end of the file (${totalLines} lines)`);
    let content = lines.slice(startLine - 1, cappedEnd).map((line, i) => `${startLine + i}: ${line}`).join("\n");
    let charCut = false;
    if (content.length > this.limits.maxReadChars) {
      content = content.slice(0, this.limits.maxReadChars);
      charCut = true;
    }
    return {
      path: rel,
      startLine,
      endLine: totalLines === 0 ? 0 : cappedEnd,
      totalLines,
      truncated: charCut || cappedEnd < Math.min(requestedEnd, totalLines),
      nextStartLine: cappedEnd < totalLines ? cappedEnd + 1 : null,
      redactions: redacted.redactions,
      content,
    };
  }

  /**
   * Fixed-text (default) or regex content search over several patterns in ONE pass. Bounded by result, file and
   * byte budgets; the answer says when a budget cut the scan short. Matching runs on REDACTED text, so search is not
   * an oracle for a secret's value.
   */
  search(opts: SearchOptions): {
    path: string;
    mode: "text" | "regex";
    summary: { pattern: string; matches: number }[];
    matches: SearchMatch[];
    truncated: boolean;
    filesScanned: number;
    filesSkipped: { tooLarge: number; binary: number; secretContent: number };
    stoppedBy: "results" | "files" | "bytes" | null;
  } {
    const { maxPatterns, maxPatternLength, maxLineChars, maxMatchesPerFile, maxSearchFiles, maxSearchBytes } = this.limits;
    const patterns = [...new Set(opts.patterns)];
    if (patterns.length === 0 || patterns.some((p) => p === "")) throw new FsError("INVALID_ARGUMENT", "patterns must be non-empty strings");
    if (patterns.length > maxPatterns) throw new FsError("INVALID_ARGUMENT", `at most ${maxPatterns} patterns per call`);
    if (patterns.some((p) => p.length > maxPatternLength)) throw new FsError("INVALID_ARGUMENT", `a pattern is longer than ${maxPatternLength} characters`);
    const mode = opts.mode ?? "text";
    const flags = opts.caseSensitive ? "" : "i";
    // Caller regexes run on RE2 (linear time, no backtracking); syntax it does not support (backreferences, lookaround) is refused.
    const matchers: { test(line: string): boolean }[] = patterns.map((p) => {
      if (mode === "text") return new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
      try {
        return RE2JS.compile(p, opts.caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE);
      } catch {
        throw new FsError("INVALID_ARGUMENT", `invalid or unsupported regular expression: ${p}`);
      }
    });
    const context = Math.min(Math.max(opts.contextLines ?? 0, 0), 3);
    const total = Math.min(opts.limit ?? this.limits.maxSearchResults, this.limits.maxSearchResults);
    // Fair share per pattern; when the limit is below the pattern count the first `total` patterns get one each, so the shares never sum past `total`.
    const share = Math.floor(total / patterns.length);
    const quota = patterns.map((_, p) => share || (p < total ? 1 : 0));
    const includes = (opts.include ?? []).map((g) => globToRegExp(g.includes("/") ? g : `**/${g}`));
    const excludes = (opts.exclude ?? []).map((g) => globToRegExp(g.includes("/") ? g : `**/${g}`));

    const counts = patterns.map(() => 0);
    const matches: SearchMatch[] = [];
    const skipped = { tooLarge: 0, binary: 0, secretContent: 0 };
    let filesScanned = 0;
    let bytesScanned = 0;
    let stoppedBy: "results" | "files" | "bytes" | null = null;
    const clip = (l: string) => (l.length > maxLineChars ? l.slice(0, maxLineChars) + "…" : l);

    /** Scans one candidate. Returns the budget that forbids reading it, or null once it was handled. */
    const scanFile = (fileRel: string, fd: number): "files" | "bytes" | null => {
      const st = fstatSync(fd);
      if (!st.isFile()) return null;
      const size = st.size;
      if (size > this.limits.maxFileBytes) {
        skipped.tooLarge++;
        return null;
      }
      if (filesScanned >= maxSearchFiles) return "files";
      if (bytesScanned + size > maxSearchBytes) return "bytes";
      filesScanned++;
      bytesScanned += size;
      const buf = readFileSync(fd);
      if (buf.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
        skipped.binary++;
        return null;
      }
      const raw = buf.toString("utf8");
      if (hasPrivateKey(raw)) {
        skipped.secretContent++;
        return null;
      }
      const lines = redactText(raw).text.split("\n");
      let inFile = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = (lines[i] as string).slice(0, maxLineChars);
        for (let p = 0; p < matchers.length; p++) {
          if (!matchers[p]?.test(line)) continue;
          counts[p] = (counts[p] as number) + 1;
          if ((counts[p] as number) > (quota[p] as number) || inFile >= maxMatchesPerFile) continue;
          inFile++;
          matches.push({
            pattern: patterns[p] as string,
            path: fileRel,
            line: i + 1,
            text: clip(line),
            ...(context > 0 ? { before: lines.slice(Math.max(0, i - context), i).map(clip), after: lines.slice(i + 1, i + 1 + context).map(clip) } : {}),
          });
        }
      }
      return null;
    };

    /** Opens one file of a pinned directory, scans it through that descriptor and closes it. */
    const scanEntry = (fileRel: string, dir: PinnedDir, name: string): "files" | "bytes" | null => {
      const fd = dir.openFile(name, FILE_READ);
      try {
        return scanFile(fileRel, fd);
      } finally {
        closeSync(fd);
      }
    };

    const target = this.open(opts.path ?? "");
    const rel = target.rel;
    if ("fd" in target) {
      try {
        stoppedBy = scanFile(rel, target.fd);
      } finally {
        closeSync(target.fd);
      }
    } else {
      target.dir.close();
      const stack: string[] = [rel];
      walk: while (stack.length > 0) {
        const dirRel = stack.pop() as string;
        const dir = this.reopen(dirRel);
        try {
          for (const name of readdirSync(dir.at()).sort()) {
            const entry = this.entryFor(dirRel, name, dir);
            if (!entry) continue;
            if (entry.type === "dir") {
              if (!SKIP_DIRS.has(name)) stack.push(entry.path);
              continue;
            }
            if (includes.length > 0 && !includes.some((re) => re.test(entry.path))) continue;
            if (excludes.some((re) => re.test(entry.path))) continue;
            stoppedBy = scanEntry(entry.path, dir, name);
            if (stoppedBy) break walk;
          }
        } finally {
          dir.close();
        }
      }
    }
    const capped = counts.some((c, p) => c > (quota[p] as number));
    return {
      path: rel || ".",
      mode,
      summary: patterns.map((pattern, i) => ({ pattern, matches: counts[i] as number })),
      matches,
      truncated: capped || stoppedBy !== null,
      filesScanned,
      filesSkipped: skipped,
      stoppedBy: stoppedBy ?? (capped ? "results" : null),
    };
  }
}
