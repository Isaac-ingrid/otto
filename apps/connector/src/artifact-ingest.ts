// ADR-0017 Decision 2: Pure local HTML + raster screenshot ingestion, path/symlink
// containment check, secret redaction, `<img src>` attribute rewriting, and manifest assembly.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import {
  MEDIA_MAX_BYTES, inspectVideo, ReportVideoSchema, ReportKeyframeSchema,
  ARTIFACT_ASSET_MAX_BYTES,
  ARTIFACT_DECISION_OPTIONS_MAX,
  ARTIFACT_DECISION_OPTIONS_MIN,
  ARTIFACT_HTML_MAX_BYTES,
  ARTIFACT_MAX_ASSETS,
  ArtifactDecisionOptionSchema,
  detectRasterImageMime,
  isSafeRepoRelativePath,
  rasterExtensionForMime,
  ulid,
  type ArtifactDecisionOption,
  type ArtifactHtmlKind,
  type ArtifactManifest,
  type ArtifactOmittedItem,
  type ArtifactOmittedReason,
  type ArtifactRasterMime,
  type ReportScreenshotInput,
} from "@isaac2ingrid/protocol";
import type { ReportPayload } from "./agent.ts";
import { redactText } from "./redact.ts";

export interface ValidatedScreenshotAsset {
  timestampMs?: number;
  originalPath: string;
  relKey: string;
  mimeType: ArtifactRasterMime;
  caption?: string;
  bytes: Buffer;
  byteLength: number;
  sha256: string;
}

export interface PreparedReportArtifacts {
  artifactId: string;
  kind: ArtifactHtmlKind;
  htmlBytes: Buffer | null;
  htmlSha256: string | null;
  assets: ValidatedScreenshotAsset[];
  video?: {bytes:Buffer;durationMs:number;mimeType:"video/webm"|"video/mp4"};
  decisionOptions?: ArtifactDecisionOption[];
  omitted: ArtifactOmittedItem[];
  rejectedReason?: string;
}

const MAX_OMITTED_ITEMS = 24;

export function clipPathLabel(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : String(raw ?? "");
  return (text || "<empty>").slice(0, 200);
}

export function pushOmitted(
  list: ArtifactOmittedItem[],
  item: { path: unknown; reason: ArtifactOmittedReason; byteLength?: number; detail?: string },
): void {
  if (list.length >= MAX_OMITTED_ITEMS) return;
  list.push({
    path: clipPathLabel(item.path),
    reason: item.reason,
    ...(typeof item.byteLength === "number" && item.byteLength >= 0 ? { byteLength: item.byteLength } : {}),
    ...(item.detail ? { detail: item.detail.slice(0, 200) } : {}),
  });
}

export function buildArtifactManifest(args: {
  artifactId: string;
  kind: ArtifactHtmlKind;
  sha256: string | null;
  byteLength?: number;
  relKeys?: string[];
  captions?: Record<string, string>;
  decisionOptions?: ArtifactDecisionOption[];
  omitted: ArtifactOmittedItem[];
  rejectedReason?: string;
}): ArtifactManifest {
  return {
    artifactId: args.artifactId,
    kind: args.kind,
    sha256: args.sha256,
    ...(typeof args.byteLength === "number" ? { byteLength: args.byteLength } : {}),
    relKeys: args.relKeys ?? [],
    captions: args.captions ?? {},
    ...(args.decisionOptions ? { decisionOptions: args.decisionOptions } : {}),
    omitted: args.omitted,
    ...(args.rejectedReason ? { rejectedReason: args.rejectedReason } : {}),
  };
}

function normalizeRepoRelativeInput(raw: string): string {
  let s = raw.trim().replace(/\\/g, "/");
  // Preserve leading `/` or Windows drive letters so `isSafeRepoRelativePath` still rejects them.
  while (s.startsWith("./")) s = s.slice(2);
  return s;
}

