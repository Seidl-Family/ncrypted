import { x402ResourceServer } from "@x402/next";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { after } from "next/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { bazaarResourceServerExtension } from "@x402/extensions/bazaar";
import { paymentIdentifierResourceServerExtension } from "@x402/extensions/payment-identifier";
import { createFacilitatorConfig } from "@coinbase/x402";
import { Agent, Pool, setGlobalDispatcher } from "undici";
import { getStore } from "./store";

export const NETWORK = (process.env.NCRYPTED_NETWORK ?? "eip155:84532") as `${string}:${string}`;
export const PRICE = process.env.NCRYPTED_PRICE ?? "$0.005";
export const PAY_TO = process.env.NCRYPTED_PAY_TO;

// Coinbase CDP facilitator when keys are present (needed for Base mainnet and Bazaar listing),
// otherwise the free x402.org facilitator, which supports Base Sepolia.
// The library default timeout is 90s; a stalled /supported call on a cold instance then hangs the
// paying agent for 90s before a 502. 20s fails fast (init retries on the next request) while leaving
// room for settle, which waits for the Base transaction.
const FACILITATOR_TIMEOUT_MS = 20_000;

type Supported = Awaited<ReturnType<HTTPFacilitatorClient["getSupported"]>>;
// Preview deployments share this Redis but use the x402.org facilitator on a testnet, so the key
// names the facilitator: a copy cached by one environment must never be read by another.
const supportedKey = (facilitatorUrl: string) => `x402:supported:${facilitatorUrl}`;
// A copy that doesn't list our network would fail route validation and break every paid request.
const coversNetwork = (value: Supported) => value.kinds.some((k) => k.network === NETWORK);
const SUPPORTED_FRESH_MS = 60 * 60 * 1000; // use the shared copy without asking for an hour
const SUPPORTED_KEEP_S = 7 * 86400; // keep a stale copy as a fallback for a week

/**
 * Keep a promise running after the response is sent, where the platform allows it. On Vercel the
 * instance is frozen as soon as the response goes out; a facilitator call still in flight then sits
 * frozen until the next request wakes the instance, and its timeout fires the moment it thaws.
 * Next.js and Vercel expose the current request's waitUntil on these global request contexts.
 * Returns false outside a request (module load, build, local scripts), where there is none.
 */
function keepAlive(promise: Promise<unknown>): boolean {
  for (const name of ["@next/request-context", "@vercel/request-context"]) {
    const ctx = (globalThis as Record<symbol, { get?: () => { waitUntil?: (p: Promise<unknown>) => void } | undefined }>)[
      Symbol.for(name)
    ]?.get?.();
    if (ctx?.waitUntil) {
      ctx.waitUntil(promise);
      return true;
    }
  }
  return false;
}

const inRequest = () => keepAlive(Promise.resolve());

/** How often one instance looks at the shared copy from inside a request. */
const CHECK_EVERY_MS = 60 * 1000;

/**
 * The facilitator's /supported list rarely changes, but every cold instance asks for it before it can
 * build a 402 or verify a payment. @x402/next asks when the route module loads, outside any request,
 * so a call started then can't be kept alive: the response goes out, the instance is frozen, and the
 * call times out when the instance next wakes. Share one copy across instances in Redis instead:
 * serve the copy without waiting, and renew it only from inside a request (refreshFacilitatorList,
 * called by the route handlers), where the platform keeps the call running after the response.
 * Fetch inline only when there is no usable copy at all.
 */
class CachedFacilitatorClient extends HTTPFacilitatorClient {
  private refreshing: Promise<void> | null = null;
  private checkedAt = 0;

  private store() {
    try {
      return getStore();
    } catch {
      return undefined; // no Redis (local build): go straight to the facilitator
    }
  }

  private async readCopy() {
    const store = this.store();
    const stored = store ? await store.getJson<{ at: number; value: Supported }>(supportedKey(this.url)).catch(() => null) : null;
    return stored && coversNetwork(stored.value) ? stored : null;
  }

  private async fetchAndStore(): Promise<Supported> {
    const value = await super.getSupported();
    if (coversNetwork(value)) await this.store()?.setJson(supportedKey(this.url), { at: Date.now(), value }, SUPPORTED_KEEP_S).catch(() => {});
    return value;
  }

