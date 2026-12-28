// ADR-0017 Decisions 3 & 4: Cookie-blind HMAC-signed `/artifact-frame` and `/artifact-asset`
// helpers, dynamic `./assets/<relKey>` URL rewriting, opaque-origin CSP headers, and the
// frozen decision/annotation `postMessage` bridge script.
import {
  ARTIFACT_ANNOTATIONS_MAX_BYTES,
  ARTIFACT_FRAME_URL_MAX_TTL_MS,
  ARTIFACT_ID_RE,
  ARTIFACT_OPTION_ID_RE,
  ARTIFACT_REL_KEY_RE,
  type ArtifactHtmlKind,
} from "@isaac2ingrid/protocol";

const enc = new TextEncoder();

// ---- Shared HTML5-aware scanner helpers (used by artifact-sandbox, artifact-share-render & artifact-share-scan) ----

const HTML5_RAW_TEXT_TAGS = new Set(["script", "style", "title", "textarea"]);

export function isRawTextHtml5Tag(tagName: string): boolean {
  return HTML5_RAW_TEXT_TAGS.has(tagName.toLowerCase());
}

/**
 * Decodes numeric (`&#114;`, `&#x72;`) and minimal named HTML entities so attribute checks
 * (`http-equiv="&#114;efresh"`, `data&#58;image/svg+xml`) cannot be bypassed via entity encoding.
 */
export function decodeHtmlEntitiesMinimal(raw: string): string {
  return raw
    .replace(/&#(?:x([0-9a-f]+)|(\d+));?/gi, (_m, hex?: string, dec?: string) => {
      const code = hex ? parseInt(hex, 16) : parseInt(dec ?? "", 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&amp;/gi, "&");
}

/**
 * HTML5 §13.2.5.45/46/50 comment terminator: supports abrupt `<!-->`, `<!--->`, standard `-->`,
 * and bang-closed `--!>` so crafted comments cannot hide `<meta refresh>` or machine names (MF-10).
 */
export function findHtml5CommentEnd(html: string, startLt: number): number {
  if (html.startsWith("<!-->", startLt)) return startLt + 5;
  if (html.startsWith("<!--->", startLt)) return startLt + 6;
  const standard = html.indexOf("-->", startLt + 4);
  const bang = html.indexOf("--!>", startLt + 4);
  if (standard !== -1 && (bang === -1 || standard <= bang)) return standard + 3;
  if (bang !== -1) return bang + 4;
  return html.length;
}

/**
 * HTML5 attribute-state-aware tag end finder (MF-10): enters quoted mode ONLY when `"` or `'`
 * immediately follows `=` (+ optional whitespace), so `<div x=a">` closes at its first `>` while
 * `<meta name="a>b" http-equiv="refresh">` still skips `>` inside quoted attribute values.
 */
export function findHtml5TagEnd(html: string, startIndex: number): number {
  const len = html.length;
  let i = startIndex;
  let expectAttrVal = false;
  let quote: string | null = null;
  while (i < len) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (expectAttrVal) {
      if (ch === '"' || ch === "'") {
        quote = ch;
        expectAttrVal = false;
      } else if (ch === ">") {
        return i + 1;
      } else if (!/\s/.test(ch)) {
        expectAttrVal = false;
      }
    } else if (ch === "=") {
      expectAttrVal = true;
    } else if (ch === ">") {
      return i + 1;
    }
    i += 1;
  }
  return len;
}

export function isRefreshMetaTag(tagSource: string): boolean {
  let i = 5; // right after `<meta`
  const len = tagSource.length;
  while (i < len) {
    while (i < len && /[\s/]/.test(tagSource[i]!)) i += 1;
    if (i >= len || tagSource[i] === ">") break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tagSource[i]!)) i += 1;
    const attrName = tagSource.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(tagSource[i]!)) i += 1;
    let attrVal = "";
    if (tagSource[i] === "=") {
      i += 1;
      while (i < len && /\s/.test(tagSource[i]!)) i += 1;
      const q = tagSource[i];
      if (q === '"' || q === "'") {
        i += 1;
        const valStart = i;
        while (i < len && tagSource[i] !== q) i += 1;
        attrVal = tagSource.slice(valStart, i);
        if (i < len && tagSource[i] === q) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(tagSource[i]!)) i += 1;
        attrVal = tagSource.slice(valStart, i);
      }
    }
    if (attrName === "http-equiv") {
      const normalized = decodeHtmlEntitiesMinimal(attrVal).trim().toLowerCase();
      if (normalized === "refresh") return true;
    }
  }
  return false;
}

