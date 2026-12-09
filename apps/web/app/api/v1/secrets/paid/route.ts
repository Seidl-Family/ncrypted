import { NextRequest } from "next/server";
import { refreshFacilitatorList, PAY_TO } from "@/lib/x402";
import { error } from "@/lib/http";
import { corsPreflight, paidCreate, withCors } from "@/lib/paid-create";

/**
 * Pay-per-call create with no free tier: every request without a payment gets the x402 quote (402).
 * Same body and response as POST /api/v1/secrets otherwise.
 */
export async function POST(req: NextRequest) {
  refreshFacilitatorList();
  if (!PAY_TO) return withCors(error("Service is not configured", 503));
  return withCors(await paidCreate(req));
}

export const OPTIONS = corsPreflight;
