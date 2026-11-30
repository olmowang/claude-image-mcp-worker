import { OAuthAuthorizationServer, OAuthResourceServer } from "@cloudflare/workers-oauth-provider";
import { Server } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { authorize, checkRateLimit } from "./auth.js";
import { INSTRUCTIONS, TOOLS, callTool, handlePublicRequest } from "./images.js";

const MCP_PATH = "/mcp";
const AUTHORIZE_PATH = "/authorize";
const REGISTRATION_PATH = "/oauth/register";
const RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = env.PUBLIC_ORIGIN;
    if (!origin || url.origin !== origin) return new Response("Not found", { status: 404 });
    const path = url.pathname;
    if (!path.startsWith("/.well-known/") && path !== MCP_PATH && path !== AUTHORIZE_PATH && !path.startsWith("/oauth/")) {
      return handlePublicRequest(request, env);
    }

    const resource = `${origin}${MCP_PATH}`;
    const enableDcr = env.ENABLE_DCR === "true";
    const issuer = new OAuthAuthorizationServer({
      issuer: origin,
      resources: [resource],
      defaultResource: resource,
      ...(enableDcr ? { clientRegistrationEndpoint: REGISTRATION_PATH } : {}),
      clientIdMetadataDocumentEnabled: true,
      accessTokenTTL: 60 * 60,
    });

    if (path === MCP_PATH || path === RESOURCE_METADATA_PATH) {
      const server = new OAuthResourceServer({
        resourceMetadata: { resource, authorization_servers: [origin] },
        validateToken: (runtimeEnv) => (audience, token) => issuer.validateToken(audience, token, runtimeEnv),
        handler: { fetch: mcpFetch },
      });
      return server.fetch(request, env, ctx);
    }
    if (path === AUTHORIZE_PATH) return authorize(request, env, issuer.getOAuthApi(env));
    if (enableDcr && path === REGISTRATION_PATH && request.method === "POST") {
      const limited = await checkRateLimit(request, env, "registration");
      if (limited) return limited;
    }
    return (await issuer.fetch(request, env, ctx)) ?? new Response("Not found", { status: 404 });
  },
};

function mcpFetch(request, env, ctx) {
  const handle = createMcpHandler(() => {
    const server = new Server({ name: "image-official", version: "2.0.0" }, {
      instructions: INSTRUCTIONS,
      capabilities: { tools: {} },
    });
    server.setRequestHandler("tools/list", () => ({ tools: TOOLS }));
    server.setRequestHandler("tools/call", async ({ params }) => {
      try {
        const result = await callTool(params.name, params.arguments ?? {}, env, env.PUBLIC_ORIGIN);
        return { content: [{ type: "text", text: result }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Image tool failed.";
        return { isError: true, content: [{ type: "text", text: message }] };
      }
    });
    return server;
  }, { route: MCP_PATH });
  return handle(request, env, ctx);
}
