// ADR-0019 Decision 3: Public read-only rendering for `/s/:token` and `/s/:token/assets/:relKey`.
// Enforces generic 404 parity, dark-instrument-panel static text rendering (ADR-0002), and sealed
// ADR-0017 HTML sandboxing without the Workspace decision bridge.
import { ARTIFACT_REL_KEY_RE } from "@isaac2ingrid/protocol";
import { scanHtml5Document } from "./artifact-sandbox.ts";
import { unsafeFrozenContent, type FrozenArtifactShareSnapshot } from "./artifact-share-scan.ts";

export const COMMON_PUBLIC_SHARE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
});

export type ParsedPublicSharePath =
  | { kind: "page"; token: string }
  | { kind: "asset"; token: string; relKey: string };

const PUBLIC_SHARE_PAGE_RE = /^\/s\/(sh1_[A-Za-z0-9_-]{43})$/;
const PUBLIC_SHARE_ASSET_RE =
  /^\/s\/(sh1_[A-Za-z0-9_-]{43})\/assets\/([a-z0-9][a-z0-9_-]{0,47}\.(?:png|webp|jpg))$/;

/** Single authoritative path parser shared by the edge router (`index.ts`) and DO public share handler. */
export function parsePublicSharePath(pathname: string): ParsedPublicSharePath | null {
  const assetMatch = PUBLIC_SHARE_ASSET_RE.exec(pathname);
  if (assetMatch) {
    return { kind: "asset", token: assetMatch[1]!, relKey: assetMatch[2]! };
  }
  const pageMatch = PUBLIC_SHARE_PAGE_RE.exec(pathname);
  if (pageMatch) {
    return { kind: "page", token: pageMatch[1]! };
  }
  return null;
}

/** Generic 404 returned identically for malformed, unknown, revoked, expired, or missing-asset tokens. */
export function buildShareNotFoundResponse(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      ...COMMON_PUBLIC_SHARE_HEADERS,
    },
  });
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function kindDisplayLabel(kind: FrozenArtifactShareSnapshot["kind"]): string {
  switch (kind) {
    case "blueprint":
      return "Blueprint";
    case "diagnosis":
      return "Diagnosis";
    case "review_verdict":
      return "Review Verdict";
    case "html_report":
      return "Visual Report";
    case "html_decision":
      return "Decision Snapshot (Read-Only)";
  }
}

function formatUtcIso(tsMs: number): string {
  try {
    return new Date(tsMs).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  } catch {
    return "";
  }
}

