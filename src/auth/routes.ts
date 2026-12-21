// The owner's login. The OAuth library handles /token, /register and discovery. This file handles the
// /authorize page, where the owner approves a client with a passkey, and /setup, where the passkey is created.
import { AuthorizationError, type AuthRequest } from "@cloudflare/workers-oauth-provider";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";

import { ownerAuth } from "./owner";
import { authorizePage, message, setupPage } from "./pages";
import { isRedirectAllowed } from "./redirects";

const OWNER_ID = "owner";

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function timingSafeEqual(a: string, b: string): boolean {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ab.length !== bb.length) return false;
  return crypto.subtle.timingSafeEqual(ab, bb);
}

/** Parses and validates an OAuth request, then applies the redirect host allowlist. */
async function parseAuthorizeRequest(request: Request, env: Env): Promise<AuthRequest | Response> {
  let authRequest: AuthRequest;
  try {
    authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch (error) {
    if (!(error instanceof AuthorizationError)) throw error;
    if (error.redirectTo) return Response.redirect(error.redirectTo, 302);
    return message("Invalid request", error.description ?? "The authorization request is invalid.");
  }
  if (!isRedirectAllowed(authRequest.redirectUri, env.PUBLIC_URL, env.REDIRECT_ALLOWLIST)) {
    return message(
      "Redirect not allowed",
      `This client wants to send you to ${new URL(authRequest.redirectUri).origin}, which is not on the allowlist.`,
      403,
    );
  }
  return authRequest;
}

async function authorizeGet(request: Request, env: Env): Promise<Response> {
  const authRequest = await parseAuthorizeRequest(request, env);
  if (authRequest instanceof Response) return authRequest;
  if (!(await ownerAuth(env).hasPasskey())) {
    return message("No passkey yet", "Create your passkey at /setup first, then connect again.", 409);
  }
  const client = await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
  const redirect = new URL(authRequest.redirectUri);
  return authorizePage(client?.clientName || authRequest.clientId, `${redirect.protocol}//${redirect.host}`);
}

async function authenticationOptions(request: Request, env: Env): Promise<Response> {
  const owner = ownerAuth(env);
  const options = await generateAuthenticationOptions({
    rpID: new URL(request.url).hostname,
    allowCredentials: await owner.credentialIds(),
    userVerification: "required",
  });
  await owner.saveChallenge(options.challenge, "authenticate");
  return json(options);
}

async function authorizePost(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { query?: string; credential?: { id?: string } } | null;
  if (typeof body?.query !== "string" || !body.query.startsWith("?") || !body.credential?.id) {
    return json({ error: "Invalid request" }, 400);
  }
  const origin = new URL(request.url).origin;
  // Re-validate the original OAuth request. Never trust parameters the page sends back.
  const authRequest = await parseAuthorizeRequest(new Request(`${origin}/authorize${body.query}`), env);
  if (authRequest instanceof Response) return json({ error: "Invalid authorization request" }, 400);

  const owner = ownerAuth(env);
  const passkey = await owner.getPasskey(body.credential.id);
  if (!passkey) return json({ error: "Unknown passkey" }, 401);
  let verified = false;
  let newCounter = passkey.counter;
  try {
    const result = await verifyAuthenticationResponse({
      response: body.credential as Parameters<typeof verifyAuthenticationResponse>[0]["response"],
      expectedChallenge: (challenge) => owner.consumeChallenge(challenge, "authenticate"),
      expectedOrigin: origin,
      expectedRPID: new URL(request.url).hostname,
      credential: { ...passkey, publicKey: new Uint8Array(passkey.publicKey) },
      requireUserVerification: true,
    });
    verified = result.verified;
    newCounter = result.authenticationInfo.newCounter;
  } catch (error) {
    console.warn("Passkey verification failed", error);
  }
  if (!verified) return json({ error: "Passkey check failed" }, 401);
  await owner.updateCounter(passkey.id, newCounter);

  const client = await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: OWNER_ID,
    metadata: { clientName: client?.clientName ?? null },
    scope: authRequest.scope,
    props: { userId: OWNER_ID, clientId: authRequest.clientId, clientName: client?.clientName ?? null },
  });
  console.log(`Authorized client ${authRequest.clientId} (${client?.clientName ?? "unnamed"})`);
  return json({ redirectTo });
}

/** Setup needs SETUP_CODE, a Worker secret. Delete the secret after setup and /setup is off. */
async function checkSetupCode(request: Request, env: Env): Promise<{ body: Record<string, unknown> } | Response> {
  if (!env.SETUP_CODE) return json({ error: "Setup is off. Set the SETUP_CODE secret to turn it on." }, 404);
  const owner = ownerAuth(env);
  if (await owner.isSetupLocked()) return json({ error: "Too many wrong codes. Try again in 15 minutes." }, 429);
  const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  if (typeof body.code !== "string" || !timingSafeEqual(body.code, env.SETUP_CODE)) {
    await owner.recordSetupFailure();
    return json({ error: "Wrong setup code" }, 401);
  }
  return { body };
}

async function registrationOptions(request: Request, env: Env): Promise<Response> {
  const checked = await checkSetupCode(request, env);
  if (checked instanceof Response) return checked;
  const owner = ownerAuth(env);
  const options = await generateRegistrationOptions({
    rpName: "Engram",
    rpID: new URL(request.url).hostname,
    userName: "owner",
    userID: new TextEncoder().encode(OWNER_ID),
    attestationType: "none",
    excludeCredentials: await owner.credentialIds(),
    authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
  });
  await owner.saveChallenge(options.challenge, "register");
  return json(options);
}

async function registrationVerify(request: Request, env: Env): Promise<Response> {
  const checked = await checkSetupCode(request, env);
  if (checked instanceof Response) return checked;
  const owner = ownerAuth(env);
  const url = new URL(request.url);
  try {
    const result = await verifyRegistrationResponse({
      response: checked.body.credential as Parameters<typeof verifyRegistrationResponse>[0]["response"],
      expectedChallenge: (challenge) => owner.consumeChallenge(challenge, "register"),
      expectedOrigin: url.origin,
      expectedRPID: url.hostname,
      requireUserVerification: true,
    });
    if (!result.verified) return json({ error: "Passkey registration failed" }, 400);
    const { credential } = result.registrationInfo;
    await owner.addPasskey({
      id: credential.id,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports,
    });
    console.log("Passkey registered");
    return json({ ok: true });
  } catch (error) {
    console.warn("Passkey registration failed", error);
    return json({ error: "Passkey registration failed" }, 400);
  }
}

/** Returns a response for owner-auth routes, or null when the path is not one of them. */
export async function handleAuthRoutes(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const route = `${request.method} ${pathname}`;
  switch (route) {
    case "GET /authorize":
      return authorizeGet(request, env);
    case "POST /authorize/options":
      return authenticationOptions(request, env);
    case "POST /authorize":
      return authorizePost(request, env);
    case "GET /setup":
      return env.SETUP_CODE ? setupPage() : message("Setup is off", "Set the SETUP_CODE secret to turn it on.", 404);
    case "POST /setup/options":
      return registrationOptions(request, env);
    case "POST /setup/verify":
      return registrationVerify(request, env);
    default:
      return null;
  }
}
