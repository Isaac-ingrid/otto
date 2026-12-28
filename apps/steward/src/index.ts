import { getAgentByName, routeAgentRequest } from "agents";
import { parseToken } from "@isaac2ingrid/protocol";
import { extractBearerToken, isWellFormedApiToken } from "./api-tokens.ts";
import { isKnownApiV1Path, matchApiV1Route } from "./api-v1-routes.ts";
import { feedbackPath } from "./external-feedback.ts";
import { buildShareNotFoundResponse, parsePublicSharePath } from "./artifact-share-render.ts";
import { GENERIC_WEBHOOK_MAX_BYTES, externalRoute, parseInboundWebhookPath, readBoundedBytes } from "./inbound-adapters.ts";
import { bearer, resolveServerKeys } from "./auth.ts";
import { AVATAR_PATH, LOGO_PATH } from "./brand.ts";
import { ownerAuthorized } from "./deployment-auth.ts";
import { MAX_BODY_BYTES } from "./http-json.ts";
import { LOGIN_SCRIPT_PATH, loginPage } from "./login-page.ts";
import { readJsonObject, Steward } from "./steward.ts";
import { parseSessionCookie } from "./web.ts";

export { Steward };

const AUTH_BODY_LIMIT = 8 * 1024;
const AUTH_ROUTES = new Set(["/auth/password", "/webauthn/login/options", "/webauthn/login/verify"]);

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function rateLimited(retryAfterSec = 60): Response {
  return new Response(JSON.stringify({ error: "rate_limited" }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(retryAfterSec), "cache-control": "no-store" },
  });
}

function requestTooLarge(request: Request): boolean {
  const length = Number(request.headers.get("content-length"));
  return Number.isFinite(length) && length > AUTH_BODY_LIMIT;
}

function sameOrigin(request: Request, url: URL): boolean {
  return request.headers.get("origin") === url.origin;
}

function sessionCookie(request: Request): string | null {
  return (request.headers.get("cookie") ?? "")
    .split(/;\s*/)
    .find((part) => part.startsWith("otto_session="))
    ?.slice("otto_session=".length) ?? null;
}

function wellFormedSessionCookie(value: string | null): boolean {
  return value !== null && /^ws1\.[0-9a-f]{64}\.[0-9a-f]{64}$/.test(value);
}

