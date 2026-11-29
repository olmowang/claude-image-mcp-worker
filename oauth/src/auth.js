import { createHash, timingSafeEqual } from "node:crypto";
import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";

const OWNER_ID = "owner";

export async function authorize(request, env, oauth) {
  if (!env.AUTH_PASSWORD || env.AUTH_PASSWORD.length < 16 || !env.AUTH_RATE_LIMIT) {
    return authResponse("OAuth sign-in is not configured.", 503);
  }

  try {
    if (request.method === "GET") {
      const limited = await checkRateLimit(request, env, "consent");
      if (limited) return limited;
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const { handle, headers } = await oauth.beginConsent(authRequest);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("Cache-Control", "no-store");
      // Browsers can check form-action again on the redirect after the local POST.
      const callbackOrigin = new URL(authRequest.redirectUri).origin;
      headers.set("Content-Security-Policy", `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${callbackOrigin}`);
      headers.set("Referrer-Policy", "no-referrer");
      return new Response(consentPage(details, authRequest.redirectUri, handle), { headers });
    }

    if (request.method !== "POST") return authResponse("Method not allowed.", 405, { Allow: "GET, POST" });
    const limited = await checkRateLimit(request, env, "password");
    if (limited) return limited;
    const form = await readConsentForm(request);
    if (!form) return authResponse("Invalid consent form.", 400);
    const handle = form.get("handle");
    if (!handle) return authResponse("Start sign-in again from your connector.", 400);

    if (form.get("decision") === "deny") {
      const { headers } = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 303, headers });
    }
    const password = form.get("password");
    if (form.get("decision") !== "approve" || !password || !samePassword(password, env.AUTH_PASSWORD)) {
      return authResponse("Incorrect password. Go back to the consent page and try again.", 401);
    }

    const approved = await oauth.approveConsent(request, handle, { scope: [] });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: OWNER_ID,
      metadata: {},
      scope: [],
      props: { userId: OWNER_ID },
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 303, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      if (request.method === "GET" && error.redirectTo) return Response.redirect(error.redirectTo, 302);
      return authResponse("Sign-in could not be completed. Start again from your connector.", 400);
    }
    if (error instanceof CimdFetchError) return authResponse("The OAuth client could not be verified.", 400);
    throw error;
  }
}

export async function checkRateLimit(request, env, purpose) {
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const { success } = await env.AUTH_RATE_LIMIT.limit({ key: `${purpose}:${ip}` });
  return success ? null : authResponse("Too many attempts. Try again in one minute.", 429, { "Retry-After": "60" });
}

function samePassword(password, expected) {
  const digest = (value) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(password), digest(expected));
}

async function readConsentForm(request) {
  if (!request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded") || !request.body) {
    return null;
  }
  const reader = request.body.getReader();
  const bytes = new Uint8Array(4096);
  let used = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return new URLSearchParams(new TextDecoder().decode(bytes.subarray(0, used)));
    if (used + value.length > bytes.length) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, used);
    used += value.length;
  }
}

function authResponse(message, status, headers = {}) {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

function consentPage(details, redirectUri, handle) {
  const escape = (value) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
  const client = escape(details.clientName);
  const publisher = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : "This client registered itself. Its name is self-reported.";
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize Image MCP</title>
<main>
<h1>Authorize Image MCP</h1>
<p><strong>${client}</strong> is requesting access to your image tools. ${publisher}</p>
<p>Redirect destination: <strong>${escape(details.redirectHost)}</strong><br><code>${escape(redirectUri)}</code></p>
${details.redirectIsLoopback ? "<p>This sends access to a local app. Continue only if you started there.</p>" : ""}
<form method="post" action="/authorize">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <label>Service password <input type="password" name="password" autocomplete="current-password" required></label>
  <button name="decision" value="approve">Authorize</button>
  <button name="decision" value="deny" formnovalidate>Cancel</button>
</form>
</main>
</html>`;
}