export interface Html5ScanResult {
  sanitized: string;
  doctypeEndOffset: number;
  htmlOpenEndOffset: number;
  headOpenEndOffset: number;
  headCloseOffset: number;
  bodyOpenEndOffset: number;
  lastBodyCloseStartOffset: number;
}

/**
 * Single-pass HTML5-aware scanner (MF-10 + SF-4 + SF-6):
 * - Strips `<meta http-equiv="refresh">` (incl. numeric entities & quoted `>`) outside comments/raw-text.
 * - Handles `<!-->`, `<!--->`, `--!>`, unquoted `<div x=a">`, and HTML5 non-self-closing `<script/>`.
 * - Records true structural insertion offsets (`<head>`, `<body>`, `</body>`, `<!doctype>`, `<html>`)
 *   that are never fooled by string literals inside `<script>` or HTML comments.
 */
export function scanHtml5Document(html: string): Html5ScanResult {
  let out = "";
  let i = 0;
  const len = html.length;
  let doctypeEndOffset = -1;
  let htmlOpenEndOffset = -1;
  let headOpenEndOffset = -1;
  let headCloseOffset = -1;
  let bodyOpenEndOffset = -1;
  let lastBodyCloseStartOffset = -1;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    if (lt > i) out += html.slice(i, lt);

    if (html.startsWith("<!--", lt)) {
      const next = findHtml5CommentEnd(html, lt);
      out += html.slice(lt, next);
      i = next;
      continue;
    }

    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const next = findHtml5TagEnd(html, lt + 2);
      const seg = html.slice(lt, next);
      out += seg;
      if (doctypeEndOffset === -1 && /^<!doctype\b/i.test(seg)) {
        doctypeEndOffset = out.length;
      }
      i = next;
      continue;
    }

    if (html[lt + 1] === "/") {
      const next = findHtml5TagEnd(html, lt + 2);
      const seg = html.slice(lt, next);
      const startOut = out.length;
      out += seg;
      if (headCloseOffset === -1 && /^<\/head(?=[\s/>]|$)/i.test(seg)) {
        headCloseOffset = out.length;
      }
      if (/^<\/body(?=[\s/>]|$)/i.test(seg)) {
        lastBodyCloseStartOffset = startOut;
      }
      i = next;
      continue;
    }

    const tagMatch = /^<([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/.exec(html.slice(lt, lt + 40));
    if (!tagMatch) {
      out += "<";
      i = lt + 1;
      continue;
    }
    const tagName = tagMatch[1]!.toLowerCase();
    const tagEnd = findHtml5TagEnd(html, lt + 1 + tagName.length);
    const tagText = html.slice(lt, tagEnd);

    if (tagName === "meta" && isRefreshMetaTag(tagText)) {
      i = tagEnd;
      continue;
    }

    out += tagText;
    if (tagName === "head" && headOpenEndOffset === -1) {
      headOpenEndOffset = out.length;
    } else if (tagName === "body" && bodyOpenEndOffset === -1) {
      bodyOpenEndOffset = out.length;
    } else if (tagName === "html" && htmlOpenEndOffset === -1) {
      htmlOpenEndOffset = out.length;
    }

    // In HTML5 text/html, raw-text tags (`<script>`, `<style>`, `<title>`, `<textarea>`) are NEVER
    // self-closing even when written `<script/>` (MF-10).
    if (HTML5_RAW_TEXT_TAGS.has(tagName)) {
      const closeRe = new RegExp(`<\\/${tagName}(?=[\\s/>])[^>]*>`, "gi");
      closeRe.lastIndex = tagEnd;
      const closeMatch = closeRe.exec(html);
      if (closeMatch) {
        const rawEnd = closeMatch.index + closeMatch[0].length;
        out += html.slice(tagEnd, rawEnd);
        i = rawEnd;
      } else {
        out += html.slice(tagEnd);
        i = len;
      }
      continue;
    }

    i = tagEnd;
  }

  return {
    sanitized: out,
    doctypeEndOffset,
    htmlOpenEndOffset,
    headOpenEndOffset,
    headCloseOffset,
    bodyOpenEndOffset,
    lastBodyCloseStartOffset,
  };
}