  private refresh(copyAt: number | null): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const started = Date.now();
    this.refreshing = this.fetchAndStore()
      .then(() => undefined)
      .catch((err) => {
        // Far longer than the timeout means the instance was frozen mid-call, not that the facilitator
        // was slow; the next request retries either way.
        const paused = Date.now() - started > FACILITATOR_TIMEOUT_MS + 5_000;
        const copy = copyAt ? `still using copy from ${new Date(copyAt).toISOString()}` : "no saved copy";
        console.warn(`Facilitator /supported refresh ${paused ? "interrupted by an instance pause" : "failed"}, ${copy}: ${describeError(err)}`);
      })
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  /** Renew the shared copy when it is stale or missing. Call only from inside a request. */
  async refreshIfStale(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.checkedAt < CHECK_EVERY_MS) return;
    this.checkedAt = Date.now();
    const cached = await this.readCopy();
    if (cached && Date.now() - cached.at < SUPPORTED_FRESH_MS) return;
    return this.refresh(cached?.at ?? null);
  }

  override async getSupported(): Promise<Supported> {
    const cached = await this.readCopy();
    if (cached) {
      // Inside a request the refresh can be kept alive; at module load it would only be frozen, so
      // leave it to refreshFacilitatorList on the next request.
      if (Date.now() - cached.at >= SUPPORTED_FRESH_MS && inRequest()) keepAlive(this.refresh(cached.at));
      return cached.value;
    }
    return this.fetchAndStore();
  }
}

const facilitatorConfig =
  process.env.CDP_API_KEY_ID && process.env.CDP_API_KEY_SECRET
    ? createFacilitatorConfig(process.env.CDP_API_KEY_ID, process.env.CDP_API_KEY_SECRET)
    : { url: process.env.FACILITATOR_URL ?? "https://x402.org/facilitator" };

/**
 * Open a new connection for every facilitator call instead of reusing a pooled keep-alive socket.
 * Vercel freezes an instance between requests, so a socket opened on one request can sit for an
 * hour before the next facilitator call. By then the network path has usually dropped it, and the
 * reused socket either resets ("fetch failed") or hangs until our timeout. A fresh TLS connection
 * costs ~100ms; a stale one costs the payment. Other hosts (Redis) keep normal pooling.
 */
const FACILITATOR_ORIGIN = new URL(facilitatorConfig.url!).origin;
setGlobalDispatcher(
  new Agent({
    factory: (origin, opts) =>
      new Pool(origin, String(origin) === FACILITATOR_ORIGIN ? { ...opts, pipelining: 0 } : opts),
  }),
);

/** Error text plus the underlying network cause (code and message), which fetch hides behind "fetch failed". */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = err.cause as { code?: string; message?: string } | undefined;
  if (!cause) return String(err);
  return `${err} (cause: ${[cause.code, cause.message].filter(Boolean).join(" ")})`;
}

const facilitator = new CachedFacilitatorClient({ ...facilitatorConfig, timeoutMs: FACILITATOR_TIMEOUT_MS });

/**
 * Renew the shared facilitator list after this response is sent, if it is stale. Route handlers call
 * this first thing; after() keeps the call alive past the response, so it never slows the request and
 * is never cut off by the instance being frozen. Outside a request it does nothing.
 */
export function refreshFacilitatorList() {
  try {
    after(() => facilitator.refreshIfStale());
  } catch {
    // not inside a request (build, scripts)
  }
}

export const resourceServer = new x402ResourceServer(facilitator)
  .register(NETWORK, new ExactEvmScheme())
  .registerExtension(bazaarResourceServerExtension)
  .registerExtension(paymentIdentifierResourceServerExtension)
  // A failed payment otherwise leaves no trace in the logs. Nothing personal is logged.
  .onVerifyFailure(async ({ error }) => {
    console.warn(`x402 verify failed: ${describeError(error)}`);
  })
  .onSettleFailure(async ({ error }) => {
    console.warn(`x402 settle failed: ${describeError(error)}`);
  })
  .onAfterSettle(async ({ result }) => {
    console.log(`x402 settled: success=${result.success} tx=${result.transaction ?? "none"} network=${result.network ?? ""}`);
  });
