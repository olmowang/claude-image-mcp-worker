# claude-image-mcp-worker

[简体中文](README.md)

An image generation MCP server on Cloudflare Workers. It lets Claude generate and edit images in claude.ai chats using OpenAI's gpt-image models. Images are stored in R2 and downloaded through signed links. Both deployment options run without a VPS.

| Option | Claude authentication | Deployment |
|---|---|---|
| [Option 1: Single-file Worker](#option-1-single-file-worker) | Fixed Bearer token in a request header | Paste [`worker.js`](worker.js) into the Cloudflare dashboard |
| [Option 2: OAuth](#option-2-oauth) | OAuth sign-in | Deploy [`oauth/`](oauth/) with Wrangler |

## Option 1: Single-file Worker

Claude can call tools. Add a custom image-generation connector and ask for an image directly in a claude.ai conversation. Claude writes the prompt, calls an OpenAI gpt-image model, and can send the original image back as a file.

This previously meant paying for the API out of pocket or running a proxy on a VPS. Eligible ChatGPT Pro and Business subscriptions now include API credits. With Cloudflare Workers' free tier, you can set up this option through browser dashboards and may be able to stay within your existing subscription and free-tier allowances.

### 1. How it works

```
claude.ai conversation
   │  HTTPS + Authorization: Bearer <token>
   ▼
Cloudflare Worker (MCP server) ──► OpenAI Images API (latest gpt-image model)
   │
   ▼
Cloudflare R2 (stores images, automatically cleans them up after seven days)
   │
   ▼
Signed download link ──► Claude downloads the original image and sends the file to the chat
```

- **MCP** (Model Context Protocol) is a protocol introduced by Anthropic that lets AI applications call external tools. A custom connector in claude.ai points to an MCP server.
- **Anthropic's servers** call the connector, so the MCP endpoint needs to be reachable over public HTTPS.
- **Cloudflare Workers** runs serverless functions on Cloudflare's infrastructure. Upload the code through the dashboard. The free tier includes 100,000 requests per day.
- **R2** is Cloudflare's object storage. GPT Image models return base64 data. The Worker decodes it, stores the images in R2, and issues expiring download links.

### 2. OpenAI API credits

Since October 28, 2026, eligible ChatGPT Pro subscribers have received monthly API credits matching their tier price ($100, $200, or $500). Eligible Business workspaces receive credits based on their paid seats. Check the current allowance and eligibility in the official guide. [OpenAI API credits benefit](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions)

- ChatGPT Plus is ineligible for this benefit.
- Your eligible paid subscription needs to be active for at least seven days. Use the same email for ChatGPT and the API account and make sure you own both the subscription or workspace and the receiving API organization.
- The credits cover the Images API. Unused monthly grants expire at the end of the billing period.
- Claim the benefit in ChatGPT under **Settings → Billing** and link your API organization.

The API organization needs to complete **Organization Verification** to access GPT Image models subject to verification. OpenAI may ask for an identity document.

Illustrative cost from the original setup: for a medium-quality 1536×1024 image using roughly 1,100 output tokens, gpt-image-2 at $30 per million output tokens works out to about three cents per image. Actual pricing and token counts vary by model and request.

### 3. Deploy

You need an OpenAI API key and a Cloudflare account. An eligible ChatGPT subscription can supply API credits. A domain managed by Cloudflare is recommended. The Worker's default `workers.dev` URL works as well.

#### 1. Create the OpenAI API key

1. On `platform.openai.com`, check that **Settings → Organization → General** shows **Verified**.
2. Create a dedicated project, such as `image-mcp`.
3. Create an API key with **Restricted** permissions and enable these permissions:
   - **Model capabilities: Write** for the `/v1/images` endpoints.
   - **Models: Read** so the Worker can look up the latest available model.
4. Set a [monthly hard spend limit](https://developers.openai.com/api/docs/guides/spend-limits) on the project. To use only the promotional balance, use an API organization with no purchased credits or auto-recharge.

#### 2. Generate two random secrets

Run this command twice.

```bash
openssl rand -hex 32
```

Use one value for `MCP_TOKEN`, the connector's access token, and the other for `DOWNLOAD_SIGNING_KEY`, which signs download links. Separate secrets keep the MCP access token out of those links.

#### 3. Create an R2 bucket

In the Cloudflare dashboard, open **R2 Object Storage → Create bucket**. Pick a name, such as `image-mcp`. In **Settings → Object lifecycle rules**, add a rule to delete objects after seven days.

Cloudflare may ask for a payment method the first time you enable R2. Usage within the free allowance costs nothing.

#### 4. Create the Worker and paste the code

Go to **Workers & Pages → Create**, choose the Hello World template, name the Worker, and select **Deploy**. Select **Edit code**, replace the template with [`worker.js`](worker.js), and deploy again.

#### 5. Bind R2 and add secrets

In the Worker's settings:

- **Bindings → Add → R2 bucket**. Set the binding name to `BUCKET` and choose the bucket you created. You can close the prompt to update the Wrangler configuration when deploying from the dashboard.
- Under **Variables and Secrets**, add three secrets:
  - `OPENAI_API_KEY`: the key created in step 1.
  - `MCP_TOKEN`: the first random value from step 2.
  - `DOWNLOAD_SIGNING_KEY`: the second random value from step 2.

Optional variables:

| Variable | Purpose |
|---|---|
| `IMAGE_VARIANT` | Preferred model variant in a generation. Defaults to `sunburst` (image quality). Use `flare` for speed. |
| `IMAGE_MODEL` | Pin a specific model. Leave unset for automatic selection. |
| `DOWNLOAD_TTL_HOURS` | Download link lifetime in hours, 72 by default. |

#### 6. Add a custom domain

In **Settings → Domains & Routes → Add → Custom domain**, enter a hostname such as `img.example.com`.

Open `https://img.example.com/` in your browser and check for `image-official MCP is running.`.

#### 7. Add the connector in claude.ai

Under **Customize → Connectors**, add a custom connector using these settings:

- **URL**: `https://img.example.com/mcp`
- **Authentication**: **No sign in**
- **Request header**: `Authorization`, with the value `Bearer <your MCP_TOKEN>` and one space after `Bearer`

Save the connector, start a new conversation so Claude loads the tool list, and ask it to generate an image.

### 4. Available tools

| Tool | What it does | Uses image API credits |
|---|---|---|
| `generate_image` | Generate an image from a prompt | Yes |
| `edit_image` | Edit with one or more reference images | Yes |
| `create_upload_url` | Create a link to upload your own reference image | No |
| `get_image` | Get a fresh signed download link for an image | No |
| `list_models` | See the available models and the default model | No |

The Worker queries `/v1/models` to choose the latest available gpt-image model. The original deployment selected `gpt-image-2.6-sunburst`. The Worker can select later releases automatically. Use `extra_params` for new upstream parameters.

### 5. Troubleshooting for the single-file Worker

1. **Use runtime model discovery.** The first version pinned `gpt-image-2` and fell two generations behind.
2. **Claude says “Couldn't reach.”** Claude probes the endpoint for OAuth. This option uses a 401 without `WWW-Authenticate` and returns 404 from unknown paths, including OAuth discovery paths. These responses tell Claude to use the configured request header.
3. **Keep the token in the request header.** URLs can appear in screenshots, recordings, browser history, and access logs. Use the connector's request-header settings for the token.
4. **Large base64 responses use CPU.** A 3.3 MB PNG worked in the original test. Time spent waiting for OpenAI is excluded from the Worker CPU count. JPEG or WebP uses less CPU for large responses. The paid Workers plan has a higher CPU allowance.
5. **Start a new conversation to see newly added tools.** Claude loads the tool list at the start of a conversation.

### 6. Security

- The MCP endpoint checks the Bearer token with a constant-time comparison.
- Download links use HMAC signatures with expiration times and a signing key separate from the MCP token. Invalid or expired links return 403.
- Upload links last 15 minutes and accept a single successful upload of up to 20 MB.
- An R2 lifecycle rule deletes images after seven days.
- The API key has only the required image-generation permissions. The project uses a spend limit.

## Option 2: OAuth

Use this option to sign in from Claude. The Worker runs Cloudflare's stateless Agents SDK MCP handler and OAuth Provider. A dedicated KV namespace holds OAuth state. Image generation, editing, signed uploads, and downloads continue to use R2.

### 1. Set up Cloudflare resources

Run these commands in the cloned repository. Wrangler opens a browser to sign in to Cloudflare.

```bash
cd oauth
npm ci
npx wrangler login
npx wrangler kv namespace create image-mcp-oauth
```

Edit [`oauth/wrangler.jsonc`](oauth/wrangler.jsonc). Set the Worker name, the namespace ID for `OAUTH_KV`, the R2 bucket name for `BUCKET`, and `PUBLIC_ORIGIN` to the exact HTTPS origin you will assign to the Worker, for example `https://img.example.com`. Configure a seven-day object lifecycle rule on the bucket. If you have an existing deployment, you can reuse its bucket, objects, and lifecycle rule.

### 2. Configure secrets and deploy

For a fresh deployment, create a private `.dev.vars` file inside `oauth/` and replace the sample values. Use a password manager to generate an independent strong password and signing key. `AUTH_PASSWORD` needs at least 16 characters. Keep the file out of version control.

```dotenv
OPENAI_API_KEY=your-OpenAI-API-key
DOWNLOAD_SIGNING_KEY=your-random-signing-key
AUTH_PASSWORD=your-random-login-password
```

```bash
npx wrangler deploy --secrets-file .dev.vars
```

When upgrading an existing Worker, you can include only the new `AUTH_PASSWORD` in `--secrets-file` to retain the Worker's existing `OPENAI_API_KEY` and `DOWNLOAD_SIGNING_KEY`. In the Cloudflare dashboard, add the custom domain under **Settings → Domains & Routes** and verify that it is reachable over public HTTPS. Once the OAuth connection works, you can remove the old domain binding and the old Worker's `MCP_TOKEN`. Links to the old hostname stop working after detachment. For images still in R2, `get_image` can issue a fresh signed link. [Cloudflare secrets documentation](https://developers.cloudflare.com/workers/configuration/secrets/)

### 3. Sign in from Claude

1. In Claude, go to **Customize → Connectors → Add custom connector**.
2. Enter the complete URL, such as `https://img.example.com/mcp`.
3. Set **Authentication** to **Sign in now** and **OAuth client** to **Use Claude's published identity**. Leave request headers blank.
4. On the authorization page, check the client name and redirect address, enter `AUTH_PASSWORD`, and approve access. Enable the connector in a new conversation.

The OAuth Worker publishes standard discovery metadata and uses the `WWW-Authenticate` response header to advertise the sign-in flow. Signed links can be opened directly until their own expiration. [Claude connector documentation](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

### Optional dynamic client registration (DCR)

By default, the only supported **OAuth client** option in Claude is **Use Claude's published identity** (CIMD). To enable DCR, set `ENABLE_DCR` to `"true"` in [`oauth/wrangler.jsonc`](oauth/wrangler.jsonc) and redeploy the Worker. Then select **Register automatically** under **OAuth client** in Claude.

### Image parameters and verification

- `generate_image` and `edit_image` accept `n`, which defaults to 1. Specify it only when the user explicitly asks for multiple images. The server caps integers above 4 at 4. Multiple images default to WebP when the format is omitted.
- Each image is stored separately and returned with its own `image_id` and signed link. The server controls the requested model and count so `extra_params` cannot override them.
- Use `get_image` to issue another link while the image is still in R2. Download links last 72 hours by default. An upload link lasts 15 minutes and accepts a single successful upload of up to 20 MB.
- In `oauth/`, run `npm run check` to execute tests and verify the bundle. Use `npm test` to run just the tests. After deploying, connect MCP Inspector to `/mcp` over HTTP. Check for a 401 with an authentication challenge before sign-in and inspect the tool list after authenticating. Call `list_models` for a smoke test. [MCP Inspector documentation](https://modelcontextprotocol.io/docs/tools/inspector)

## Community

[![LINUX DO](https://img.shields.io/badge/LINUX%20DO-%E5%8F%8B%E6%83%85%E9%93%BE%E6%8E%A5-0A7CFF)](https://linux.do)

This project recognizes and links to the LINUX DO community.

## License

MIT