async function importHmacKey(secret: string, usage: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usage);
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function hmacSignHexWithKey(key: CryptoKey, payload: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return toHex(sig);
}

async function hmacSignHex(secret: string, payload: string): Promise<string> {
  return hmacSignHexWithKey(await importHmacKey(secret, ["sign"]), payload);
}

async function hmacVerifyHex(secret: string, payload: string, sigHex: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(sigHex)) return false;
  return crypto.subtle.verify(
    "HMAC",
    await importHmacKey(secret, ["verify"]),
    fromHex(sigHex) as BufferSource,
    enc.encode(payload),
  );
}

function frameSignPayload(artifactId: string, exp: number): string {
  return `af1.${artifactId}.${exp}`;
}

function assetSignPayload(artifactId: string, relKey: string, exp: number): string {
  return `aa1.${artifactId}.${relKey}.${exp}`;
}

export async function mintArtifactFrameSignature(
  secret: string,
  artifactId: string,
  exp: number,
): Promise<string> {
  return hmacSignHex(secret, frameSignPayload(artifactId, exp));
}

export async function mintArtifactAssetSignature(
  secret: string,
  artifactId: string,
  relKey: string,
  exp: number,
): Promise<string> {
  return hmacSignHex(secret, assetSignPayload(artifactId, relKey, exp));
}

function parseValidExpiry(expRaw: string | null, nowMs: number): number | null {
  if (!expRaw || !/^\d{1,16}$/.test(expRaw)) return null;
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp)) return null;
  if (exp < nowMs) return null;
  // Enforce ADR-0017 <= 15 min TTL bound (+60s clock skew tolerance) on verification as well.
  if (exp - nowMs > ARTIFACT_FRAME_URL_MAX_TTL_MS + 60_000) return null;
  return exp;
}

export async function verifyArtifactFrameSignature(
  secrets: readonly string[],
  artifactId: string,
  expRaw: string | null,
  sigHex: string | null,
  nowMs = Date.now(),
): Promise<{ exp: number; signingSecret: string } | null> {
  if (!ARTIFACT_ID_RE.test(artifactId) || !sigHex || !/^[0-9a-f]{64}$/.test(sigHex)) return null;
  const exp = parseValidExpiry(expRaw, nowMs);
  if (exp === null) return null;
  const payload = frameSignPayload(artifactId, exp);
  for (const secret of secrets) {
    if (secret && (await hmacVerifyHex(secret, payload, sigHex))) {
      return { exp, signingSecret: secret };
    }
  }
  return null;
}

export async function verifyArtifactAssetSignature(
  secrets: readonly string[],
  artifactId: string,
  relKey: string,
  expRaw: string | null,
  sigHex: string | null,
  nowMs = Date.now(),
): Promise<{ exp: number } | null> {
  if (
    !ARTIFACT_ID_RE.test(artifactId) ||
    !ARTIFACT_REL_KEY_RE.test(relKey) ||
    !sigHex ||
    !/^[0-9a-f]{64}$/.test(sigHex)
  ) {
    return null;
  }
  const exp = parseValidExpiry(expRaw, nowMs);
  if (exp === null) return null;
  const payload = assetSignPayload(artifactId, relKey, exp);
  for (const secret of secrets) {
    if (secret && (await hmacVerifyHex(secret, payload, sigHex))) {
      return { exp };
    }
  }
  return null;
}

export interface SignedArtifactFrameUrlResult {
  artifactId: string;
  url: string;
  expiresAt: number;
}