export function buildSharedTextCsp(origin: string, token: string): string {
  const assetPrefix = `${origin}/s/${encodeURIComponent(token)}/assets/`;
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src ${assetPrefix}`,
    "font-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function buildSharedHtmlSandboxCsp(origin: string, token: string, includeAssets = true): string {
  const assetPrefix = `${origin}/s/${encodeURIComponent(token)}/assets/`;
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    includeAssets ? `img-src ${assetPrefix}` : "img-src 'none'",
    "font-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function buildSharedAssetHeaders(mimeType: string): Record<string, string> {
  return {
    "content-type": mimeType,
    "content-security-policy": "default-src 'none'; sandbox",
    ...COMMON_PUBLIC_SHARE_HEADERS,
  };
}

/**
 * Renders text artifact kinds (`blueprint`, `diagnosis`, `review_verdict`) as a self-contained
 * static dark-instrument-panel page (`ADR-0002`) with zero scripts and zero external resources.
 */
export function renderSharedTextArtifactResponse(args: {
  snapshot: FrozenArtifactShareSnapshot;
  origin: string;
  token: string;
  expiresAt: number;
}): Response {
  const { snapshot, origin, token, expiresAt } = args;
  if (unsafeFrozenContent(snapshot.content)) return buildShareNotFoundResponse();
  const titleEsc = escapeHtml(snapshot.title);
  const kindEsc = escapeHtml(kindDisplayLabel(snapshot.kind));
  const summaryEsc = escapeHtml(snapshot.summary);
  const contentEsc = escapeHtml(snapshot.content);
  const expiresEsc = escapeHtml(formatUtcIso(expiresAt));
  const frozenEsc = escapeHtml(formatUtcIso(snapshot.frozenAt));
  const shaLine =
    snapshot.baseSha || snapshot.headSha
      ? `<span class="pill">commit ${escapeHtml((snapshot.headSha ?? snapshot.baseSha ?? "").slice(0, 12))}</span>`
      : "";
  const filesHtml =
    snapshot.files.length > 0
      ? `<section class="panel"><h2>Files (${snapshot.files.length})</h2><ul class="files">${snapshot.files
          .map((f) => {
            const stats = [
              typeof f.insertions === "number" ? `<span class="add">+${f.insertions}</span>` : "",
              typeof f.deletions === "number" ? `<span class="del">-${f.deletions}</span>` : "",
            ]
              .filter(Boolean)
              .join(" ");
            return `<li><code>${escapeHtml(f.path)}</code>${stats ? ` <span class="stats">${stats}</span>` : ""}</li>`;
          })
          .join("")}</ul></section>`
      : "";
  const redactedNote = snapshot.redactedHighRisk
    ? `<span class="pill warn">Sensitive matches redacted</span>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>${titleEsc} · Otto Read-Only Share</title>
<style>
:root{color-scheme:dark;--bg:#0B0E0D;--surface:#111513;--inset:#0B0E0D;--line:#344139;--ink:#E5ECE7;--muted:#A1ADA5;--accent:#5CE08A;--amber:#F2B44F;--red:#F07167;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--sans:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.6 var(--sans);}
.banner{position:sticky;top:0;z-index:10;background:var(--surface);border-bottom:1px solid var(--line);padding:10px 20px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;font-size:12px;color:var(--muted);}
.banner strong{color:var(--ink);font-weight:600}
.wrap{max-width:960px;margin:0 auto;padding:24px 20px 56px;}
.head{margin-bottom:18px;}
.meta{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px;}
.pill{display:inline-flex;align-items:center;padding:2px 8px;border-radius:4px;font:12px/1.4 var(--mono);border:1px solid var(--line);background:var(--surface);color:var(--muted);}
.pill.ok{color:var(--accent);border-color:rgba(92,224,138,0.35);background:rgba(92,224,138,0.08);}
.pill.warn{color:var(--amber);border-color:rgba(242,180,79,0.4);background:rgba(242,180,79,0.08);}
h1{margin:0 0 8px;font-size:22px;line-height:1.3;font-weight:650;}
.summary{margin:0;color:var(--muted);font-size:14px;}
.panel{margin-top:16px;background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:16px 18px;}
.panel h2{margin:0 0 10px;font:12px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.04em;color:var(--muted);}
pre.content{margin:0;white-space:pre-wrap;word-break:break-word;font:12.5px/1.6 var(--mono);font-variant-numeric:tabular-nums;color:var(--ink);background:var(--inset);border:1px solid var(--line);border-radius:8px;padding:14px 16px;overflow-x:auto;}
ul.files{margin:0;padding-left:18px;font:12.5px/1.7 var(--mono);}
.stats{margin-left:8px;font-size:12px;}
.add{color:var(--accent);}
.del{color:var(--red);}
</style>
</head>
<body>
<header class="banner">
  <div><strong>Otto Read-Only Snapshot</strong> · Frozen ${frozenEsc}</div>
  <div>Expires ${expiresEsc}</div>
</header>
<main class="wrap">
  <div class="head">
    <div class="meta">
      <span class="pill ok">${kindEsc}</span>
      ${shaLine}
      ${redactedNote}
    </div>
    <h1>${titleEsc}</h1>
    ${summaryEsc && summaryEsc !== titleEsc ? `<p class="summary">${summaryEsc}</p>` : ""}
  </div>
  <section class="panel">
    <h2>Content</h2>
    <pre class="content">${contentEsc}</pre>
  </section>
  ${filesHtml}
</main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": buildSharedTextCsp(origin, token),
      ...COMMON_PUBLIC_SHARE_HEADERS,
    },
  });
}

