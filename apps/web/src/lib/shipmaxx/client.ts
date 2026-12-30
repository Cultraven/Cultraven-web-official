/**
 * ShipMaxx HTTP client (server only). Everything the rules file asks of "talking to ShipMaxx" lives here, once:
 *
 *  - credentials only from the server environment; the browser never calls ShipMaxx (this file is never imported by client code)
 *  - ONE shared login token (encrypted in the database), refreshed shortly before its 24 hours end
 *  - only ONE login at a time, across all server instances (database lock); at most 2 logins per 10 minutes (ShipMaxx limit)
 *  - 401: log in once and retry once, then stop and alert
 *  - every call waits for its own slot so the whole company stays under 2 requests per second (shared, database-backed)
 *  - 429: wait longer each time, a few tries, then give up
 *  - every call has a timeout; redirects are refused (our token can never be sent to another address)
 *  - a WRITE that times out / drops / gets a 5xx is NOT retried: the error says `outcomeUnknown` so the caller checks first
 *  - 400, 403, 404, 409, 422 are never retried: they are shown to the admin
 *  - errors and logs are masked (no token, password, email or full phone numbers)
 */
import crypto from "crypto";
import { decryptSecret, encryptSecret } from "@/lib/secret-box";
import { getShipmaxxConfig, type ShipmaxxConfig } from "./config";
import { ShipmaxxError, explainBody, kindForStatus, maskPii } from "./errors";
import { createMongoStore, type StateStore } from "./state-store";

// ── Tunables (ShipMaxx allows 2 requests/second and 2 logins per 10 minutes per IP) ──
export const SLOT_INTERVAL_MS = 600; // one request every 0.6 s = under 2 per second, with a safety margin
const MAX_QUEUE_WAIT_MS = 10_000; // if our turn is further away than this, fail fast instead of piling up
const LOGIN_WINDOW_MS = 10 * 60_000;
const LOGIN_MAX = 2;
const TOKEN_LIFETIME_MS = 24 * 3_600_000;
const REFRESH_BEFORE_MS = 60 * 60_000; // log in again when under 1 hour is left
const LOCK_TTL_MS = 30_000;
const WAIT_FOR_OTHER_LOGIN_MS = 20_000;
const READ_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 25_000;
const MAX_READ_RETRIES = 2; // network trouble / 5xx on a read
const MAX_429_RETRIES = 3;
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const ALERT_GAP_MS = 60 * 60_000; // the same kind of alert at most once an hour

export interface ShipmaxxRequest {
  method?: "GET" | "POST" | "PUT";
  /** Path under the base URL, starting with "/", e.g. "/shipping/serviceability". */
  path: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  json?: unknown;
  form?: FormData;
  /** "write" = changes something at ShipMaxx (never blindly retried). Defaults: GET -> read, otherwise write. */
  kind?: "read" | "write";
  /** What we expect back. PDFs: use "binary" and check `contentType` (the docs say HTML can come back instead). */
  expect?: "json" | "binary" | "text";
  timeoutMs?: number;
}

export interface ShipmaxxResponse<T = unknown> {
  status: number;
  data: T;
  contentType: string;
}

export interface ShipmaxxDeps {
  config?: () => ShipmaxxConfig;
  store?: StateStore;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  encrypt?: (plain: string) => string;
  decrypt?: (enc: string) => string | null;
  /** Tell the admins (email). Must never throw. */
  alert?: (kind: string, text: string) => Promise<void>;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

const defaultLog = (event: string, fields: Record<string, unknown>) => console.warn(`[shipmaxx] ${event}`, JSON.stringify(fields));

/** Only plain "/segment/segment" paths: a path can never steer the call to another host. */
function checkPath(path: string): void {
  if (!/^\/[A-Za-z0-9._~\-/{}]*$/.test(path) || path.includes("..") || path.includes("//")) {
    throw new ShipmaxxError("config", "Internal error: invalid ShipMaxx path");
  }
}

function tokenExpiry(token: string, now: number): number {
  const max = now + TOKEN_LIFETIME_MS;
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    const exp = Number(payload?.exp) * 1000;
    if (Number.isFinite(exp) && exp > now) return Math.min(max, exp);
  } catch { /* not a readable JWT: use the documented 24 hours */ }
  return max;
}

const fingerprint = (token: string) => crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);