function resolveContainedFile(
  cwdReal: string,
  rawRelPath: string,
):
  | { ok: true; realPath: string; size: number; dev: number; ino: number; normalizedRel: string }
  | { ok: false; reason: "invalid_path" | "outside_worktree" | "not_found" } {
  const trimmed = normalizeRepoRelativeInput(rawRelPath);
  if (!isSafeRepoRelativePath(trimmed)) {
    return { ok: false, reason: "invalid_path" };
  }
  const candidate = resolve(cwdReal, trimmed);
  const lexicalRel = relative(cwdReal, candidate);
  if (!lexicalRel || lexicalRel === ".." || lexicalRel.startsWith(`..${sep}`) || isAbsolute(lexicalRel)) {
    return { ok: false, reason: "outside_worktree" };
  }
  let targetReal: string;
  try {
    if (!existsSync(candidate)) {
      return { ok: false, reason: "not_found" };
    }
    targetReal = realpathSync(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, reason: "not_found" };
    }
    return { ok: false, reason: "outside_worktree" };
  }
  const realRel = relative(cwdReal, targetReal);
  if (!realRel || realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    return { ok: false, reason: "outside_worktree" };
  }
  try {
    const st = statSync(targetReal);
    if (!st.isFile()) {
      return { ok: false, reason: "invalid_path" };
    }
    return { ok: true, realPath: targetReal, size: st.size, dev: st.dev, ino: st.ino, normalizedRel: trimmed };
  } catch {
    return { ok: false, reason: "not_found" };
  }
}

function readVideo(file: Extract<ReturnType<typeof resolveContainedFile>, {ok:true}>) {
  const fd = openSync(file.realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== file.dev || st.ino !== file.ino || st.size !== file.size ||
        st.size > MEDIA_MAX_BYTES || realpathSync(file.realPath) !== file.realPath)
      throw new Error("video changed before read");
    const bytes = Buffer.alloc(st.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== st.size) throw new Error("video changed during read");
    return bytes.subarray(0, used);
  } finally { closeSync(fd); }
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function buildFallbackGalleryHtml(
  summary: string,
  assets: readonly ValidatedScreenshotAsset[],
  secrets: readonly string[],
): string {
  const safeSummary = escapeHtmlText(redactText(summary || "Visual Verification Report", secrets));
  const figures = assets
    .map((a) => {
      const safeCaption = a.caption ? escapeHtmlText(redactText(a.caption, secrets)) : "";
      const cap = safeCaption ? `<figcaption>${safeCaption}</figcaption>` : "";
      return `<figure><img src="./assets/${a.relKey}" alt="${safeCaption || escapeHtmlText(a.relKey)}" />${cap}</figure>`;
    })
    .join("\n");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />',
    "<title>Visual Report</title>",
    "<style>body{margin:0;padding:20px;background:#0d1117;color:#e6edf3;font:14px/1.5 system-ui,sans-serif}h1{font-size:16px;margin:0 0 16px}figure{margin:0 0 16px;padding:12px;border:1px solid #30363d;border-radius:8px;background:#161b22}img{max-width:100%;height:auto;display:block;border-radius:4px}figcaption{margin-top:8px;color:#8b949e;font-size:12px}</style>",
    `</head><body><h1>${safeSummary}</h1>`,
    figures,
    "</body></html>",
  ].join("\n");
}

function safeDecodeUriPath(pathPart: string): string {
  try {
    return decodeURIComponent(pathPart);
  } catch {
    return pathPart;
  }
}