/**
 * Renders HTML artifact kinds (`html_report`, `html_decision` read-only) inside the sealed ADR-0017
 * sandbox CSP with `./assets/<relKey>` rewritten to `<origin>/s/<token>/assets/<relKey>`, a pure
 * static read-only banner, and NO decision bridge script.
 */
export function renderSharedHtmlArtifactResponse(args: {
  snapshot: FrozenArtifactShareSnapshot;
  includeAssets: boolean;
  origin: string;
  token: string;
  expiresAt: number;
}): Response {
  const { snapshot, includeAssets, origin, token, expiresAt } = args;
  if (unsafeFrozenContent(snapshot.content)) return buildShareNotFoundResponse();
  const allowedRelKeys = new Set(includeAssets ? snapshot.assets.map((a) => a.relKey) : []);
  // Handles quoted attributes, unquoted `<img src=./assets/x.png>`, CSS `url(...)`, and `srcset="..., ..."`.
  const placeholderRe = /(^|[\s"'=(,])\.\/assets\/([a-z0-9][a-z0-9_-]{0,47}\.(?:png|webp|jpg))(?=$|[\s"'&)#>,])/g;
  const rewritten = snapshot.content.replace(placeholderRe, (full, lead: string, relKey: string) => {
    if (!ARTIFACT_REL_KEY_RE.test(relKey) || !allowedRelKeys.has(relKey)) return full;
    return `${lead}${origin}/s/${encodeURIComponent(token)}/assets/${encodeURIComponent(relKey)}`;
  });

  const scan = scanHtml5Document(rewritten);
  const bannerOffset =
    scan.bodyOpenEndOffset !== -1
      ? scan.bodyOpenEndOffset
      : scan.headCloseOffset !== -1
        ? scan.headCloseOffset
        : scan.htmlOpenEndOffset !== -1
          ? scan.htmlOpenEndOffset
          : scan.doctypeEndOffset !== -1
            ? scan.doctypeEndOffset
            : 0;
  const expiresEsc = escapeHtml(formatUtcIso(expiresAt));
  const kindEsc = escapeHtml(kindDisplayLabel(snapshot.kind));
  const titleEsc = escapeHtml(snapshot.title);
  // Review S12 + UX #17: reinforce read-only banner against CSS hiding and match ADR-0002 green-tinted dark surface.
  const banner = `<div id="__otto_ro_share_banner" role="banner" style="position:sticky;top:0;z-index:2147483647;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 14px;background:#111513;border-bottom:1px solid #344139;color:#A1ADA5;font:12px/1.4 system-ui,-apple-system,sans-serif;"><span style="color:#E5ECE7;font-weight:600;">Otto Read-Only Share · ${kindEsc} — ${titleEsc}</span><span>Read-only snapshot · Expires ${expiresEsc}</span></div><style id="__otto_ro_share_banner_css">#__otto_ro_share_banner{display:flex!important;visibility:visible!important;opacity:1!important;position:sticky!important;top:0!important;z-index:2147483647!important}</style>`;
  let html = `${scan.sanitized.slice(0, bannerOffset)}${banner}${scan.sanitized.slice(bannerOffset)}`;
  // SF-4: Use the HTML5-parsed `<head>` offset rather than regex so `<script>const s="<head>"</script>` is never corrupted.
  if (scan.headOpenEndOffset !== -1) {
    const headEndInSanitized = scan.headCloseOffset !== -1 ? scan.headCloseOffset : scan.sanitized.length;
    const headSlice = scan.sanitized.slice(scan.headOpenEndOffset, headEndInSanitized);
    if (!/<meta\b[^>]*\bname\s*=\s*(?:"viewport"|'viewport'|viewport)/i.test(headSlice)) {
      const adjustedHeadOffset =
        scan.headOpenEndOffset <= bannerOffset ? scan.headOpenEndOffset : scan.headOpenEndOffset + banner.length;
      html = `${html.slice(0, adjustedHeadOffset)}<meta name="viewport" content="width=device-width,initial-scale=1">${html.slice(adjustedHeadOffset)}`;
    }
  }

  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": buildSharedHtmlSandboxCsp(origin, token, allowedRelKeys.size > 0),
      ...COMMON_PUBLIC_SHARE_HEADERS,
    },
  });
}
