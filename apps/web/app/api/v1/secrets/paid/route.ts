import { NextRequest } from "next/server";
import { refreshFacilitatorList, PAY_TO } from "@/lib/x402";
import { error } from "@/lib/http";
import { paidCreate } from "@/lib/paid-create";

/**
 * Pay-per-call create with no free tier: every request without a payment gets the x402 quote (402).
 * Directories such as vAPI's Call list an API by probing for that 402 every hour, which the free tier
 * on POST /api/v1/secrets would answer with a 201 or a 400 instead. Same body and response otherwise.
 *
 * Open to browsers (CORS *) so buyers can pay from a web console: the secret is encrypted client-side
 * and every call here is paid, so a cross-origin caller gains nothing it couldn't get directly.
 */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE",
};

function withCors(res: Response): Response {
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
}

export async function POST(req: NextRequest) {
  refreshFacilitatorList();
  if (!PAY_TO) return withCors(error("Service is not configured", 503));
  return withCors(await paidCreate(req));
}

export function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, PAYMENT-SIGNATURE, X-PAYMENT, x-ncrypted-client",
      "Access-Control-Max-Age": "86400",
    },
  });
}
