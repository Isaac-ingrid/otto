import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  ARTIFACT_REL_KEY_RE,
  FeedbackManagementSchema as management,
  FeedbackSubmissionSchema as submission,
  type ServerKey,
} from "@isaac2ingrid/protocol";

import {
  buildShareNotFoundResponse,
  buildSharedAssetHeaders,
  COMMON_PUBLIC_SHARE_HEADERS as headers,
} from "./artifact-share-render.ts";
import { SHARE_TTL_MS } from "./artifact-share-scan.ts";
import { parseSnapshot } from "./artifact-shares.ts";
import { readJson } from "./http-json.ts";
import type { Ledger } from "./ledger.ts";
import { sealSecret, openSecret } from "./secretbox.ts";
import { frozenAsset } from "./share-raster.ts";
import { WorkspaceError } from "./workspace.ts";

export function feedbackPath(request: Request) {
  const path = new URL(request.url).pathname;
  const match = /^\/f\/(fb1_[\w-]{43})(?:\/(feedback)|\/assets\/([\w.-]+))?$/.exec(path);
  if (!match || request.method !== (match[2] ? "POST" : "GET") || (match[3] && !ARTIFACT_REL_KEY_RE.test(match[3])))
    return null;
  return { token: match[1]!, submit: !!match[2], key: match[3] };
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
type Link = {
  linkId: string;
  shareId: string;
  artifactId: string;
  snapshotSha256: string;
  passwordHash: string | null;
  expiresAt: number;
  revokedAt: number | null;
  tokenEnc: string;
};
type Item = {
  itemId: string;
  linkId: string;
  note: string;
  nickname: string | null;
  markJson: string | null;
  publicSummary: string | null;
  reviewStatus: string;
  visibility: string;
  repairStatus: string;
  mergedInto: string | null;
};

async function passwordHash(password: string, salt: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: enc.encode(salt), hash: "SHA-256", iterations: 100000 },
    key,
    256,
  );
  return Buffer.from(bits).toString("hex");
}

export async function manageFeedback(ledger: Ledger, keys: ServerKey[], origin: string, body: unknown) {
  const parsed = management.safeParse(body);
  const invalid = new WorkspaceError("invalid_feedback", 400);
  if (!parsed.success) throw invalid;
  const input = parsed.data;
  const { shareId } = input;
  const share = ledger.artifactShares.getById(shareId);
  if (!share) throw invalid;
  const sql = ledger.evidenceSql;
  const now = Date.now();
  if (input.action === "create") {
    if (!keys[0] || share.revokedAt !== null || share.expiresAt <= now) throw invalid;
    const token = "fb1_" + randomBytes(32).toString("base64url");
    const sealed = await sealSecret(keys[0], token);
    const linkId = crypto.randomUUID();
    const password = input.password ? await passwordHash(input.password, linkId) : null;
    const expiry = Math.min(now + SHARE_TTL_MS[input.ttl], share.expiresAt);
    const current = ledger.artifactShares.getById(shareId);
    if (
      current?.revokedAt !== null ||
      expiry <= Date.now() ||
      sql`SELECT 1 FROM sh_artifact_feedback_link WHERE shareId=${shareId} LIMIT 1 OFFSET 49`.length
    )
      throw invalid;
    sql`INSERT INTO sh_artifact_feedback_link
        (linkId,shareId,artifactId,snapshotSha256,tokenSha256,tokenEnc,passwordHash,createdAt,expiresAt)
        VALUES(${linkId},${shareId},${share.artifactId},${hash(share.frozenSnapshotJson)},${hash(token)},${sealed},${password},${now},${expiry})`;
  }
  if (input.action === "revoke")
    sql`UPDATE sh_artifact_feedback_link SET revokedAt=${now}
    WHERE linkId=${input.linkId} AND shareId=${shareId} AND revokedAt IS NULL`;
  if (input.action === "edit")
    ledger.tx(() => {
      const item = sql<Item>`SELECT i.* FROM sh_artifact_feedback_item i JOIN sh_artifact_feedback_link l USING(linkId)
      WHERE shareId=${shareId} AND itemId=${input.itemId}`[0];
      if (!item) throw invalid;
      const summary = input.publicSummary === undefined ? item.publicSummary : input.publicSummary;
      if (input.merge?.length && (!summary || input.visibility !== "published")) throw invalid;
      for (const other of input.merge ?? []) {
        if (
          other === item.itemId ||
          !sql`SELECT 1 FROM sh_artifact_feedback_item WHERE itemId=${other} AND linkId=${item.linkId}`.length
        )
          throw invalid;
        sql`UPDATE sh_artifact_feedback_item SET visibility='withdrawn',mergedInto=${item.itemId} WHERE itemId=${other}`;
      }
      sql`UPDATE sh_artifact_feedback_item SET reviewStatus=${input.reviewStatus ?? item.reviewStatus},
        repairStatus=${input.repairStatus ?? item.repairStatus},visibility=${input.visibility ?? item.visibility},
        publicSummary=${summary},mergedInto=${input.visibility === "published" ? null : item.mergedInto} WHERE itemId=${input.itemId}`;
    });
  const links = sql<Link>`SELECT * FROM sh_artifact_feedback_link WHERE shareId=${shareId} ORDER BY createdAt DESC`;
  return {
    links: await Promise.all(
      links.map(async (link) => {
        const { linkId, expiresAt, revokedAt } = link;
        const active = revokedAt === null && expiresAt > now && share.revokedAt === null && share.expiresAt > now;
        const token = active ? (await openSecret(keys, link.tokenEnc))?.text : null;
        const items = sql<Item>`SELECT * FROM sh_artifact_feedback_item WHERE linkId=${linkId} ORDER BY createdAt DESC`;
        return {
          linkId,
          expiresAt,
          revokedAt,
          url: token ? origin + "/f/" + token : null,
          protected: !!link.passwordHash,
          items: items.map((i) => ({ ...i, identity: "unverified" })),
        };
      }),
    ),
  };
}