function normalizeImgSrcCandidate(rawSrc: string): string[] {
  const trimmed = rawSrc.trim();
  if (!trimmed || /^(?:https?:|data:|blob:|javascript:|\/\/|#)/i.test(trimmed)) return [];
  const withoutQuery = trimmed.split(/[?#]/)[0]?.replace(/\\/g, "/") ?? "";
  if (!withoutQuery || withoutQuery.startsWith("/")) return [];
  const candidates = new Set<string>();
  for (const variant of [withoutQuery, safeDecodeUriPath(withoutQuery)]) {
    const normalized = posix.normalize(variant).replace(/^\.\//, "");
    if (normalized && normalized !== "." && !normalized.startsWith("/")) {
      candidates.add(normalized);
    }
  }
  return [...candidates];
}

function rewriteSingleImgTag(
  tag: string,
  htmlDir: string,
  lookup: ReadonlyMap<string, string>,
): string {
  let out = "";
  let i = 4; // skip "<img"
  out += tag.slice(0, 4);
  const len = tag.length;
  while (i < len) {
    const wsStart = i;
    while (i < len && /\s/.test(tag[i]!)) i++;
    const hasLeadingWs = i > wsStart;
    if (i >= len || tag[i] === ">" || (tag[i] === "/" && tag[i + 1] === ">")) {
      out += tag.slice(wsStart);
      break;
    }
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tag[i]!)) i++;
    const attrName = tag.slice(nameStart, i);
    const afterName = i;
    while (i < len && /\s/.test(tag[i]!)) i++;
    if (tag[i] !== "=") {
      out += tag.slice(wsStart, afterName);
      i = afterName;
      continue;
    }
    i++; // skip "="
    while (i < len && /\s/.test(tag[i]!)) i++;
    let quote = '"';
    let rawVal = "";
    if (i < len && (tag[i] === '"' || tag[i] === "'")) {
      quote = tag[i]!;
      const valStart = i + 1;
      const closeIdx = tag.indexOf(quote, valStart);
      if (closeIdx === -1) {
        out += tag.slice(wsStart);
        break;
      }
      rawVal = tag.slice(valStart, closeIdx);
      i = closeIdx + 1;
    } else {
      const valStart = i;
      // Review SF-5: stop before self-closing `/>` so `<img src=shot.png/>` does not swallow `/`.
      while (i < len && !/[\s>]/.test(tag[i]!) && !(tag[i] === "/" && tag[i + 1] === ">")) i++;
      rawVal = tag.slice(valStart, i);
    }

    if ((hasLeadingWs || wsStart === 4 || tag[wsStart - 1] === '"' || tag[wsStart - 1] === "'") && attrName.toLowerCase() === "src") {
      let hit: string | undefined;
      for (const candidate of normalizeImgSrcCandidate(rawVal)) {
        hit = lookup.get(candidate);
        if (!hit && htmlDir && htmlDir !== ".") {
          const joined = posix.normalize(posix.join(htmlDir, candidate));
          hit = lookup.get(joined);
        }
        if (hit) break;
      }
      if (hit) {
        out += `${tag.slice(wsStart, nameStart)}src=${quote}./assets/${hit}${quote}`;
        continue;
      }
    }
    out += tag.slice(wsStart, i);
  }
  return out;
}

/**
 * Rewrites `<img ... src="..." ...>` values that match any accepted screenshot path
 * (either worktree-relative or relative to `dirname(htmlPath)`) to `./assets/<relKey>`.
 * Uses a quote-aware tag scanner so `data-src`, `>` inside quoted attributes, unquoted `src`,
 * `./` segments, and `%20` percent-encoded paths are handled accurately.
 */
export function rewriteHtmlScreenshotSources(
  html: string,
  htmlRelPath: string | null,
  assets: readonly Pick<ValidatedScreenshotAsset, "originalPath" | "relKey">[],
): string {
  if (assets.length === 0) return html;
  const htmlDir = htmlRelPath ? posix.dirname(htmlRelPath) : ".";
  const lookup = new Map<string, string>();
  for (const asset of assets) {
    const normOrig = posix.normalize(asset.originalPath.replace(/\\/g, "/")).replace(/^\.\//, "");
    lookup.set(normOrig, asset.relKey);
    if (htmlDir && htmlDir !== ".") {
      const relFromHtml = posix.relative(htmlDir, normOrig);
      if (relFromHtml && !relFromHtml.startsWith("/")) {
        lookup.set(relFromHtml, asset.relKey);
      }
    }
  }

  // Review SF-5: HTML5-aware scan skipping comments (`<!-- ... -->`, `<!-->`, `--!>`) and
  // `<script>` / `<style>` raw-text bodies so apostrophes inside JS/comments never swallow real `<img>` tags.
  let result = "";
  let cursor = 0;
  const len = html.length;
  const findAttrAwareTagEnd = (start: number): number => {
    let idx = start;
    let expectQuote = false;
    let quote: string | null = null;
    while (idx < len) {
      const ch = html[idx]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (expectQuote && (ch === '"' || ch === "'")) {
        quote = ch;
        expectQuote = false;
      } else if (ch === "=") {
        expectQuote = true;
      } else if (ch === ">") {
        return idx + 1;
      } else if (!/\s/.test(ch)) {
        expectQuote = false;
      }
      idx++;
    }
    return len;
  };
  while (cursor < len) {
    const lt = html.indexOf("<", cursor);
    if (lt === -1) {
      result += html.slice(cursor);
      break;
    }
    if (lt > cursor) result += html.slice(cursor, lt);
    if (html.startsWith("<!--", lt)) {
      let endComment: number;
      if (html.startsWith("<!-->", lt)) endComment = lt + 5;
      else if (html.startsWith("<!--->", lt)) endComment = lt + 6;
      else {
        const a = html.indexOf("-->", lt + 4);
        const b = html.indexOf("--!>", lt + 4);
        if (a !== -1 && (b === -1 || a <= b)) endComment = a + 3;
        else if (b !== -1) endComment = b + 4;
        else endComment = len;
      }
      result += html.slice(lt, endComment);
      cursor = endComment;
      continue;
    }
    const tagMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/.exec(html.slice(lt, lt + 24));
    if (!tagMatch) {
      result += "<";
      cursor = lt + 1;
      continue;
    }
    const tagName = tagMatch[1]!.toLowerCase();
    const tagEnd = findAttrAwareTagEnd(lt + 1 + tagName.length);
    const tag = html.slice(lt, tagEnd);
    if (tagName === "img") {
      result += tag.endsWith(">") ? rewriteSingleImgTag(tag, htmlDir, lookup) : tag;
      cursor = tagEnd;
      continue;
    }
    result += tag;
    cursor = tagEnd;
    if (tagName === "script" || tagName === "style") {
      const closeRe = new RegExp(`<\\/${tagName}(?=[\\s/>])[^>]*>`, "gi");
      closeRe.lastIndex = cursor;
      const closeMatch = closeRe.exec(html);
      if (closeMatch) {
        const rawEnd = closeMatch.index + closeMatch[0].length;
        result += html.slice(cursor, rawEnd);
        cursor = rawEnd;
      } else {
        result += html.slice(cursor);
        cursor = len;
      }
    }
  }
  return result;
}

export function validateDecisionOptions(raw: unknown): {
  ok: true;
  options: ArtifactDecisionOption[];
} | {
  ok: false;
  detail: string;
} {
  if (!Array.isArray(raw)) {
    return { ok: false, detail: "decisionOptions must be an array of 2..6 items" };
  }
  if (raw.length < ARTIFACT_DECISION_OPTIONS_MIN || raw.length > ARTIFACT_DECISION_OPTIONS_MAX) {
    return {
      ok: false,
      detail: `decisionOptions must contain ${ARTIFACT_DECISION_OPTIONS_MIN}..${ARTIFACT_DECISION_OPTIONS_MAX} items`,
    };
  }
  const seen = new Set<string>();
  const options: ArtifactDecisionOption[] = [];
  for (const entry of raw) {
    const parsed = ArtifactDecisionOptionSchema.safeParse(entry);
    if (!parsed.success) {
      return { ok: false, detail: "invalid decisionOptions entry" };
    }
    if (seen.has(parsed.data.id)) {
      return { ok: false, detail: `duplicate decision option id '${parsed.data.id}'` };
    }
    seen.add(parsed.data.id);
    options.push(parsed.data);
  }
  return { ok: true, options };
}

export function stripLocalReportArtifactInputs(report: ReportPayload): Record<string, unknown> {
  const {
    htmlPath: _htmlPath,
    htmlKind: _htmlKind,
    rawHtmlKind: _rawHtmlKind,
    video:_video,keyframes:_keyframes,
    screenshots: _screenshots,
    decisionOptions: _decisionOptions,
    ...wireFields
  } = report;
  return wireFields;
}

export function prepareReportArtifacts(args: {
  cwd: string | null | undefined;
  report: ReportPayload;
  secrets: readonly string[];
  artifactId?: string;
}): PreparedReportArtifacts | null {
  const { cwd, report, secrets } = args;
  const hasHtmlPath = typeof report.htmlPath === "string" && report.htmlPath.trim().length > 0;
  const rawScreenshots: (ReportScreenshotInput & {timestampMs?:number})[] =
    Array.isArray(report.screenshots) ? [...report.screenshots] : [];
  const omitted: ArtifactOmittedItem[] = [];
  if (Array.isArray(report.keyframes)) for(const frame of report.keyframes) {
    const parsed=ReportKeyframeSchema.safeParse(frame);
    if(parsed.success) rawScreenshots.push(parsed.data);
    else pushOmitted(omitted,{path:"<keyframe>",reason:"invalid_path",detail:"invalid keyframe or timestamp"});
  }
  const hasInvalidHtmlKind = typeof report.rawHtmlKind === "string" && report.rawHtmlKind.trim().length > 0;
  const explicitDecisionKind = report.htmlKind === "html_decision";

  if (!report.video && !omitted.length && !hasHtmlPath && rawScreenshots.length === 0 && !explicitDecisionKind && !hasInvalidHtmlKind) {
    return null;
  }

  const kind: ArtifactHtmlKind = explicitDecisionKind ? "html_decision" : "html_report";
  const artifactId = args.artifactId ?? `art_${ulid()}`;
  if (hasInvalidHtmlKind) {
    const detail = `unsupported htmlKind '${report.rawHtmlKind!.slice(0, 60)}'`;
    pushOmitted(omitted, { path: report.htmlPath ?? "<html_report>", reason: "invalid_decision_options", detail });
    return { artifactId, kind, htmlBytes: null, htmlSha256: null, assets: [], omitted, rejectedReason: detail };
  }

  let validatedOptions: ArtifactDecisionOption[] | undefined;
  if (kind === "html_decision") {
    if (report.status !== "needs_decision") {
      const detail = "html_decision requires report status 'needs_decision'";
      pushOmitted(omitted, { path: report.htmlPath ?? "<html_decision>", reason: "invalid_decision_options", detail });
      return { artifactId, kind, htmlBytes: null, htmlSha256: null, assets: [], omitted, rejectedReason: detail };
    }
    const optCheck = validateDecisionOptions(report.decisionOptions);
    if (!optCheck.ok) {
      pushOmitted(omitted, {
        path: report.htmlPath ?? "<html_decision>",
        reason: "invalid_decision_options",
        detail: optCheck.detail,
      });
      return { artifactId, kind, htmlBytes: null, htmlSha256: null, assets: [], omitted, rejectedReason: optCheck.detail };
    }
    validatedOptions = optCheck.options.map((opt) => ({
      id: opt.id,
      label: redactText(opt.label, secrets).slice(0, 120),
      ...(opt.summary ? { summary: redactText(opt.summary, secrets).slice(0, 400) } : {}),
    }));
  }

  let cwdReal: string | null = null;
  if (cwd) {
    try {
      cwdReal = realpathSync(cwd);
    } catch {
      cwdReal = null;
    }
  }
  if (!cwdReal) {
    if(report.video) pushOmitted(omitted,{path:"<video>",reason:"not_found"});
    if (hasHtmlPath) {
      pushOmitted(omitted, { path: report.htmlPath, reason: "not_found", detail: "worktree cwd unavailable" });
    }
    for (const s of rawScreenshots) {
      pushOmitted(omitted, { path: s?.path, reason: "not_found", detail: "worktree cwd unavailable" });
    }
    return {
      artifactId,
      kind,
      htmlBytes: null,
      htmlSha256: null,
      assets: [],
      ...(validatedOptions ? { decisionOptions: validatedOptions } : {}),
      omitted,
      ...(kind === "html_decision" ? { rejectedReason: "html_decision HTML missing or invalid" } : {}),
    };
  }

  let video:PreparedReportArtifacts["video"];
  if(report.video) {
    const parsed=ReportVideoSchema.safeParse(report.video);
    const resolved=parsed.success && resolveContainedFile(cwdReal,parsed.data.path);
    if(!parsed.success || !resolved) pushOmitted(omitted,{path:"<video>",reason:"invalid_magic",detail:"invalid duration or metadata"});
    else if(!resolved.ok) pushOmitted(omitted,{path:"<video>",reason:resolved.reason});
    else if(resolved.size>MEDIA_MAX_BYTES) pushOmitted(omitted,{path:"<video>",reason:"too_large"});
    else {
      try {
        const bytes=readVideo(resolved);
        const info=inspectVideo(bytes);
        if(!info || info.durationMs!==parsed.data.durationMs || (parsed.data.mimeType && parsed.data.mimeType!==info.mimeType))
          pushOmitted(omitted,{path:"<video>",reason:"invalid_magic",detail:"container or duration mismatch"});
        else video={bytes,...info};
      } catch { pushOmitted(omitted,{path:"<video>",reason:"not_found"}); }
    }
  }

  // 1. Validate screenshots (dedup, containment, cap check before read, size, magic bytes).
  const acceptedAssets: ValidatedScreenshotAsset[] = [];
  const seenShotPaths = new Set<string>();
  for (const shot of rawScreenshots) {
    const rawPath = typeof shot?.path === "string" ? shot.path : "";
    const resolved = resolveContainedFile(cwdReal, rawPath);
    if (!resolved.ok) {
      pushOmitted(omitted, { path: rawPath, reason: resolved.reason });
      continue;
    }
    if (seenShotPaths.has(resolved.normalizedRel)) {
      continue;
    }
    if (resolved.size > ARTIFACT_ASSET_MAX_BYTES) {
      pushOmitted(omitted, { path: resolved.normalizedRel, reason: "too_large", byteLength: resolved.size });
      continue;
    }
    if (acceptedAssets.length >= ARTIFACT_MAX_ASSETS) {
      pushOmitted(omitted, { path: resolved.normalizedRel, reason: "over_count_limit", byteLength: resolved.size });
      continue;
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(resolved.realPath);
    } catch {
      pushOmitted(omitted, { path: resolved.normalizedRel, reason: "not_found" });
      continue;
    }
    if (bytes.byteLength > ARTIFACT_ASSET_MAX_BYTES) {
      pushOmitted(omitted, { path: resolved.normalizedRel, reason: "too_large", byteLength: bytes.byteLength });
      continue;
    }
    const mimeType = detectRasterImageMime(bytes);
    if (!mimeType) {
      pushOmitted(omitted, { path: resolved.normalizedRel, reason: "invalid_magic", byteLength: bytes.byteLength });
      continue;
    }
    seenShotPaths.add(resolved.normalizedRel);
    const ext = rasterExtensionForMime(mimeType);
    const relKey = `shot-${acceptedAssets.length + 1}.${ext}`;
    const cleanCaption =
      typeof shot.caption === "string" && shot.caption.trim().length > 0
        ? redactText(shot.caption.trim(), secrets).slice(0, 240)
        : undefined;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    acceptedAssets.push({
      ...(Number.isInteger(shot.timestampMs) && shot.timestampMs!>=0 && shot.timestampMs!<=15000 ? {timestampMs:shot.timestampMs}:{}),
      originalPath: resolved.normalizedRel,
      relKey,
      mimeType,
      ...(cleanCaption ? { caption: cleanCaption } : {}),
      bytes,
      byteLength: bytes.byteLength,
      sha256,
    });
  }

  // 2. Validate, rewrite `<img src>`, and redact HTML.
  let finalHtmlBytes: Buffer | null = null;
  let finalHtmlSha256: string | null = null;
  if (hasHtmlPath) {
    const resolvedHtml = resolveContainedFile(cwdReal, report.htmlPath!);
    if (!resolvedHtml.ok) {
      pushOmitted(omitted, { path: report.htmlPath, reason: resolvedHtml.reason });
    } else if (resolvedHtml.size > ARTIFACT_HTML_MAX_BYTES * 4) {
      pushOmitted(omitted, { path: resolvedHtml.normalizedRel, reason: "too_large", byteLength: resolvedHtml.size });
    } else {
      try {
        const rawHtml = readFileSync(resolvedHtml.realPath, "utf8");
        const rewritten = rewriteHtmlScreenshotSources(rawHtml, resolvedHtml.normalizedRel, acceptedAssets);
        const redacted = redactText(rewritten, secrets);
        const buf = Buffer.from(redacted, "utf8");
        if (buf.byteLength > ARTIFACT_HTML_MAX_BYTES) {
          pushOmitted(omitted, { path: resolvedHtml.normalizedRel, reason: "too_large", byteLength: buf.byteLength });
        } else {
          finalHtmlBytes = buf;
          finalHtmlSha256 = createHash("sha256").update(buf).digest("hex");
        }
      } catch {
        pushOmitted(omitted, { path: resolvedHtml.normalizedRel, reason: "not_found" });
      }
    }
  } else if (kind === "html_report" && (acceptedAssets.length > 0 || video)) {
    const gallery = buildFallbackGalleryHtml(report.summary, acceptedAssets, secrets);
    const buf = Buffer.from(gallery, "utf8");
    if (buf.byteLength > ARTIFACT_HTML_MAX_BYTES) {
      pushOmitted(omitted, { path: "<html_report>", reason: "too_large", byteLength: buf.byteLength });
    } else {
      finalHtmlBytes = buf;
      finalHtmlSha256 = createHash("sha256").update(buf).digest("hex");
    }
  } else if (kind === "html_decision") {
    pushOmitted(omitted, { path: "<html_decision>", reason: "not_found", detail: "htmlPath is required for html_decision" });
  }

  return {
    artifactId,
    kind,
    htmlBytes: finalHtmlBytes,
    htmlSha256: finalHtmlSha256,
    assets: finalHtmlBytes ? acceptedAssets : [],
    video,
    ...(validatedOptions ? { decisionOptions: validatedOptions } : {}),
    omitted,
    ...(!finalHtmlBytes && kind === "html_decision" ? { rejectedReason: "html_decision HTML missing or invalid" } : {}),
  };
}
