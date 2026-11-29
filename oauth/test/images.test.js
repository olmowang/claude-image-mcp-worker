import assert from "node:assert/strict";
import test from "node:test";
import { callTool, handlePublicRequest } from "../src/images.js";

const origin = "https://images.example.com";
const model = "gpt-image-3";

function fixture() {
  const objects = new Map();
  const env = {
    IMAGE_MODEL: model,
    OPENAI_API_KEY: "test-key",
    DOWNLOAD_SIGNING_KEY: "test-signing-key",
    BUCKET: {
      async put(key, bytes, options) {
        if (options.onlyIf?.get("if-none-match") === "*" && objects.has(key)) return null;
        const body = new Uint8Array(bytes);
        const object = {
          ...options,
          body,
          uploaded: new Date(),
          size: body.byteLength,
          async arrayBuffer() { return body.slice().buffer; },
        };
        objects.set(key, object);
        return object;
      },
      async get(key) { return objects.get(key) ?? null; },
      async head(key) { return objects.get(key) ?? null; },
    },
  };
  return { env, objects };
}

function imageResponse(n) {
  const data = Array.from({ length: n }, (_, i) => ({ b64_json: btoa("fixture image " + i) }));
  return Response.json({ data, model });
}

test("generation clamps n to four, protects core fields, and saves each signed WebP", async (t) => {
  const { env, objects } = fixture();
  const upstream = t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.match(url, /\/images\/generations$/);
    const payload = JSON.parse(request.body);
    assert.deepEqual(payload, {
      model,
      prompt: "Two cats",
      n: 4,
      output_format: "webp",
      background: "transparent",
    });
    return imageResponse(payload.n);
  });
  const result = await callTool("generate_image", {
    prompt: "Two cats",
    n: 6,
    extra_params: { n: 8, model: "x", prompt: "wrong prompt", stream: true, background: "transparent" },
  }, env, origin);
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(objects.size, 4);
  assert.doesNotMatch(result, /b64_json|Zml4dHVyZQ/);
  const links = Array.from(result.matchAll(/下载链接：([^\n]+)/g), (m) => new URL(m[1]));
  assert.equal(links.length, 4);
  assert.equal(new Set(links.map((url) => url.pathname)).size, 4);
  for (const [index, url] of links.entries()) {
    assert.equal(url.origin, origin);
    const imageId = url.pathname.split("/").at(-1);
    assert.match(result, new RegExp("image_id：" + imageId));
    const image = await handlePublicRequest(new Request(url), env);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/webp");
    assert.equal(await image.text(), "fixture image " + index);
  }
  links[0].searchParams.set("token", "invalid");
  const unauthorized = await handlePublicRequest(new Request(links[0]), env);
  assert.equal(unauthorized.status, 403);
});

test("output format defaults to PNG for one image and respects explicit multi-image formats", async (t) => {
  const { env } = fixture();
  const seen = [];
  t.mock.method(globalThis, "fetch", async (_url, request) => {
    const { n, output_format } = JSON.parse(request.body);
    seen.push([n, output_format]);
    return imageResponse(n);
  });
  await callTool("generate_image", { prompt: "One" }, env, origin);
  await callTool("generate_image", {
    prompt: "Two",
    n: 2,
    output_format: "jpeg",
    extra_params: { output_format: "png" },
  }, env, origin);
  assert.deepEqual(seen, [[1, "png"], [2, "jpeg"]]);
  await assert.rejects(callTool("generate_image", { prompt: "Invalid", n: 1.5 }, env, origin), /整数/);
  assert.equal(seen.length, 2);
});

test("edit caps n, protects form fields and source bytes, and returns each result", async (t) => {
  const { env, objects } = fixture();
  const imageId = "a".repeat(32);
  await env.BUCKET.put("images/" + imageId, new TextEncoder().encode("reference image"), {
    httpMetadata: { contentType: "image/jpeg" },
  });
  const upstream = t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.match(url, /\/images\/edits$/);
    const form = request.body;
    assert.deepEqual(form.getAll("n"), ["4"]);
    assert.deepEqual(form.getAll("model"), [model]);
    assert.deepEqual(form.getAll("prompt"), ["Remove the background"]);
    assert.deepEqual(form.getAll("output_format"), ["webp"]);
    assert.equal(form.has("image"), false);
    assert.equal(form.has("image_url"), false);
    assert.equal(form.get("quality"), "high");
    const sources = form.getAll("image[]");
    assert.equal(sources.length, 1);
    assert.equal(sources[0].name, imageId + ".jpeg");
    assert.equal(await sources[0].text(), "reference image");
    return imageResponse(Number(form.get("n")));
  });
  const result = await callTool("edit_image", {
    prompt: "Remove the background",
    image_ids: [imageId],
    n: 6,
    extra_params: { n: 8, model: "x", prompt: "x", image: "x", "image[]": "x", image_url: "x", quality: "high" },
  }, env, origin);
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(objects.size, 5);
  assert.equal([...result.matchAll(/下载链接：/g)].length, 4);
});

test("a signed upload can be used exactly once and the original image can be downloaded", async () => {
  const { env, objects } = fixture();
  const create = await callTool("create_upload_url", { content_type: "image/png" }, env, origin);
  const [, imageId] = create.match(/已预留 image_id：([a-f0-9]{32})/);
  const [, uploadUrl] = create.match(/browser_url（给用户在浏览器里选图）：([^\n]+)/);
  const uploadPage = await handlePublicRequest(new Request(uploadUrl), env);
  assert.equal(uploadPage.status, 200);
  const attempt = () => handlePublicRequest(new Request(uploadUrl, {
    method: "PUT",
    headers: { "content-type": "image/png" },
    body: "fixture image",
  }), env);
  const responses = await Promise.all([attempt(), attempt()]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
  assert.equal(objects.size, 1);
  const get = await callTool("get_image", { image_id: imageId }, env, origin);
  const [, downloadUrl] = get.match(/下载链接：([^\n]+)/);
  const download = await handlePublicRequest(new Request(downloadUrl), env);
  assert.equal(download.headers.get("content-type"), "image/png");
  assert.equal(await download.text(), "fixture image");
});
