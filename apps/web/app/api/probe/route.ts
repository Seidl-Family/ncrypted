import { lookup } from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";

/**
 * Temporary network probe (test branches only, not for main).
 * Times each step of reaching Coinbase's x402 facilitator from the region this deployment runs in:
 * DNS, TCP connect, TLS handshake, then an unauthenticated GET of /supported (a fast 401 means the
 * host is reachable; a hang means the network path is the problem). Sends no keys or secrets.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TARGETS = ["api.cdp.coinbase.com", "x402.org"];
const PATH: Record<string, string> = {
  "api.cdp.coinbase.com": "/platform/v2/x402/supported",
  "x402.org": "/facilitator/supported",
};
const STEP_TIMEOUT_MS = 10_000;

function within<T>(ms: number, run: () => Promise<T>) {
  return Promise.race([
    run(),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)),
  ]);
}

async function step<T>(run: () => Promise<T>) {
  const start = performance.now();
  try {
    const value = await within(STEP_TIMEOUT_MS, run);
    return { ok: true as const, ms: Math.round(performance.now() - start), value };
  } catch (err) {
    const e = err as Error & { code?: string; cause?: { code?: string; message?: string } };
    const cause = e.cause ? ` (cause: ${e.cause.code ?? ""} ${e.cause.message ?? ""})` : "";
    return { ok: false as const, ms: Math.round(performance.now() - start), error: `${e.code ?? e.name}: ${e.message}${cause}` };
  }
}

function tcp(address: string, family: number) {
  return new Promise<string>((resolve, reject) => {
    const socket = net.connect({ host: address, port: 443, family });
    socket.once("connect", () => { socket.destroy(); resolve("connected"); });
    socket.once("error", (err) => { socket.destroy(); reject(err); });
    setTimeout(() => socket.destroy(new Error("tcp timeout")), STEP_TIMEOUT_MS).unref();
  });
}

function handshake(address: string, servername: string) {
  return new Promise<string>((resolve, reject) => {
    const socket = tls.connect({ host: address, port: 443, servername });
    socket.once("secureConnect", () => { const p = socket.getProtocol(); socket.destroy(); resolve(p ?? "tls"); });
    socket.once("error", (err) => { socket.destroy(); reject(err); });
    setTimeout(() => socket.destroy(new Error("tls timeout")), STEP_TIMEOUT_MS).unref();
  });
}

async function probe(host: string) {
  const dns = await step(() => lookup(host, { all: true }));
  const addresses = dns.ok ? dns.value : [];
  const first = (fam: number) => addresses.find((a) => a.family === fam);
  const checks: Record<string, unknown> = {};
  for (const a of [first(4), first(6)]) {
    if (!a) continue;
    checks[`ipv${a.family} ${a.address}`] = {
      tcp: await step(() => tcp(a.address, a.family)),
      tls: await step(() => handshake(a.address, host)),
    };
  }
  const http = [];
  for (let i = 0; i < 3; i++) {
    http.push(await step(async () => {
      const res = await fetch(`https://${host}${PATH[host]}`, { cache: "no-store", signal: AbortSignal.timeout(STEP_TIMEOUT_MS) });
      await res.arrayBuffer();
      return res.status;
    }));
  }
  return { dns: dns.ok ? { ok: true, ms: dns.ms, addresses: addresses.map((a) => a.address) } : dns, checks, http };
}

export async function GET() {
  const results: Record<string, unknown> = {};
  for (const host of TARGETS) results[host] = await probe(host);
  const report = { functionRegion: process.env.VERCEL_REGION ?? "unknown", at: new Date().toISOString(), results };
  console.log(`cdp probe: ${JSON.stringify(report)}`);
  return Response.json(report);
}
