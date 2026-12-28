// Canonical source: shared/review.js. Copy verbatim to ui/review.js for static serving.
// Shared by browser preflight and Steward admission. Only a complete single-file
// patch can supply coordinates. A quote begins at the target and never crosses hunks.
export function reviewLines(diff, path, workerId) {
  const files = diff?.files?.filter(f => f.path === path);
  const f = files?.[0];
  const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!f || files.length !== 1 || f.binary !== false || f.status === 'D' ||
      (f.status === 'R') !== Boolean(f.oldPath) || f.patchDigestVersion !== 1 ||
      !/^[a-f0-9]{64}$/.test(f.patchDigest) || !sha.test(diff.base) ||
      (diff.head !== undefined && !sha.test(diff.head)) || diff.filesTruncated !== false ||
      diff.patchTruncated !== false || !diff.patch?.startsWith('diff --git ') ||
      diff.patch.includes('\ndiff --git ') || /[\0\uFFFD]/.test(diff.patch)) return [];
  const { lines } = parseDiffLines(diff.patch, Infinity);
  const result = [];
  let hunkHeader = '', old = 0, next = 0;
  for (const [i, row] of lines.entries()) {
    if (row.kind === 'hunk') {
      if (old || next) return [];
      hunkHeader = row.text;
      const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(hunkHeader);
      old = Number(match[1] ?? 1);
      next = Number(match[2] ?? 1);
      continue;
    }
    if (row.kind === 'meta') continue;
    if (row.oldLine != null) old--;
    if (row.newLine != null) next--;
    if (old < 0 || next < 0 || !/^[ +-]/.test(row.text)) return [];
    if (hunkHeader.length > 1024 || row.text.length > 2048) continue;
    const quotedLines = [row.text];
    for (let j = i + 1; j <= i + 2; j++) {
      const r = lines[j];
      if (!r || r.kind === 'meta' || r.kind === 'hunk' || r.text.length > 2048) break;
      quotedLines.push(r.text);
    }
    for (const side of ['old', 'new']) {
      const line = side === 'old' ? row.oldLine : row.newLine;
      if (line > 0) result.push({ workerId, path, oldPath: f.oldPath, baseSha: diff.base, headSha: diff.head,
        patchDigest: f.patchDigest, patchDigestVersion: 1, side, line, hunkHeader, quotedLines });
    }
  }
  return old || next ? [] : result;
}

export function checkReviewAnchor(anchor, live) {
  const candidates = live.filter(a => a.workerId === anchor.workerId && a.path === anchor.path &&
    a.oldPath === anchor.oldPath && a.baseSha === anchor.baseSha && a.headSha === anchor.headSha &&
    a.side === anchor.side && a.patchDigestVersion === anchor.patchDigestVersion);
  const exact = candidates.find(a => a.line === anchor.line && a.patchDigest === anchor.patchDigest &&
    a.hunkHeader === anchor.hunkHeader && JSON.stringify(a.quotedLines) === JSON.stringify(anchor.quotedLines));
  if (exact) return { status: 'current', anchor };
  // Never use proximity or the original line number to disambiguate repeated code.
  const matches = candidates.filter(a => anchor.quotedLines.length > 0 &&
    anchor.quotedLines.every((text, i) => a.quotedLines[i] === text));
  const moved = matches[0];
  const suffix = header => header.slice(header.indexOf('@@', 2) + 2);
  if (matches.length !== 1 || moved.line === anchor.line || moved.patchDigest === anchor.patchDigest ||
      anchor.quotedLines.some(line => line.includes('[redacted]')) ||
      suffix(moved.hunkHeader) !== suffix(anchor.hunkHeader)) return { status: 'stale' };
  return { status: 'moved', anchor: { ...moved, comment: anchor.comment } };
}

/** Parses unified diff text into plain line descriptors for safe DOM rendering without HTML sinks. */
export function parseDiffLines(patch, maxLines = 1200) {
  const text = String(patch ?? '').replace(/\n$/, '');
  if (!text) return { lines: [], pairs: [], truncated: false, totalLines: 0 };
  const rawLines = text.split('\n');
  const lines = [];
  let oldCursor = 0;
  let newCursor = 0;
  let inHunk = false;
  const limit = Math.min(rawLines.length, maxLines);
  for (let i = 0; i < limit; i++) {
    const line = rawLines[i];
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      lines.push({ kind: 'meta', text: line, oldLine: null, newLine: null });
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldCursor = Number(hunk[1]);
      newCursor = Number(hunk[2]);
      inHunk = true;
      lines.push({ kind: 'hunk', text: line, oldLine: null, newLine: null });
    } else if (!inHunk || line.startsWith('\\')) {
      lines.push({ kind: 'meta', text: line, oldLine: null, newLine: null });
    } else if (line.startsWith('+')) {
      lines.push({ kind: 'add', text: line, oldLine: null, newLine: newCursor++ });
    } else if (line.startsWith('-')) {
      lines.push({ kind: 'del', text: line, oldLine: oldCursor++, newLine: null });
    } else {
      lines.push({ kind: 'context', text: line, oldLine: oldCursor++, newLine: newCursor++ });
    }
  }
  // A run ends at the first context, file, metadata or hunk boundary.
  const pairs = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (line.kind !== 'del' && line.kind !== 'add') {
      pairs.push(line.kind === 'context' ? { left: line, right: line } : { header: line });
      i++;
      continue;
    }
    const removed = [], added = [];
    while (lines[i]?.kind === 'del') removed.push(lines[i++]);
    while (lines[i]?.kind === 'add') added.push(lines[i++]);
    for (let n = 0; n < Math.max(removed.length, added.length); n++) {
      pairs.push({ left: removed[n] ?? null, right: added[n] ?? null });
    }
  }
  return { lines, pairs, truncated: rawLines.length > maxLines, totalLines: rawLines.length };
}