// The document contains only Otto assets. Even a scripted HTML report is shown as inert text.
function page(status: number) {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Otto</title><link rel="stylesheet" href="/feedback.css">
    <main><small>OTTO</small><section></section><p role="status"></p></main>
    <script type="module" src="/feedback.js"></script></html>`,
    {
      status,
      headers: {
        ...headers,
        "content-type": "text/html;charset=utf-8",
        "content-security-policy":
          "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      },
    },
  );
}

// Serialize password verification per link. A burst across the page, image
// and submission endpoints must observe earlier failures before starting PBKDF2.
const checking = new Map<string,Promise<void>>();
async function checkPassword(ledger:Ledger,linkId:string,expected:string,supplied:string|null) {
  const sql = ledger.evidenceSql;
  const previous = checking.get(linkId);
  let release!: () => void;
  const current = new Promise<void>(resolve => { release=resolve; });
  checking.set(linkId,current);
  try {
    if (previous) await previous;
    const bucket = "feedback:" + linkId;
    const now = Date.now();
    if (sql`SELECT 1 FROM sh_auth_limit WHERE bucket=${bucket} AND blockedUntil>${now}`.length)
      return 429;
    const failed = () => {
      const ts = Date.now();
      sql`INSERT INTO sh_auth_limit(bucket,windowStart,attempts,failures,blockedUntil,expiresAt)
        VALUES(${bucket},${ts},0,1,0,${ts+120000})
        ON CONFLICT(bucket) DO UPDATE SET
          failures=CASE WHEN windowStart<=${ts-60000} THEN 1 ELSE failures+1 END,
          windowStart=CASE WHEN windowStart<=${ts-60000} THEN ${ts} ELSE windowStart END,
          blockedUntil=CASE WHEN failures>=4 AND windowStart>${ts-60000} THEN ${ts+60000} ELSE blockedUntil END,
          expiresAt=excluded.expiresAt`;
      return 401 as const;
    };
    if (supplied && supplied.length > 1600) return failed();
    if (!supplied) return 401;
    let password;
    try {
      password = decodeURIComponent(supplied);
    } catch {
      return failed();
    }
    if (!timingSafeEqual(Buffer.from(await passwordHash(password, linkId)), Buffer.from(expected)))
      return failed();
    return 200;
  } finally {
    release();
    if (checking.get(linkId)===current) checking.delete(linkId);
  }
}

// UUIDv8 derived from the link namespace and client key. Keep the original
// immutable submitted fields on the item itself, independent of moderation.
function feedbackItemId(linkId:string, requestId:string) {
  const h = hash(JSON.stringify([linkId,requestId]));
  return [h.slice(0,8),h.slice(8,12),"8"+h.slice(13,16),"8"+h.slice(17,20),h.slice(20,32)].join("-");
}

export async function publicFeedback(ledger: Ledger, request: Request) {
  const path = feedbackPath(request);
  if (!path) return buildShareNotFoundResponse();
  const sql = ledger.evidenceSql;
  const url = new URL(request.url);
  const deny = (status: number) => new Response(null, { status, headers });
  let data: ReturnType<typeof submission.parse> | undefined;
  if (path.submit) {
    if (
      request.headers.get("origin") !== url.origin ||
      request.headers.get("content-type")?.split(";")[0] !== "application/json"
    )
      return deny(403);
    try {
      data = submission.parse(await readJson(request, 12288));
    } catch {
      return deny(400);
    }
  }
  const active = () =>
    sql<Link>`SELECT * FROM sh_artifact_feedback_link WHERE tokenSha256=${hash(path.token)}
    AND revokedAt IS NULL AND expiresAt>${Date.now()}`[0];
  const link = active();
  const asJson = request.headers.get("accept") === "application/json";
  const unavailable = () => !asJson && !path.submit && !path.key && request.headers.get("accept")?.includes("text/html")
    ? page(404) : buildShareNotFoundResponse();
  if (!link) return unavailable();
  if (link.passwordHash) {
    const supplied = request.headers.get("x-feedback-password");
    const result = await checkPassword(ledger,link.linkId,link.passwordHash,supplied);
    if (result !== 200) return result===401 && !supplied && !path.key && !path.submit && !asJson
      ? page(401) : deny(result);
    if (!active()) return unavailable();
  }
  const share = ledger.artifactShares.getById(link.shareId);
  const snapshot = share && parseSnapshot(share.frozenSnapshotJson);
  if (
    !share ||
    !snapshot ||
    share.revokedAt !== null ||
    share.expiresAt <= Date.now() ||
    share.artifactId !== link.artifactId ||
    snapshot.artifactId !== link.artifactId ||
    hash(share.frozenSnapshotJson) !== link.snapshotSha256
  )
    return unavailable();
  if (path.key) {
    const asset = frozenAsset(ledger, share, snapshot, path.key);
    return asset
      ? new Response(new Uint8Array(asset.bytes), { headers: buildSharedAssetHeaders(asset.mimeType) })
      : buildShareNotFoundResponse();
  }
  const { linkId } = link;
  if (data) {
    const { mark, note, nickname, requestId } = data;
    const itemId = requestId ? feedbackItemId(linkId, requestId) : crypto.randomUUID();
    const markJson = mark ? JSON.stringify(mark) : null;
    if (requestId) {
      const prior = sql<Item>`SELECT * FROM sh_artifact_feedback_item WHERE itemId=${itemId} AND linkId=${linkId}`[0];
      if (prior) return deny(prior.note === note && prior.nickname === (nickname || null) &&
        prior.markJson === markJson ? 201 : 409);
    }
    if (
      mark &&
      (!snapshot.assets.some((a) => a.relKey === mark.relKey && a.sha256 === mark.assetSha256) ||
        !frozenAsset(ledger, share, snapshot, mark.relKey))
    )
      return deny(400);
    return ledger.tx(() => {
      if (
        sql`SELECT 1 FROM sh_artifact_feedback_item WHERE linkId=${linkId} LIMIT 1 OFFSET 99`.length ||
        sql`SELECT 1 FROM sh_artifact_feedback_item JOIN sh_artifact_feedback_link USING(linkId)
            WHERE shareId=${link.shareId} LIMIT 1 OFFSET 499`.length ||
        sql`SELECT 1 FROM sh_artifact_feedback_item LIMIT 1 OFFSET 9999`.length
      )
        return deny(429);
      sql`INSERT INTO sh_artifact_feedback_item(itemId,linkId,note,nickname,markJson,createdAt)
          VALUES(${itemId},${linkId},${note},${nickname || null},${markJson},${Date.now()})`;
      return deny(201);
    });
  }
  if (!asJson) return page(200);
  const items = sql<{
    note: string;
    markJson: string | null;
    resolved: number;
  }>`SELECT COALESCE(publicSummary,note) AS note,
    markJson,repairStatus='resolved' AS resolved FROM sh_artifact_feedback_item
    WHERE linkId=${linkId} AND visibility='published' ORDER BY createdAt`;
  return Response.json(
    {
      title: snapshot.title,
      content: snapshot.content,
      assets: snapshot.assets,
      items: items.map((i) => ({
        note: i.note,
        resolved: !!i.resolved,
        mark: i.markJson ? JSON.parse(i.markJson) : null,
      })),
    },
    { headers },
  );
}
