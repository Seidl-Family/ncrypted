import { NextRequest } from "next/server";
import { refreshFacilitatorList, PAY_TO } from "@/lib/x402";
import { storeSecret } from "@/lib/secrets";
import { json, error, publicOrigin } from "@/lib/http";
import { claimFree, clientIp, clientName, freeRemaining, track, FREE_MAX_TTL, FREE_PER_DAY } from "@/lib/usage";
import { corsPreflight, paidCreate, parse, withCors } from "@/lib/paid-create";

/**
 * Free tier: requests without a payment get FREE_PER_DAY secrets per IP per day (max 24h TTL, no email).
 * Everything else, including requests once the quota is used, goes through x402.
 * An unpaid request with a missing or invalid body gets the 402 quote rather than a 400: vAPI's Call
 * listing for this path probes it that way every hour. The body is validated again on the paid retry.
 */
export async function POST(req: NextRequest) {
  return withCors(await create(req));
}

export const OPTIONS = corsPreflight;

async function create(req: NextRequest): Promise<Response> {
  refreshFacilitatorList();
  if (!PAY_TO) return error("Service is not configured", 503);
  const paying = req.headers.has("payment-signature") || req.headers.has("x-payment");
  // Clients that need a paid secret (e.g. for email delivery) opt out of the free tier.
  if (!paying && !req.headers.has("x-ncrypted-no-free")) {
    const { data } = await parse(req.clone() as NextRequest);
    const ip = clientIp(req);
    if (data && data.ttl <= FREE_MAX_TTL && (await claimFree(ip))) {
      const { ttl, ...payload } = data;
      const rec = await storeSecret(payload, ttl, publicOrigin(req), true);
      await track("created_free", clientName(req));
      return json({ ...rec, free: true, freeRemaining: await freeRemaining(ip) }, 201);
    }
  }
  const res = await paidCreate(req);
  if (res.status === 402) {
    res.headers.set("x-ncrypted-free-per-day", String(FREE_PER_DAY));
    res.headers.set("x-ncrypted-free-max-ttl", String(FREE_MAX_TTL));
    res.headers.set("x-ncrypted-free-remaining", String(paying ? 0 : await freeRemaining(clientIp(req))));
  }
  return res;
}