export function createShipmaxxClient(deps: ShipmaxxDeps = {}) {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = deps.random ?? Math.random;
  const getConfig = deps.config ?? (() => getShipmaxxConfig());
  const doFetch = deps.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const encrypt = deps.encrypt ?? ((p: string) => encryptSecret(p));
  const decrypt = deps.decrypt ?? ((e: string) => decryptSecret(e));
  const log = deps.log ?? defaultLog;
  let storeRef: StateStore | undefined = deps.store;
  const store = (): StateStore => (storeRef ??= createMongoStore());

  const backoff = (attempt: number) => Math.min(8000, 500 * 2 ** attempt) + Math.floor(random() * 250);

  async function raiseAlert(e: ShipmaxxError) {
    try {
      if (!deps.alert) return;
      await deps.alert(e.kind, e.message);
    } catch { /* alerting must never break a request */ }
  }

  /** One HTTP exchange: waits for our slot, adds the token, applies the timeout, parses the body. Returns every HTTP status; throws only on timeout/network/oversize. */
  async function send(cfg: ShipmaxxConfig, req: ShipmaxxRequest, token: string | null, write: boolean) {
    const wait = await store().reserveSlot(SLOT_INTERVAL_MS, now());
    if (wait > MAX_QUEUE_WAIT_MS) throw new ShipmaxxError("rate_limit", "ShipMaxx requests are queued up. Please try again in a moment.", { retryAfterMs: wait });
    if (wait > 0) await sleep(wait);

    const url = new URL(cfg.baseUrl + req.path);
    for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Accept: req.expect === "binary" ? "application/pdf, */*" : "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    let body: BodyInit | undefined;
    if (req.form) body = req.form; // the runtime sets the multipart boundary
    else if (req.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(req.json); }

    const timeoutMs = req.timeoutMs ?? (write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS);
    let res: Response;
    try {
      res = await doFetch(url.toString(), { method: req.method ?? "GET", headers, body, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
    } catch (e: any) {
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      throw new ShipmaxxError(timedOut ? "timeout" : "network", timedOut ? "ShipMaxx did not answer in time." : "Could not reach ShipMaxx.", { outcomeUnknown: write });
    }

    const contentType = res.headers.get("content-type") ?? "";
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new ShipmaxxError("bad_response", "ShipMaxx sent a response that is too large.", { status: res.status, outcomeUnknown: write });

    let data: unknown;
    try {
      if (res.ok && req.expect === "binary") data = Buffer.from(await res.arrayBuffer());
      else {
        const text = await res.text();
        if (text.length > MAX_BODY_BYTES) throw new Error("too large");
        if (res.ok && req.expect === "text") data = text;
        else { try { data = JSON.parse(text); } catch { data = res.ok ? undefined : text; } }
      }
    } catch {
      throw new ShipmaxxError("network", "The answer from ShipMaxx was cut off.", { outcomeUnknown: write });
    }
    return { status: res.status, headers: res.headers, contentType, data };
  }

  // ── Login (database lock: only one at a time across all instances) ──
  async function login(cfg: ShipmaxxConfig): Promise<{ token: string; hash: string }> {
    const st = await store().loginState(now(), LOGIN_WINDOW_MS);
    if (st.blockedUntil > now()) throw new ShipmaxxError("rate_limit", "ShipMaxx login is paused after too many attempts. Try again later.", { retryAfterMs: st.blockedUntil - now(), alert: true });
    if (st.recent >= LOGIN_MAX) {
      const retryAfterMs = Math.max(1000, (st.oldest ?? now()) + LOGIN_WINDOW_MS - now());
      throw new ShipmaxxError("rate_limit", "ShipMaxx allows only 2 logins per 10 minutes and we have used them. Try again later.", { retryAfterMs, alert: true });
    }
    await store().recordLogin(now()); // counted BEFORE the call: a failed attempt counts at ShipMaxx too

    const r = await send(cfg, { method: "POST", path: "/auth/login", json: { email_id: cfg.email, password: cfg.password }, expect: "json" }, null, true);
    if (r.status === 429) {
      await store().blockLogins(now() + LOGIN_WINDOW_MS);
      throw new ShipmaxxError("rate_limit", "ShipMaxx login limit reached. Paused for 10 minutes.", { status: 429, retryAfterMs: LOGIN_WINDOW_MS, alert: true });
    }
    if (r.status === 401) throw new ShipmaxxError("auth", "ShipMaxx rejected our login (wrong email or password in the server settings).", { status: 401, alert: true });
    if (r.status === 403) throw new ShipmaxxError("forbidden", "ShipMaxx says this account is inactive.", { status: 403, detail: explainBody(r.data), alert: true });
    if (r.status >= 400) throw new ShipmaxxError(kindForStatus(r.status), "ShipMaxx login failed.", { status: r.status, detail: explainBody(r.data), outcomeUnknown: false, alert: r.status >= 500 ? false : true });
    const token = (r.data as any)?.access_token;
    if (typeof token !== "string" || token.length < 10 || !/json/i.test(r.contentType)) throw new ShipmaxxError("bad_response", "ShipMaxx login gave an unexpected answer.", { status: r.status, alert: true });

    const hash = fingerprint(token);
    await store().saveToken({ enc: encrypt(token), hash, expiresAt: tokenExpiry(token, now()) });
    return { token, hash };
  }

  const usable = (rec: { enc: string; hash: string; expiresAt: number } | null): { token: string; hash: string } | null => {
    if (!rec || rec.expiresAt - now() <= REFRESH_BEFORE_MS) return null;
    const token = decrypt(rec.enc);
    return token ? { token, hash: rec.hash } : null;
  };

  async function currentToken(cfg: ShipmaxxConfig): Promise<{ token: string; hash: string }> {
    const hit = usable(await store().getToken());
    if (hit) return hit;

    const owner = crypto.randomUUID();
    const deadline = now() + WAIT_FOR_OTHER_LOGIN_MS;
    for (;;) {
      if (await store().tryLock(owner, LOCK_TTL_MS, now())) {
        try {
          const again = usable(await store().getToken()); // another instance may have just logged in
          return again ?? (await login(cfg));
        } finally {
          await store().unlock(owner).catch(() => undefined);
        }
      }
      if (now() > deadline) throw new ShipmaxxError("auth", "Waiting for another ShipMaxx login took too long.");
      await sleep(300);
      const other = usable(await store().getToken());
      if (other) return other;
    }
  }

  async function execute<T>(req: ShipmaxxRequest): Promise<ShipmaxxResponse<T>> {
    checkPath(req.path);
    const cfg = getConfig();
    const write = (req.kind ?? (req.method && req.method !== "GET" ? "write" : "read")) === "write";
    let retried401 = false;
    let tries429 = 0;
    let tries5xx = 0;

    for (;;) {
      const { token, hash } = await currentToken(cfg);
      let r: Awaited<ReturnType<typeof send>>;
      try {
        r = await send(cfg, req, token, write);
      } catch (e) {
        // Trouble reaching ShipMaxx: a READ may simply be asked again; a WRITE never (we cannot know whether it went through).
        if (e instanceof ShipmaxxError && (e.kind === "timeout" || e.kind === "network") && !write && tries5xx < MAX_READ_RETRIES) {
          tries5xx++;
          log("retry-read", { path: req.path, why: e.kind, attempt: tries5xx });
          await sleep(backoff(tries5xx));
          continue;
        }
        throw e;
      }

      if (r.status === 401) {
        if (retried401) throw new ShipmaxxError("auth", "ShipMaxx keeps rejecting our login. Calls are stopped until this is fixed.", { status: 401, alert: true });
        retried401 = true;
        log("token-rejected", { path: req.path });
        await store().clearToken(hash);
        continue;
      }
      if (r.status === 429) {
        if (tries429 >= MAX_429_RETRIES) throw new ShipmaxxError("rate_limit", "ShipMaxx is busy (too many requests). Please try again shortly.", { status: 429 });
        const header = Number(r.headers.get("retry-after"));
        const wait = Number.isFinite(header) && header > 0 ? Math.min(10_000, header * 1000) : 1000 * 2 ** tries429 + Math.floor(random() * 250);
        tries429++;
        log("rate-limited", { path: req.path, waitMs: wait, attempt: tries429 });
        await sleep(wait);
        continue; // 429 means "not processed": safe to ask again, even for a write
      }
      if (r.status >= 500) {
        if (!write && tries5xx < MAX_READ_RETRIES) {
          tries5xx++;
          log("retry-read", { path: req.path, why: r.status, attempt: tries5xx });
          await sleep(backoff(tries5xx));
          continue;
        }
        throw new ShipmaxxError("server", "ShipMaxx had an internal error.", { status: r.status, detail: explainBody(r.data), outcomeUnknown: write });
      }
      if (r.status >= 400) {
        // 400 / 403 / 404 / 409 / 422: a real answer. Never retried; the admin sees the reason.
        throw new ShipmaxxError(kindForStatus(r.status), `ShipMaxx refused the request (${r.status}).`, { status: r.status, detail: explainBody(r.data) });
      }
      if (req.expect === undefined || req.expect === "json") {
        if (!/json/i.test(r.contentType) || r.data === undefined) throw new ShipmaxxError("bad_response", "ShipMaxx sent a page instead of data.", { status: r.status, outcomeUnknown: write });
      }
      return { status: r.status, data: r.data as T, contentType: r.contentType };
    }
  }

  return {
    /** Calls ShipMaxx. Throws ShipmaxxError (never anything with secrets inside). */
    async request<T = unknown>(req: ShipmaxxRequest): Promise<ShipmaxxResponse<T>> {
      try {
        return await execute<T>(req);
      } catch (e) {
        if (e instanceof ShipmaxxError) {
          log("error", { kind: e.kind, status: e.status, path: maskPii(req.path, 120), outcomeUnknown: e.outcomeUnknown });
          if (e.alert) await raiseAlert(e);
        }
        throw e;
      }
    },
    /** For tests and the admin "connection" check: forget the stored token. */
    async forgetToken(): Promise<void> {
      const rec = await store().getToken();
      if (rec) await store().clearToken(rec.hash);
    },
  };
}

export type ShipmaxxClient = ReturnType<typeof createShipmaxxClient>;
