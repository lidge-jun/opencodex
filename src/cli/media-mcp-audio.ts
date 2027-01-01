import { isAbsolute } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { signalWithTimeout } from "../lib/abort";
import { geminiAudioType } from "../lib/audio-format";
import { GEMINI_TRANSCRIPTION_MODEL, LIST_FIELD_MODELS } from "../lib/transcription-models";
import { apiKeyStatus } from "../server/api-key-budgets/policy";
import { readAudioFile } from "./access-audio-input";
import { readBoundedDataJson, redactSelectedKey, type DataClientDeps } from "./access-data-client";
import { failed, mediaProxyConfig, mediaProxyTarget } from "./media-mcp-target";
import { CliUsageError } from "./runtime-api";

export const TRANSCRIBE_INSTRUCTIONS = "Use transcribe_audio whenever a task needs the words in a local recording. The user does not have to name a model.";

const transcript = z.object({ text: z.string() });
const refusal = z.object({ error: z.object({ message: z.string() }) });

/** `models` are the transcription models the MCP host allowed; the first is the default. */
export function registerTranscribeTool(server: McpServer, models: string[], deps: DataClientDeps, shutdown: AbortSignal): void {
  let busy = false;
  server.registerTool("transcribe_audio", {
    description: "Turn speech in a local audio file into text via the local OpenCodex proxy. Use it when a task needs what is said in a recording. "
      + `Takes WAV, MP3, M4A, FLAC, Ogg or WebM up to 25 MB, and AAC or AIFF with ${GEMINI_TRANSCRIPTION_MODEL}. Split larger files first. `
      + "Sends the file to the model's provider and may incur charges. Never retry automatically.",
    inputSchema: z.strictObject({
      path: z.string().min(1).max(4096).describe("Absolute path of the audio file."),
      model: z.enum(models).optional().describe(`Leave out to use ${models[0]}.`),
      language: z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/).optional().describe("Spoken language, such as ko or en-US. Leave out to detect it."),
      keywords: z.array(z.string().trim().min(1).max(200).regex(/^[^<>\r\n]+$/)).max(100).optional()
        .describe("Names and terms to spell correctly, for models that take them."),
    }),
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input, extra) => {
    if (busy) return failed("A transcription is already in progress.");
    if (!isAbsolute(input.path)) return failed("Pass the absolute path of the audio file.");
    const model = input.model ?? models[0]!;
    const lists = LIST_FIELD_MODELS.has(model);
    if (input.keywords?.length && !lists) return failed(`${model} does not take keywords.`);
    busy = true;
    const deadline = signalWithTimeout(180_000, AbortSignal.any([extra.signal, shutdown]));
    const { signal } = deadline;
    let response: Response | undefined;
    let failure = "The audio file could not be read. Nothing was sent.";
    try {
      const file = await readAudioFile(input.path, signal);
      // The path comes from a model: a photo, document or other file must not leave this machine through it.
      const type = await geminiAudioType(file);
      const geminiOnly = type === "audio/aac" || type === "audio/aiff";
      if (!type || (geminiOnly && model !== GEMINI_TRANSCRIPTION_MODEL)) {
        return failed("The file is not a supported audio format. Nothing was sent.");
      }
      failure = "This OpenCodex home has no running local proxy. Nothing was sent.";
      const config = mediaProxyConfig();
      if (typeof config === "string") return failed(config);
      // The transcription route asks for a key even on loopback, so its usage stays attributable. A token
      // in this process's environment may not be the one the proxy was started with, so it is not used.
      const key = config.apiKeys?.find(entry => entry.key.trim() && apiKeyStatus(entry) === "active")?.key.trim();
      if (!key) return failed("Transcription needs an active OpenCodex API key. Ask the user to run: ocx access key create");
      const target = await mediaProxyTarget(config, deps, signal);
      if (typeof target === "string") return failed(target);
      const form = new FormData();
      form.set("file", file);
      form.set("model", model);
      if (input.language) form.set(lists ? "languages[]" : "language", input.language);
      for (const keyword of input.keywords ?? []) form.append("keywords[]", keyword);
      failure = "No usable transcript received. Check the local proxy and usage before retrying. The request may have been billed.";
      response = await (deps.fetchImpl ?? fetch)(new URL("/v1/audio/transcriptions", target.origin), {
        method: "POST", body: form, headers: { "x-opencodex-api-key": key },
        // The key and the recording stay on this machine even when the environment names an HTTP proxy.
        proxy: false, credentials: "omit", redirect: "error", signal,
      });
      const json = readBoundedDataJson(response, { maxBytes: 2 * 1024 * 1024, signal });
      if (!response.ok) {
        const reason = refusal.safeParse(await json.catch(() => undefined)).data?.error.message.slice(0, 300) ?? "";
        return failed(redactSelectedKey(`Transcription route returned HTTP ${response.status}. ${reason}`.trim(), key));
      }
      const { text } = transcript.parse(await json);
      return { content: [{ type: "text", text: text.trim() ? redactSelectedKey(text, key) : "(No speech was recognized.)" }] };
    } catch (error) {
      return failed(error instanceof CliUsageError ? error.message : failure);
    } finally {
      if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
      deadline.cleanup();
      busy = false;
    }
  });
}
