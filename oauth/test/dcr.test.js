import assert from "node:assert/strict";
import test from "node:test";
import { createTestHarness } from "wrangler";

const origin = "https://worker.example.com";
const registrationUrl = `${origin}/oauth/register`;
const redirectUri = "https://client.example.com/callback";

async function startWorker(t, vars = {}) {
  const server = createTestHarness({
    workers: [{
      configPath: new URL("../wrangler.jsonc", import.meta.url),
      vars: { PUBLIC_ORIGIN: origin, ...vars },
    }],
  });
  t.after(() => server.close());
  await server.listen();
  return server.getWorker();
}

async function getMetadata(worker) {
  const response = await worker.fetch(`${origin}/.well-known/oauth-authorization-server`);
  assert.equal(response.status, 200);
  return response.json();
}

function register(worker) {
  return worker.fetch(registrationUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "CF-Connecting-IP": "192.0.2.1",
    },
    body: JSON.stringify({
      client_name: "Test client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    }),
  });
}

test("DCR is off by default while CIMD stays advertised", async (t) => {
  const worker = await startWorker(t);
  const metadata = await getMetadata(worker);
  assert.equal(Object.hasOwn(metadata, "registration_endpoint"), false);
  assert.equal(metadata.client_id_metadata_document_supported, true);

  for (let attempt = 0; attempt < 7; attempt++) {
    const response = await register(worker);
    assert.equal(response.status, 404);
  }
});

test("enabling DCR advertises the endpoint and restores rate-limited registration", async (t) => {
  const worker = await startWorker(t, { ENABLE_DCR: "true" });
  const metadata = await getMetadata(worker);
  assert.equal(metadata.registration_endpoint, registrationUrl);
  assert.equal(metadata.client_id_metadata_document_supported, true);

  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await register(worker);
    assert.equal(response.status, 201);
    const client = await response.json();
    assert.ok(client.client_id);
    assert.deepEqual(client.redirect_uris, [redirectUri]);
  }

  const limited = await register(worker);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "60");
});