export async function mintSignedArtifactFrameUrl(args: {
  secret: string;
  origin: string;
  artifactId: string;
  nowMs?: number;
  ttlMs?: number;
}): Promise<SignedArtifactFrameUrlResult> {
  const nowMs = args.nowMs ?? Date.now();
  const requested = args.ttlMs ?? ARTIFACT_FRAME_URL_MAX_TTL_MS;
  const ttlMs = Math.max(1_000, Math.min(ARTIFACT_FRAME_URL_MAX_TTL_MS, Math.trunc(requested)));
  const expiresAt = nowMs + ttlMs;
  const sig = await mintArtifactFrameSignature(args.secret, args.artifactId, expiresAt);
  const url = `${args.origin}/artifact-frame/${encodeURIComponent(args.artifactId)}?exp=${expiresAt}&sig=${sig}`;
  return {
    artifactId: args.artifactId,
    url,
    expiresAt,
  };
}

export function buildArtifactFrameCsp(origin: string, artifactId: string): string {
  const assetPrefix = `${origin}/artifact-asset/${encodeURIComponent(artifactId)}/`;
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src ${assetPrefix} data:`,
    "font-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

export function buildArtifactFrameHeaders(origin: string, artifactId: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": buildArtifactFrameCsp(origin, artifactId),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  };
}

export function buildArtifactAssetHeaders(mimeType: string): Record<string, string> {
  return {
    "content-type": mimeType,
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  };
}

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/**
 * Frozen decision & annotation bridge injected by Steward into `html_decision` frames (ADR-0017 Decision 4).
 * Uses inline DOM controls (never `window.prompt`, which is blocked without `allow-modals`) and posts
 * strictly structured messages to the parent Workspace origin.
 */
export function buildFrozenDecisionBridgeScript(args: {
  artifactId: string;
  targetOrigin: string;
  locale?: "zh" | "en";
}): string {
  const cleanOrigin = args.targetOrigin.trim();
  if (!cleanOrigin || cleanOrigin === "*") {
    throw new Error("buildFrozenDecisionBridgeScript requires an explicit targetOrigin");
  }
  const artJson = safeJsonForInlineScript(args.artifactId);
  const originJson = safeJsonForInlineScript(cleanOrigin);
  const isZh = args.locale === "zh";
  const uiJson = safeJsonForInlineScript(
    isZh
      ? {
          annotate: "批注",
          targetPrefix: "目标：",
          placeholder: "为选中元素添加批注…",
          add: "添加",
          limitReached: "已达批注上限（12 条 / 2 KiB）",
          remove: "移除",
        }
      : {
          annotate: "Annotate",
          targetPrefix: "Target: ",
          placeholder: "Note for selected element…",
          add: "Add",
          limitReached: "Annotation limit reached (12 notes / 2 KiB)",
          remove: "Remove",
        },
  );
  return [
    "<script>",
    "(function(){",
    '"use strict";',
    `var ARTIFACT_ID=${artJson};`,
    `var TARGET_ORIGIN=${originJson};`,
    `var UI=${uiJson};`,
    `var MAX_NOTES_BYTES=${ARTIFACT_ANNOTATIONS_MAX_BYTES};`,
    "var MAX_NOTES_COUNT=12;",
    "var post=Object.freeze(function(msg){try{if(window.parent&&window.parent!==window){window.parent.postMessage(msg,TARGET_ORIGIN);}}catch(_){}});",
    "var notes=[];",
    "var renderChipsFn=null;",
    "var utf8Enc=typeof TextEncoder==='function'?new TextEncoder():null;",
    "function utf8Bytes(str){if(utf8Enc)return utf8Enc.encode(str).byteLength;var n=0;for(var i=0;i<str.length;i++){var c=str.charCodeAt(i);if(c<128)n+=1;else if(c<2048)n+=2;else if(c>=55296&&c<=56319){n+=4;i++;}else n+=3;}return n;}",
    "function notesBlockBytes(list){var lines=[];for(var i=0;i<list.length;i++){lines.push('- ['+list[i].selectorSummary+'] '+list[i].comment);}return utf8Bytes(lines.join('\\n'));}",
    "function summarizeEl(el){",
    "  if(!el||!el.tagName)return 'page';",
    "  var s=String(el.tagName).toLowerCase();",
    "  if(el.id)s+='#'+String(el.id).slice(0,32);",
    "  else if(typeof el.className==='string'&&el.className.trim()){s+='.'+el.className.trim().split(/\\s+/).slice(0,2).join('.').slice(0,40);}",
    "  return s.slice(0,80);",
    "}",
    "function syncNotes(){",
    "  post({type:'otto:artifact-annotations',artifactId:ARTIFACT_ID,notes:notes.slice(0,MAX_NOTES_COUNT)});",
    "}",
    "function applyNotesList(list){",
    "  if(!Array.isArray(list))return false;",
    "  var out=[];",
    "  for(var i=0;i<list.length&&out.length<MAX_NOTES_COUNT;i++){",
    "    var it=list[i];",
    "    if(!it||typeof it!=='object')continue;",
    "    var sel=String(it.selectorSummary||'page').replace(/[\\r\\n\\t]+/g,' ').trim().slice(0,80)||'page';",
    "    var cmt=String(it.comment||'').replace(/[\\r\\n\\t]+/g,' ').trim().slice(0,500);",
    "    if(!cmt)continue;",
    "    out.push({selectorSummary:sel,comment:cmt});",
    "  }",
    "  if(notesBlockBytes(out)<=MAX_NOTES_BYTES){notes=out;if(renderChipsFn)renderChipsFn();return true;}",
    "  return false;",
    "}",
    "window.addEventListener('message',function(e){",
    "  if(e.source!==window.parent||e.origin!==TARGET_ORIGIN||!e.data||typeof e.data!=='object')return;",
    "  if(e.data.type==='otto:artifact-sync-notes'&&e.data.artifactId===ARTIFACT_ID){",
    "    applyNotesList(e.data.notes);",
    "  }",
    "});",
    "document.addEventListener('click',function(ev){",
    "  var t=ev.target&&ev.target.closest?ev.target.closest('[data-otto-option]'):null;",
    "  if(!t)return;",
    "  var optId=String(t.getAttribute('data-otto-option')||'').trim();",
    "  if(!optId||optId.length>64)return;",
    "  ev.preventDefault();",
    "  var all=document.querySelectorAll('[data-otto-option]');",
    "  for(var i=0;i<all.length;i++){all[i].removeAttribute('data-otto-selected');}",
    "  t.setAttribute('data-otto-selected','true');",
    "  post({type:'otto:artifact-choice',artifactId:ARTIFACT_ID,optionId:optId});",
    "},true);",
    "var bridge=Object.freeze({",
    "  choose:function(optionId){",
    "    var id=String(optionId||'').trim();",
    "    if(!id||id.length>64)return;",
    "    post({type:'otto:artifact-choice',artifactId:ARTIFACT_ID,optionId:id});",
    "  },",
    "  setAnnotations:function(list){",
    "    if(applyNotesList(list)){syncNotes();}",
    "  },",
    "  summarizeElement:summarizeEl",
    "});",
    "try{Object.defineProperty(window,'ottoArtifactBridge',{value:bridge,configurable:false,enumerable:false,writable:false});}catch(_){}",
    "function mountAnnotator(){",
    "  if(!document.body||document.getElementById('__otto_annot_bar'))return;",
    "  var st=document.createElement('style');",
    "  st.id='__otto_annot_style';",
    "  st.textContent='[data-otto-option]{cursor:pointer}[data-otto-selected=\"true\"]{outline:2px solid #2ea043!important;outline-offset:2px}';",
    "  (document.head||document.documentElement).appendChild(st);",
    "  var picking=false,pickedSel='page';",
    "  var bar=document.createElement('div');",
    "  bar.id='__otto_annot_bar';",
    "  bar.setAttribute('style','position:fixed;right:10px;bottom:10px;max-width:calc(100vw - 20px);z-index:2147483647;display:flex;flex-direction:column;gap:5px;padding:6px 8px;border-radius:8px;background:rgba(22,27,34,0.95);border:1px solid #30363d;color:#e6edf3;font:12px/1.35 system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,0.45)');",
    "  var row=document.createElement('div');",
    "  row.setAttribute('style','display:flex;flex-wrap:wrap;gap:6px;align-items:center');",
    "  var pickBtn=document.createElement('button');",
    "  pickBtn.type='button';",
    "  pickBtn.setAttribute('aria-pressed','false');",
    "  pickBtn.setAttribute('style','padding:4px 8px;border-radius:5px;border:1px solid #3d444d;background:#21262d;color:#e6edf3;cursor:pointer;font:inherit');",
    "  var input=document.createElement('input');",
    "  input.type='text';",
    "  input.maxLength=300;",
    "  input.placeholder=UI.placeholder;",
    "  input.setAttribute('style','display:none;flex:1 1 130px;min-width:110px;max-width:200px;padding:4px 6px;border-radius:5px;border:1px solid #3d444d;background:#0d1117;color:#e6edf3;font:inherit');",
    "  var addBtn=document.createElement('button');",
    "  addBtn.type='button';",
    "  addBtn.textContent=UI.add;",
    "  addBtn.setAttribute('style','display:none;padding:4px 8px;border-radius:5px;border:1px solid #238636;background:#238636;color:#fff;cursor:pointer;font:inherit');",
    "  var warnEl=document.createElement('div');",
    "  warnEl.setAttribute('style','display:none;color:#f5b455;font-size:11px');",
    "  var chipsEl=document.createElement('div');",
    "  chipsEl.setAttribute('style','display:none;flex-wrap:wrap;gap:4px;max-height:76px;overflow-y:auto');",
    "  function updatePickLabel(){",
    "    pickBtn.setAttribute('aria-pressed',picking?'true':'false');",
    "    pickBtn.textContent=picking?(UI.targetPrefix+pickedSel+(notes.length?' ('+notes.length+')':'')):(UI.annotate+(notes.length?' ('+notes.length+')':''));",
    "  }",
    "  function renderChips(){",
    "    chipsEl.textContent='';",
    "    if(!picking||notes.length===0){chipsEl.style.display='none';updatePickLabel();return;}",
    "    chipsEl.style.display='flex';",
    "    for(var i=0;i<notes.length;i++){",
    "      (function(idx){",
    "        var chip=document.createElement('span');",
    "        chip.setAttribute('style','display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border-radius:4px;background:#1c2329;border:1px solid #30363d;font-size:11px;max-width:220px');",
    "        var txt=document.createElement('span');",
    "        txt.setAttribute('style','overflow:hidden;text-overflow:ellipsis;white-space:nowrap');",
    "        txt.textContent='['+notes[idx].selectorSummary+'] '+notes[idx].comment;",
    "        var del=document.createElement('button');",
    "        del.type='button';",
    "        del.textContent='×';",
    "        del.setAttribute('aria-label',UI.remove);",
    "        del.setAttribute('style','border:none;background:none;color:#8b949e;cursor:pointer;padding:0 2px;font:inherit');",
    "        del.addEventListener('click',function(ev){ev.stopPropagation();notes.splice(idx,1);warnEl.style.display='none';syncNotes();renderChips();});",
    "        chip.appendChild(txt);chip.appendChild(del);chipsEl.appendChild(chip);",
    "      })(i);",
    "    }",
    "    updatePickLabel();",
    "  }",
    "  renderChipsFn=renderChips;",
    "  function setPicking(next){",
    "    picking=next;",
    "    input.style.display=picking?'inline-block':'none';",
    "    addBtn.style.display=picking?'inline-block':'none';",
    "    if(!picking)warnEl.style.display='none';",
    "    renderChips();",
    "  }",
    "  function commitNote(){",
    "    var c=String(input.value||'').replace(/[\\r\\n\\t]+/g,' ').trim().slice(0,300);",
    "    if(!c)return;",
    "    if(notes.length>=MAX_NOTES_COUNT){warnEl.textContent=UI.limitReached;warnEl.style.display='block';return;}",
    "    var next=notes.concat([{selectorSummary:pickedSel,comment:c}]);",
    "    if(notesBlockBytes(next)<=MAX_NOTES_BYTES){",
    "      notes=next;input.value='';warnEl.style.display='none';syncNotes();renderChips();",
    "    }else{",
    "      warnEl.textContent=UI.limitReached;warnEl.style.display='block';",
    "    }",
    "  }",
    "  pickBtn.addEventListener('click',function(e){e.stopPropagation();setPicking(!picking);});",
    "  document.addEventListener('keydown',function(e){if(e.key==='Escape'&&picking){setPicking(false);pickBtn.focus();}});",
    "  input.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();commitNote();}});",
    "  document.addEventListener('click',function(e){",
    "    if(!picking)return;",
    "    if(bar.contains(e.target))return;",
    "    if(e.target&&e.target.closest&&e.target.closest('[data-otto-option]'))return;",
    "    e.preventDefault();e.stopPropagation();",
    "    pickedSel=summarizeEl(e.target);",
    "    updatePickLabel();",
    "    input.focus();",
    "  },true);",
    "  addBtn.addEventListener('click',function(e){e.stopPropagation();commitNote();});",
    "  row.appendChild(pickBtn);row.appendChild(input);row.appendChild(addBtn);",
    "  bar.appendChild(row);bar.appendChild(warnEl);bar.appendChild(chipsEl);",
    "  document.body.appendChild(bar);",
    "  updatePickLabel();",
    "}",
    "if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',mountAnnotator,{once:true});}else{mountAnnotator();}",
    "})();",
    "</script>",
  ].join("");
}

/**
 * Dynamically rewrites `./assets/<relKey>` placeholders in stored HTML to absolute signed
 * `/artifact-asset/<artifactId>/<relKey>?exp=...&sig=...` URLs and injects the frozen decision
 * bridge when `kind === "html_decision"`.
 */
export async function renderSandboxedArtifactFrameHtml(args: {
  html: string;
  kind: ArtifactHtmlKind;
  artifactId: string;
  origin: string;
  exp: number;
  signingSecret: string;
  /** Stored relKeys for this artifact (<= 6). When supplied, only stored keys are signed (blocks HMAC CPU DoS). */
  allowedRelKeys?: Iterable<string>;
  locale?: "zh" | "en";
}): Promise<string> {
  // Defense-in-depth (SF-6): strip `<meta http-equiv="refresh">` via HTML5-aware scanner (handles
  // quoted `>`, numeric entities, comments, and `<script/>`).
  const firstScan = scanHtml5Document(args.html);
  const sanitized = firstScan.sanitized;

  const allowedSet = args.allowedRelKeys ? new Set(args.allowedRelKeys) : null;
  // Review SF-6: allow `>` trailing delimiter for unquoted `<img src=./assets/shot-1.png>`, and
  // exclude `?` so `./assets/shot-1.png?v=1` does not produce a malformed `?exp=...&sig=...?v=1`.
  const placeholderRe = /(^|[\s"'=(])\.\/assets\/([a-z0-9][a-z0-9_-]{0,47}\.(?:png|webp|jpg))(?=$|[\s"'&)#>])/g;
  const matches = new Set<string>();
  for (const m of sanitized.matchAll(placeholderRe)) {
    const relKey = m[2];
    if (!relKey || !ARTIFACT_REL_KEY_RE.test(relKey)) continue;
    if (allowedSet && !allowedSet.has(relKey)) continue;
    if (!allowedSet && matches.size >= 6) break;
    matches.add(relKey);
  }
  const signedMap = new Map<string, string>();
  if (matches.size > 0) {
    const hmacKey = await importHmacKey(args.signingSecret, ["sign"]);
    for (const relKey of matches) {
      const sig = await hmacSignHexWithKey(hmacKey, assetSignPayload(args.artifactId, relKey, args.exp));
      signedMap.set(
        relKey,
        `${args.origin}/artifact-asset/${encodeURIComponent(args.artifactId)}/${encodeURIComponent(relKey)}?exp=${args.exp}&sig=${sig}`,
      );
    }
  }

  let rendered = sanitized.replace(placeholderRe, (full, lead: string, relKey: string) => {
    const signedUrl = signedMap.get(relKey);
    return signedUrl ? `${lead}${signedUrl}` : full;
  });

  // Review S3 + SF-6: Inject default dark canvas stylesheet at true HTML5 `<head>` / `<!doctype>`
  // offset (never inside inline `<script>` literals) and bridge before true last `</body>` (never inside comments).
  const postScan = scanHtml5Document(rendered);
  const defaultCanvasStyle =
    `<style id="__otto_default_canvas">:root{color-scheme:dark;color:#e6edf3;background:#0d1117;font-family:system-ui,-apple-system,sans-serif}a{color:#58a6ff}body{margin:12px}</style>`;
  const styleInsertAt =
    postScan.headOpenEndOffset !== -1
      ? postScan.headOpenEndOffset
      : postScan.doctypeEndOffset !== -1
        ? postScan.doctypeEndOffset
        : 0;
  rendered = `${rendered.slice(0, styleInsertAt)}${defaultCanvasStyle}${rendered.slice(styleInsertAt)}`;

  if (args.kind === "html_decision") {
    const bridge = buildFrozenDecisionBridgeScript({
      artifactId: args.artifactId,
      targetOrigin: args.origin,
      ...(args.locale ? { locale: args.locale } : {}),
    });
    const lastBodyClose =
      postScan.lastBodyCloseStartOffset !== -1
        ? postScan.lastBodyCloseStartOffset + (postScan.lastBodyCloseStartOffset >= styleInsertAt ? defaultCanvasStyle.length : 0)
        : -1;
    if (lastBodyClose !== -1) {
      rendered = `${rendered.slice(0, lastBodyClose)}${bridge}${rendered.slice(lastBodyClose)}`;
    } else {
      rendered = `${rendered}\n${bridge}`;
    }
  }
  return rendered;
}

export interface ValidatedArtifactAnnotationNote {
  selectorSummary: string;
  comment: string;
}

export function validateParentArtifactMessage(args: {
  data: unknown;
  expectedArtifactId: string;
  allowedOptionIds?: ReadonlySet<string>;
}):
  | { kind: "choice"; artifactId: string; optionId: string }
  | { kind: "annotations"; artifactId: string; notes: ValidatedArtifactAnnotationNote[]; formattedBlock: string }
  | null {
  const raw = args.data;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.artifactId !== args.expectedArtifactId || !ARTIFACT_ID_RE.test(String(obj.artifactId))) {
    return null;
  }
  if (obj.type === "otto:artifact-choice") {
    const optionId = typeof obj.optionId === "string" ? obj.optionId.trim() : "";
    if (!ARTIFACT_OPTION_ID_RE.test(optionId)) return null;
    if (args.allowedOptionIds && !args.allowedOptionIds.has(optionId)) return null;
    return { kind: "choice", artifactId: args.expectedArtifactId, optionId };
  }
  if (obj.type === "otto:artifact-annotations") {
    if (!Array.isArray(obj.notes) || obj.notes.length > 12) return null;
    const notes: ValidatedArtifactAnnotationNote[] = [];
    for (const item of obj.notes) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const rec = item as Record<string, unknown>;
      if (typeof rec.selectorSummary !== "string" || typeof rec.comment !== "string") return null;
      const selectorSummary = rec.selectorSummary.replace(/[\r\n\t]+/g, " ").trim().slice(0, 80);
      const comment = rec.comment.replace(/[\r\n\t]+/g, " ").trim().slice(0, 500);
      if (!selectorSummary || !comment) continue;
      notes.push({ selectorSummary, comment });
    }
    const formattedLines = notes.map((n) => `- [${n.selectorSummary}] ${n.comment}`);
    const formattedBlock = formattedLines.join("\n");
    if (enc.encode(formattedBlock).byteLength > ARTIFACT_ANNOTATIONS_MAX_BYTES) {
      return null;
    }
    return {
      kind: "annotations",
      artifactId: args.expectedArtifactId,
      notes,
      formattedBlock,
    };
  }
  return null;
}
