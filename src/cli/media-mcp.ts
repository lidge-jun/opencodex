import { ProviderCapabilityError } from "../providers/registry";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { decodeValidatedImageBase64, sniffImageExtension } from "../images/artifacts";
import {
  resolveStandaloneXaiImageBridgeTarget,
  STRICT_IMAGE_MODEL_HEADER,
  STRICT_IMAGE_MODEL_RESPONSE_HEADER,
} from "../images/plan";
import { signalWithTimeout } from "../lib/abort";
import { TRANSCRIPTION_MODELS } from "../lib/transcription-models";
import { readBoundedDataJson, type DataClientDeps } from "./access-data-client";
import { registerTranscribeTool, TRANSCRIBE_INSTRUCTIONS } from "./media-mcp-audio";
import { failed, mediaProxyConfig, mediaProxyTarget } from "./media-mcp-target";
import { estimateMediaCost } from "../usage/media-cost";
import { takeOption } from "./runtime-api";

const imageResult = z.object({ data: z.array(z.object({ b64_json: z.string() })).length(1), usage: z.unknown().optional() });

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
  const audioModels = models.filter(model => TRANSCRIPTION_MODELS.has(model));
  const imageModels = models.filter(model => !TRANSCRIPTION_MODELS.has(model));
  const server = new McpServer(
    { name: "opencodex-media", version: "1.0.0" },
    audioModels.length > 0 ? { instructions: TRANSCRIBE_INSTRUCTIONS } : undefined,
  );
  server.registerTool("list_media_models", {
    description: "List image and transcription model IDs allowed by this MCP host. Availability depends on the configured proxy route.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => ({ content: [{ type: "text", text: JSON.stringify(models) }] }));

  const shutdown = new AbortController();
  server.server.onclose = () => shutdown.abort();
  if (audioModels.length > 0) registerTranscribeTool(server, audioModels, deps, shutdown.signal);
  if (imageModels.length > 0) registerImageTool(server, imageModels, deps, shutdown.signal);
  return server;
}

function registerImageTool(server: McpServer, models: string[], deps: DataClientDeps, shutdown: AbortSignal): void {
  let busy = false;
  server.registerTool("generate_image", {
    description: "Generate one inline image via the local OpenCodex image route. May incur charges. Never retry automatically.",
    inputSchema: z.strictObject({
      prompt: z.string().trim().min(1).max(4000),
      model: z.enum(models),
      size: z.enum(["1024x1024", "1536x1024", "1024x1536"]).optional(),
    }),
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input, extra) => {
    if (busy) return failed("An image request is already in progress.");
    busy = true;
    const deadline = signalWithTimeout(180_000, AbortSignal.any([extra.signal, shutdown]));
    const { signal } = deadline;
    let response: Response | undefined;
    try {
      const config = mediaProxyConfig();
      if (typeof config === "string") return failed(config);
      const bridge = resolveStandaloneXaiImageBridgeTarget(config);
      if (bridge && bridge.model !== input.model) {
        return failed("The configured image bridge routes to a different model than requested.");
      }
      const target = await mediaProxyTarget(config, deps, signal);
      if (typeof target === "string") return failed(target);
      // The image relay owns authentication and provider selection. Never send management credentials.
      response = await (deps.fetchImpl ?? fetch)(new URL("/v1/images/generations", target.origin), {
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
      const result = imageResult.parse(json);
      const data = result.data[0]!.b64_json;
      const bytes = decodeValidatedImageBase64(data);
      const ext = sniffImageExtension(bytes);
      if (!ext) return failed("The relay did not return a supported inline image.");
      signal.throwIfAborted();
      const estimate = input.model.startsWith("gpt-image-") ? estimateMediaCost(input.model, result.usage) : undefined;
      return {
        content: [{ type: "image", data: bytes.toString("base64"), mimeType: "image/" + (ext === "jpg" ? "jpeg" : ext) }],
        ...(estimate ? { _meta: { "opencodex/mediaCost": estimate } } : {}),
      };
    } catch (error) {
      if (error instanceof ProviderCapabilityError) return failed(error.message);
      return failed("No usable image received. Check the local proxy and usage before retrying. The request may have been billed.");
    } finally {
      if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
      deadline.cleanup();
      busy = false;
    }
  });
}

function mediaCost(args: string[]): number {
  try {
    const model = takeOption(args, "--model");
    const raw = takeOption(args, "--usage");
    if (model && raw && raw.length <= 16_384 && !args.length) {
      const estimate = estimateMediaCost(model, JSON.parse(raw));
      if (estimate) {
        console.log(JSON.stringify(estimate));
        return 0;
      }
    }
  } catch {
    // Never echo a possibly sensitive payload.
  }
  console.error("Expected a supported model and complete usage: ocx media cost --model <id> --usage <json>");
  return 1;
}

export async function runMediaMcp(args: string[]): Promise<number> {
  if (args[0] === "cost") return mediaCost(args.slice(1));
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