async function workspaceShell(env: Env, url: URL): Promise<Response> {
  const page = await env.ASSETS.fetch(new Request(new URL("/workspace", url.origin)));
  if (!page.ok) return new Response("workspace unavailable", { status: 503, headers: { "cache-control": "no-store" } });
  const socket = `${url.protocol === "https:" ? "wss" : "ws"}://${url.host}`;
  return new Response(page.body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data:",
        "media-src 'self'",
        "manifest-src 'self'",
        `connect-src 'self' ${socket}`,
        "frame-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

async function serveAppAsset(env: Env, request: Request, url: URL): Promise<Response> {
  const name = url.pathname === "/app/push-sw.js" ? "push-sw.js" :
    url.pathname === "/app/manifest.webmanifest" ? "manifest.webmanifest" :
      url.pathname.slice("/app/assets/".length);
  if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) return new Response("not found", { status: 404 });
  const asset = await env.ASSETS.fetch(new Request(new URL(`/${name}`, url.origin), request));
  const headers = new Headers(asset.headers);
  headers.set("cache-control", name === "push-sw.js" ? "no-store" : "private, max-age=0, must-revalidate");
  headers.set("x-content-type-options", "nosniff");
  if (name === "push-sw.js") {
    headers.set("content-type", "text/javascript; charset=utf-8");
    headers.set("service-worker-allowed", "/app/");
  }
  if (name === "manifest.webmanifest") headers.set("content-type", "application/manifest+json");
  return new Response(asset.body, { status: asset.status, headers });
}

async function edgeAuthBudget(env: Env, scope: string, ip: string): Promise<boolean> {
  if (!env.LOGIN_RATE_LIMITER) return true;
  try {
    return (await env.LOGIN_RATE_LIMITER.limit({ key: `${scope}:${ip}` })).success;
  } catch {
    return false;
  }
}

async function edgeWebhookBudget(env: Env, ip: string): Promise<boolean> {
  if (!env.WEBHOOK_RATE_LIMITER) return true;
  try {
    return (await env.WEBHOOK_RATE_LIMITER.limit({ key: `inbound_webhook:${ip}` })).success;
  } catch {
    return false;
  }
}

async function edgePreviewBudget(env: Env, ip: string): Promise<boolean> {
  if (!env.WEBHOOK_RATE_LIMITER) return true;
  try {
    return (await env.WEBHOOK_RATE_LIMITER.limit({ key: `artifact_preview:${ip}` })).success;
  } catch {
    return false;
  }
}

async function edgeShareAssetBudget(env: Env, ip: string, scope="share-asset"): Promise<boolean> {
  if (!env.WEBHOOK_RATE_LIMITER) return true;
  try {
    return (await env.WEBHOOK_RATE_LIMITER.limit({ key: `${scope}:${ip}` })).success;
  } catch {
    return false;
  }
}

/** Review S9: `/api/v1/*` uses WEBHOOK_RATE_LIMITER (120/60s) so 15s polling + status queries work;
 *  brute-force invalid tokens remain strictly capped at 10/60s per IP inside the DO. */
async function edgeApiV1Budget(env: Env, ip: string): Promise<boolean> {
  if (!env.WEBHOOK_RATE_LIMITER) return true;
  try {
    return (await env.WEBHOOK_RATE_LIMITER.limit({ key: `api_v1:${ip}` })).success;
  } catch {
    return false;
  }
}

async function routeOwnerSocket(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response("not found", { status: 404 });
  }
  const role = url.searchParams.get("role");
  const rawCookie = sessionCookie(request);
  const token = bearer(request);
  if (role === "web" && !wellFormedSessionCookie(rawCookie)) return new Response("unauthorized", { status: 401 });
  if (role !== "web" && !token) return new Response("unauthorized", { status: 401 });

  // Explicit-key deployments keep the stateless pre-check. A generated-key deployment cannot
  // expose its key here, so the Durable Object verifies the credential in onConnect.
  if (env.SERVER_KEY) {
    if (role === "web") {
      const keys = [env.SERVER_KEY, env.SERVER_KEY_PREVIOUS].filter((key): key is string => !!key);
      if (!(await parseSessionCookie(keys, rawCookie))) return new Response("unauthorized", { status: 401 });
    } else if (!(await parseToken(await resolveServerKeys(env), token))) {
      return new Response("unauthorized", { status: 401 });
    }
  }

  return (await routeAgentRequest(new Request(url, request), env)) ?? new Response("not found", { status: 404 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if ((request.method === "GET" || request.method === "HEAD") &&
        (url.pathname === LOGO_PATH || url.pathname === AVATAR_PATH || url.pathname === "/i18n.js" || url.pathname === "/dom.js" || url.pathname === "/feedback.js" || url.pathname === "/feedback.css" || url.pathname === LOGIN_SCRIPT_PATH)) {
      const asset = await env.ASSETS.fetch(request);
      const headers = new Headers(asset.headers);
      headers.set("cache-control", "public, max-age=0, must-revalidate");
      headers.set("x-content-type-options", "nosniff");
      return new Response(asset.body, { status: asset.status, headers });
    }

    if (url.pathname === "/") {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("not found", { status: 404 });
      // A recent-auth challenge must show the form even when an older valid session cookie is
      // present; otherwise /?reauth=1 would bounce straight back into the workspace forever.
      if (url.searchParams.get("reauth") !== "1" && wellFormedSessionCookie(sessionCookie(request))) {
        return new Response(null, { status: 303, headers: { location: "/app", "cache-control": "no-store" } });
      }
      return loginPage();
    }

    if (AUTH_ROUTES.has(url.pathname)) {
      if (request.method !== "POST") return new Response("not found", { status: 404 });
      if (!sameOrigin(request, url)) return json({ error: "forbidden" }, 403);
      if (requestTooLarge(request)) return json({ error: "too_large" }, 413);
      if (url.pathname === "/auth/password" || url.pathname === "/webauthn/login/verify") {
        if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return json({ error: "json_required" }, 415);
      }
      const scope = url.pathname === "/auth/password"
        ? "password"
        : url.pathname === "/webauthn/login/options" ? "passkey-options" : "passkey-verify";
      if (!(await edgeAuthBudget(env, scope, request.headers.get("CF-Connecting-IP") ?? "unknown"))) return rateLimited();
      const stub = await getAgentByName(env.Steward, "owner");
      return stub.fetch(request);
    }

    if (url.pathname === "/pair" && request.method === "POST") {
      if (requestTooLarge(request)) return json({ error: "too_large" }, 413);
      if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return json({ error: "json_required" }, 415);
      let body: unknown;
      try {
        body = await readJsonObject(request, AUTH_BODY_LIMIT);
      } catch {
        return json({ error: "bad_request" }, 400);
      }
      const { code, name } = (body ?? {}) as { code?: unknown; name?: unknown };
      if (typeof code !== "string" || typeof name !== "string") return json({ error: "bad_request" }, 400);
      const stub = await getAgentByName(env.Steward, "owner");
      const result = await stub.pair(code, name, request.headers.get("CF-Connecting-IP") ?? "unknown");
      if (result.ok) {
        const wsScheme = url.protocol === "https:" ? "wss:" : "ws:";
        return json({ deviceId: result.deviceId, token: result.token, wsUrl: `${wsScheme}//${url.host}/agents/steward/owner` });
      }
      if (result.reason === "rate_limited") return rateLimited(result.retryAfterSec);
      return json({ error: "invalid code" }, 400);
    }

    const inboundSource = request.method === "POST" ? parseInboundWebhookPath(url.pathname) : null;
    const external = request.method === "POST" && externalRoute(url.pathname);
    if (inboundSource || external) {
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      if (!(await edgeWebhookBudget(env, ip))) return rateLimited();
      const maxLen = external || inboundSource?.startsWith("generic:") ? GENERIC_WEBHOOK_MAX_BYTES : 256 * 1024;
      const lenHeader = request.headers.get("content-length");
      const declaredLen = lenHeader !== null ? Number(lenHeader) : NaN;
      if (Number.isFinite(declaredLen) && declaredLen > maxLen) return json({ error: "too_large" }, 413);
      // Enforce streaming byte bound at the edge even on chunked/missing Content-Length requests
      // so oversized payloads never wake or OOM the single owner DO.
      const bounded = await readBoundedBytes(request, maxLen);
      if (!bounded.ok) {
        return json({ error: bounded.error }, bounded.error === "too_large" ? 413 : 400);
      }
      const fwdHeaders = new Headers(request.headers);
      fwdHeaders.set("content-length", String(bounded.bytes.byteLength));
      const fwdBody = bounded.bytes.buffer.slice(
        bounded.bytes.byteOffset,
        bounded.bytes.byteOffset + bounded.bytes.byteLength,
      ) as ArrayBuffer;
      const stub = await getAgentByName(env.Steward, "owner");
      return stub.fetch(new Request(request.url, { method: "POST", headers: fwdHeaders, body: fwdBody }));
    }

    if (url.pathname.startsWith("/api/v1/")) {
      if (!matchApiV1Route(request.method, url.pathname)) {
        return isKnownApiV1Path(url.pathname)
          ? json({ error: "method_not_allowed" }, 405)
          : json({ error: "not_found" }, 404);
      }
      const isRootKey = ownerAuthorized(request, env);
      const token = isRootKey ? null : extractBearerToken(request);
      const isWellFormedToken = !isRootKey && isWellFormedApiToken(token);
      if (!isRootKey && !isWellFormedToken) {
        return json({ error: "unauthorized" }, 401);
      }
      if (isWellFormedToken) {
        const ip = request.headers.get("CF-Connecting-IP")?.trim() || "unknown";
        if (!(await edgeApiV1Budget(env, ip))) return rateLimited();
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        const contentLength = Number(request.headers.get("content-length"));
        if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
          return json({ error: "too_large" }, 413);
        }
      }
      const stub = await getAgentByName(env.Steward, "owner");
      return stub.fetch(request);
    }

    if (url.pathname.startsWith("/api/")) {
      const allowed =
        (url.pathname === "/api/messages" && (request.method === "POST" || request.method === "GET")) ||
        (url.pathname === "/api/actions" && (request.method === "POST")) ||
        (url.pathname === "/api/health-notice" && request.method === "POST") ||
        (url.pathname === "/api/pr-watches" && (request.method === "GET" || request.method === "POST")) ||
        (url.pathname === "/api/inbound-sources" && (request.method === "GET" || request.method === "POST")) ||
        (url.pathname === "/api/outbound-webhooks" && (request.method === "GET" || request.method === "POST")) ||
        (url.pathname === "/api/profiles" && (request.method === "GET" || request.method === "POST")) ||
        (url.pathname === "/api/recipes" && (request.method === "GET" || request.method === "POST")) ||
        (url.pathname === "/api/artifacts" && request.method === "GET") ||
        (url.pathname === "/api/pairing" && request.method === "POST") ||
        (url.pathname === "/api/login-link" && request.method === "POST");
      if (!allowed) return new Response("not found", { status: 404 });
      if (!ownerAuthorized(request, env)) return new Response("unauthorized", { status: 401 });
      const stub = await getAgentByName(env.Steward, "owner");
      return stub.fetch(request);
    }

    if (url.pathname.startsWith("/link/") && (request.method === "GET" || request.method === "POST")) {
      if (request.method === "POST") {
        const origin = request.headers.get("origin");
        if (origin !== null && origin !== url.origin) return json({ error: "forbidden" }, 403);
      }
      const stub = await getAgentByName(env.Steward, "owner");
      return stub.fetch(request);
    }

    if(url.pathname==="/media-upload" || url.pathname.startsWith("/media/")) {
      const upload=url.pathname==="/media-upload";
      if(request.method!==(upload?"POST":"GET")) return buildShareNotFoundResponse();
      if(upload && !await edgeAuthBudget(env,"media-upload",request.headers.get("CF-Connecting-IP")??"unknown")) return rateLimited();
      const headers=new Headers(request.headers);
      headers.delete("cookie");
      if(!upload) headers.delete("authorization");
      const stub=await getAgentByName(env.Steward,"owner");
      return stub.fetch(new Request(request,{headers}));
    }
    if (url.pathname.startsWith("/f/")) {
      const path=feedbackPath(request);
      if (!path) return buildShareNotFoundResponse();
      const ip=request.headers.get("CF-Connecting-IP") ?? "unknown";
      const allowed=path.key ? await edgeShareAssetBudget(env,ip,"feedback-asset")
        : await edgeAuthBudget(env,path.submit?"feedback-submit":"feedback-read",ip);
      if (!allowed) return rateLimited();
      const headers=new Headers(request.headers);
      headers.delete("cookie");
      headers.delete("authorization");
      const stub=await getAgentByName(env.Steward,"owner");
      return stub.fetch(new Request(request,{headers}));
    }
    // ADR-0019 Decision 3: Public read-only artifact share routes (`/s/:token` and `/s/:token/assets/:relKey`).
    // Malformed tokens get generic 404 at the edge without waking the DO. Main pages share
    // `LOGIN_RATE_LIMITER` (`share:<ip>`, 10/60s), while image assets use the existing
    // `WEBHOOK_RATE_LIMITER` (`share-asset:<ip>`, 120/60s) so 6-screenshot reports do not 429 on refresh.
    if (url.pathname === "/s" || url.pathname.startsWith("/s/")) {
      if (request.method !== "GET") return buildShareNotFoundResponse();
      const parsed = parsePublicSharePath(url.pathname);
      if (!parsed) return buildShareNotFoundResponse();
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      const allowed =
        parsed.kind === "asset"
          ? await edgeShareAssetBudget(env, ip)
          : await edgeAuthBudget(env, "share", ip);
      if (!allowed) return rateLimited();
      const blindHeaders = new Headers(request.headers);
      blindHeaders.delete("cookie");
      blindHeaders.delete("authorization");
      const stub = await getAgentByName(env.Steward, "owner");
      return stub.fetch(new Request(request.url, { method: "GET", headers: blindHeaders }));
    }

    // ADR-0017 Decision 3: Cookie-blind, network-sealed sandboxed artifact preview routes outside `/app/*`.
    if (url.pathname.startsWith("/artifact-frame/") || url.pathname.startsWith("/artifact-asset/")) {
      if (request.method !== "GET") return new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      if (!(await edgePreviewBudget(env, ip))) return rateLimited();
      const blindHeaders = new Headers(request.headers);
      blindHeaders.delete("cookie");
      blindHeaders.delete("authorization");
      const stub = await getAgentByName(env.Steward, "owner");
      return stub.fetch(new Request(request.url, { method: "GET", headers: blindHeaders }));
    }

    if (url.pathname === "/app/ws") {
      if (!wellFormedSessionCookie(sessionCookie(request))) return json({ error: "auth_required" }, 401);
      url.pathname = "/agents/steward/owner";
      url.searchParams.set("role", "web");
      return routeOwnerSocket(request, env, url);
    }

    if ((url.pathname === "/app" || url.pathname.startsWith("/app/")) && (request.method === "GET" || request.method === "POST" || request.method === "PATCH" || request.method === "PUT")) {
      const stub = await getAgentByName(env.Steward, "owner");
      const response = await stub.fetch(request);
      if (request.method === "GET" && response.status === 204 && response.headers.get("x-otto-workspace-shell") === "1") {
        return workspaceShell(env, url);
      }
      if (request.method === "GET" && response.status === 204 && response.headers.get("x-otto-asset") === "1") {
        return serveAppAsset(env, request, url);
      }
      return response;
    }

    if (url.pathname === "/agents/steward/owner") return routeOwnerSocket(request, env, url);
    return new Response("not found", { status: 404 });
  },
};
