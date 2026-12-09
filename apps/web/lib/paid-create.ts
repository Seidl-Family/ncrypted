import { NextRequest, NextResponse } from "next/server";
import { withX402 } from "@x402/next";
import type { RouteConfig } from "@x402/core/server";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { getDefaultAsset } from "@x402/evm";
import { z } from "zod";
import { resourceServer, NETWORK, PRICE, PAY_TO } from "./x402";
import { storeSecret } from "./secrets";
import { json, error, publicOrigin } from "./http";
import { track, clientName } from "./usage";

export const CREATE_PATH = "/api/v1/secrets";
/** Always paid: no free tier, so an unpaid request always gets the 402 quote. Directories that probe for a 402 list this one. */
export const PAID_CREATE_PATH = "/api/v1/secrets/paid";

const b64url = (max: number) => z.string().regex(/^[A-Za-z0-9_-]+$/).max(max);

const Body = z.object({
  v: z.literal(1),
  ciphertext: b64url(90_000), // 64 KB plaintext + GCM tag, base64url
  iv: b64url(16).length(16),
  salt: b64url(22).length(22),
  hasPassphrase: z.boolean(),
  ttl: z.number().int().min(300).max(604_800).default(86_400),
});
export type CreateBody = z.infer<typeof Body>;

/** A body the endpoint really accepts, so a buyer or a verifier that sends the published example gets a 201. */
export const exampleInput = {
  v: 1,
  ciphertext: "bmNyeXB0ZWQgZXhhbXBsZSBjaXBoZXJ0ZXh0IGJhc2U2NHVybA",
  iv: "AAAAAAAAAAAAAAAA",
  salt: "AAAAAAAAAAAAAAAAAAAAAA",
  hasPassphrase: false,
  ttl: 86400,
};

/** JSON Schema of the request body, matching Body above; shared by the 402 discovery metadata and openapi.json. */
export const inputSchema = {
  type: "object",
  properties: {
    v: { type: "integer", enum: [1] },
    ciphertext: { type: "string", pattern: "^[A-Za-z0-9_-]+$", maxLength: 90000, description: "AES-256-GCM ciphertext, base64url" },
    iv: { type: "string", pattern: "^[A-Za-z0-9_-]+$", minLength: 16, maxLength: 16, description: "12-byte IV, base64url (16 chars)" },
    salt: { type: "string", pattern: "^[A-Za-z0-9_-]+$", minLength: 22, maxLength: 22, description: "16-byte HKDF salt, base64url (22 chars)" },
    hasPassphrase: { type: "boolean" },
    ttl: { type: "integer", minimum: 300, maximum: 604800, default: 86400, description: "Seconds until expiry" },
  },
  required: ["v", "ciphertext", "iv", "salt", "hasPassphrase"],
};

export async function parse(req: NextRequest): Promise<{ data: CreateBody; err?: never } | { err: NextResponse; data?: never }> {
  let raw;
  try {
    raw = await req.json();
  } catch {
    return { err: error("Body must be JSON", 400) };
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) return { err: error(`Invalid request: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`, 400) };
  return { data: parsed.data };
}

async function handler(req: NextRequest) {
  if (!PAY_TO) return error("Service is not configured", 503);
  const { data, err } = await parse(req);
  if (err) return err;
  const { ttl, ...payload } = data;
  const rec = await storeSecret(payload, ttl, publicOrigin(req));
  await track("created_paid", clientName(req));
  return json(rec, 201);
}

const DESCRIPTION =
  "ncrypted: store a client-side encrypted, one-time secret (password, API key, note). Returns an id; the client builds the share link /s/{id}#{key}. The secret self-destructs after one read or at ttl. Use the `ncrypted` npm SDK or @seidl-family/ncrypted-mcp to encrypt.";

function routeConfig(): RouteConfig {
  return {
    accepts: { scheme: "exact", price: PRICE, network: NETWORK, payTo: PAY_TO ?? "0x0000000000000000000000000000000000000000" },
    description: DESCRIPTION,
    mimeType: "application/json",
    serviceName: "ncrypted",
    tags: ["secrets", "encryption", "one-time", "security", "agents"],
    extensions: declareDiscoveryExtension({
      bodyType: "json",
      input: exampleInput,
      inputSchema,
      output: {
        example: { id: "Xq3...", url: "https://ncrypted.ai/s/Xq3...", expiresAt: "2026-10-17T12:00:00.000Z", receiptToken: "..." },
      },
    }),
  };
}

// Both paths in one config: withX402 runs the handler unpaid for any path it doesn't match.
const paid = withX402(handler, { [CREATE_PATH]: routeConfig(), [PAID_CREATE_PATH]: routeConfig() }, resourceServer);

/**
 * x402 v2 puts the quote only in the base64 PAYMENT-REQUIRED header and sends an empty JSON body. Some
 * buyers and directories (vAPI's check) read the body, so repeat the decoded quote there as well.
 */
function withOfferInBody(res: Response): Response {
  const header = res.headers.get("payment-required");
  if (res.status !== 402 || !header || !res.headers.get("content-type")?.includes("application/json")) return res;
  let offer: unknown;
  try {
    offer = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  } catch {
    return res;
  }
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new NextResponse(JSON.stringify(offer), { status: 402, headers });
}

/** Runs the request through x402: a 402 quote without payment, the handler after a verified payment. */
export async function paidCreate(req: NextRequest): Promise<Response> {
  return withOfferInBody(await paid(req));
}

/** Atomic USDC units for a "$0.005"-style price (USDC has 6 decimals). */
function atomicAmount(price: string): string {
  const [whole, frac = ""] = price.replace(/^\$/, "").split(".");
  return (BigInt(whole || "0") * 1_000_000n + BigInt((frac + "000000").slice(0, 6))).toString();
}

/** The quote the paid route answers with, for openapi.json's x-payment-info. Null when no payout address is set. */
export function paymentInfo() {
  if (!PAY_TO) return null;
  const asset = getDefaultAsset(NETWORK);
  return {
    scheme: "exact",
    network: NETWORK,
    amount: atomicAmount(PRICE),
    asset: asset.asset,
    payTo: PAY_TO,
    maxTimeoutSeconds: 300, // @x402/core's default, which this route doesn't override
    extra: { name: asset.name, version: asset.version },
  };
}
