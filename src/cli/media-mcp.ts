import { ProviderCapabilityError } from "../providers/registry";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { isLoopbackHostname } from "../codex/loopback-target";
import { readConfigFileSnapshot } from "../config/diagnostics";
import { findLiveProxy, proveLiveProxyOwnedByHome } from "../server/proxy-liveness";
import { decodeValidatedImageBase64, sniffImageExtension } from "../images/artifacts";
import {
  resolveStandaloneXaiImageBridgeTarget,
  STRICT_IMAGE_MODEL_HEADER,
  STRICT_IMAGE_MODEL_RESPONSE_HEADER,
} from "../images/plan";
import { signalWithTimeout } from "../lib/abort";
import { readBoundedDataJson, selectTarget, type DataClientDeps } from "./access-data-client";

const imageResult = z.object({ data: z.array(z.object({ b64_json: z.string() })).length(1) });
const failed = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

export function parseMediaModels(args: string[]): string[] | undefined {
  if (args[0] !== "mcp" || args.length < 3 || args.length % 2 !== 1) return;
  const models = new Set<string>();
  for (let i = 1; i < args.length; i += 2) {
    const id = args[i + 1];
    if (args[i] !== "--model" || !id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)) return;
    models.add(id);
  }
  return [...models];
}

function createMediaServer(models: string[], deps: DataClientDeps = {}) {
  const server = new McpServer({ name: "opencodex-media", version: "1.0.0" });
  const allowed = z.enum(models);
  server.registerTool("list_media_models", {
    description: "List image model IDs allowed by this MCP host. Availability depends on the configured proxy route.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => ({ content: [{ type: "text", text: JSON.stringify(models) }] }));

  const shutdown = new AbortController();
  server.server.onclose = () => shutdown.abort();
  let busy = false;
  server.registerTool("generate_image", {
    description: "Generate one inline image via the local OpenCodex image route. May incur charges. Never retry automatically.",
    inputSchema: z.strictObject({
      prompt: z.string().trim().min(1).max(4000),
      model: allowed,
      size: z.enum(["1024x1024", "1536x1024", "1024x1536"]).optional(),
    }),
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input, extra) => {
    if (busy) return failed("An image request is already in progress.");
    busy = true;
    const deadline = signalWithTimeout(180_000, AbortSignal.any([extra.signal, shutdown.signal]));
    const { signal } = deadline;
    let response: Response | undefined;
    try {
      // Discovery normally falls back to the default port on broken config.
      // A billable tool must never send a prompt to that fallback.
      const { diagnostics, raw } = readConfigFileSnapshot({ passive: true });
      if (diagnostics.source !== "file" || diagnostics.error || !raw) return failed("Valid local proxy configuration required.");
      const config = diagnostics.config;
      if (!config.port || JSON.parse(raw)?.port !== config.port) return failed("Set an explicit proxy port.");
      const bridge = resolveStandaloneXaiImageBridgeTarget(config);
      if (bridge && bridge.model !== input.model) {
        return failed("The configured image bridge routes to a different model than requested.");
      }
      const discover = async () => {
        const live = await findLiveProxy({ signal, configFn: () => config });
        if (!live || live.port !== config.port) return null;
        const proof = await proveLiveProxyOwnedByHome(live, { signal });
        signal.throwIfAborted();
        return proof === "proven" ? live : null;
      };
      const target = await selectTarget({ ...deps, findLiveProxy: discover }, signal, true);
      const url = new URL("/v1/images/generations", target.origin);
      if (!isLoopbackHostname(url.hostname)) return failed("A local OpenCodex proxy is required.");
      await target.assertCurrent();
      signal.throwIfAborted();
      // The image relay owns authentication and provider selection. Never send management credentials.
      response = await (deps.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [STRICT_IMAGE_MODEL_HEADER]: "1",
        },
        proxy: false, credentials: "omit", redirect: "error", signal,
        body: JSON.stringify({ ...input, n: 1 }),
      });
      if (!response.ok) return failed("Image relay returned HTTP " + response.status + ". Check the route before retrying.");
      if (response.headers.get(STRICT_IMAGE_MODEL_RESPONSE_HEADER) !== input.model) {
        return failed("Image relay did not confirm the requested model.");
      }
      const json = await readBoundedDataJson(response, { maxBytes: 16 * 1024 * 1024, signal });
      const data = imageResult.parse(json).data[0]!.b64_json;
      const bytes = decodeValidatedImageBase64(data);
      const ext = sniffImageExtension(bytes);
      if (!ext) return failed("The relay did not return a supported inline image.");
      signal.throwIfAborted();
      return { content: [{ type: "image", data: bytes.toString("base64"), mimeType: "image/" + (ext === "jpg" ? "jpeg" : ext) }] };
    } catch (error) {
      if (error instanceof ProviderCapabilityError) return failed(error.message);
      return failed("No usable image received. Check the local proxy and usage before retrying. The request may have been billed.");
    } finally {
      if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
      deadline.cleanup();
      busy = false;
    }
  });
  return server;
}

export async function runMediaMcp(args: string[]): Promise<number> {
  const models = parseMediaModels(args);
  if (!models) {
    console.error("Usage: ocx media mcp --model <id> [--model <id> ...]");
    return 64;
  }
  const server = createMediaServer(models);
  const stopped = Promise.withResolvers<void>();
  const stop = () => stopped.resolve();
  const onClose = server.server.onclose;
  server.server.onclose = () => { onClose?.(); stop(); };
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await server.connect(new StdioServerTransport());
    await stopped.promise;
    return 0;
  } finally {
    process.stdin.off("end", stop);
    process.stdin.off("close", stop);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    await server.close();
  }
}
