import { NextRequest, NextResponse } from "next/server";
import { publicOrigin } from "@/lib/http";
import { PRICE, NETWORK, refreshFacilitatorList } from "@/lib/x402";
import { exampleInput, inputSchema, paymentInfo } from "@/lib/paid-create";
import { FREE_PER_DAY } from "@/lib/usage";

const bearer = [{ receiptToken: [] }];
const idParam = { name: "id", in: "path", required: true, schema: { type: "string" } };
const payload = {
  type: "object",
  required: ["v", "ciphertext", "iv", "salt", "hasPassphrase"],
  properties: {
    v: { type: "integer", enum: [1] },
    ciphertext: { type: "string", description: "AES-256-GCM ciphertext, base64url" },
    iv: { type: "string", description: "12-byte IV, base64url" },
    salt: { type: "string", description: "16-byte salt, base64url" },
    hasPassphrase: { type: "boolean" },
  },
};

const created = {
  description: "Created. Share link = url + '#' + key",
  content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" }, url: { type: "string" }, expiresAt: { type: "string" }, receiptToken: { type: "string" } } } } },
};
const idReused = { description: "x402 payment-identifier reused for a different request, or the first request is still in progress" };
const paymentRequired = {
  description: "x402 v2 payment required. The quote is in the base64 PAYMENT-REQUIRED header and repeated in the JSON body.",
  headers: { "PAYMENT-REQUIRED": { schema: { type: "string" }, description: "Base64 JSON x402 PaymentRequired" } },
  content: { "application/json": { schema: { type: "object" } } },
};

export function GET(req: NextRequest) {
  refreshFacilitatorList();
  const pay = paymentInfo();
  const res = NextResponse.json({
    openapi: "3.1.0",
    info: {
      title: "ncrypted",
      version: "1.0.0",
      description: `One-time, end-to-end encrypted secrets for AI agents. Creating a secret costs ${PRICE} USDC via x402 (${NETWORK}). Everything else is free.`,
    },
    servers: [{ url: publicOrigin(req) }],
    components: { securitySchemes: { receiptToken: { type: "http", scheme: "bearer" } } },
    paths: {
      "/api/v1/secrets": {
        post: {
          summary: `Store an encrypted one-time secret (first ${FREE_PER_DAY} per day free, then x402: ${PRICE} USDC)`,
          description: "Free tier first (per IP, TTL up to 24h). Send x-ncrypted-no-free to skip it, or use POST /api/v1/secrets/paid.",
          requestBody: { required: true, content: { "application/json": { schema: inputSchema, example: exampleInput } } },
          responses: {
            "201": created,
            "402": paymentRequired,
            "409": idReused,
          },
          ...(pay ? { "x-payment-info": pay } : {}),
        },
      },
      "/api/v1/secrets/paid": {
        post: {
          operationId: "createPaidSecret",
          summary: `Store an encrypted one-time secret, always paid (x402: ${PRICE} USDC)`,
          description: "Same as POST /api/v1/secrets with no free tier: without a payment it always answers with the x402 quote.",
          requestBody: { required: true, content: { "application/json": { schema: inputSchema, example: exampleInput } } },
          responses: {
            "201": created,
            "400": { description: "Invalid body (no payment is taken)" },
            "402": paymentRequired,
            "409": idReused,
          },
          ...(pay ? { "x-payment-info": pay } : {}),
        },
      },
      "/api/v1/secrets/{id}/reveal": {
        post: { summary: "Fetch and destroy the encrypted payload", parameters: [idParam], responses: { "200": { description: "Payload", content: { "application/json": { schema: payload } } }, "410": { description: "Already read, burned or expired" } } },
      },
      "/api/v1/secrets/{id}/status": {
        get: { summary: "Creator: check whether it was read", security: bearer, parameters: [idParam], responses: { "200": { description: "pending | read | burned | expired" } } },
      },
      "/api/v1/secrets/{id}": {
        delete: { summary: "Creator: burn an unread secret", security: bearer, parameters: [idParam], responses: { "200": { description: "Burned" } } },
      },
      "/api/v1/secrets/{id}/email": {
        post: {
          summary: "Creator: email the share link once",
          security: bearer,
          parameters: [idParam],
          requestBody: { content: { "application/json": { schema: { type: "object", required: ["to", "link"], properties: { to: { type: "string", format: "email" }, link: { type: "string" }, note: { type: "string", maxLength: 200 } } } } } },
          responses: { "200": { description: "Sent" }, "409": { description: "Already emailed" } },
        },
      },
    },
  });
  res.headers.set("Access-Control-Allow-Origin", "*");
  return res;
}
