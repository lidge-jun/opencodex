import { readBoundedCodexConfig } from "./bounded-config-reader";
import { OCX_PROVIDER_CAPABILITIES_LINE, resolveCodexProviderDisplayName } from "./config-toml";
import { validateCodexRoutingTarget } from "./routing-target";
import { OCX_ROUTING_MARKER_LINE, OCX_SECTION_MARKER } from "../injected-marker";
import { tomlString } from "../paths";

const literal = (line: string): string => line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\n";
const optional = (...alternatives: string[]): string => "(?:" + alternatives.join("|") + ")?";
/** A quoted value. isWrittenByUs looks at what is in it. */
const text = (name: string): string => String.raw`(?<${name}>"(?:[^"\\\n]|\\.)*")`;
const CATALOG = "model_catalog_json = " + text("catalog");
const features = (value: string): string => "\n" + literal("[features]") + `fast_mode = ${value}\n`;
const FEATURES = features("(?:true|false)");
const route = (scheme: string): string => String.raw`"(?<url>${scheme}://[^\s"\\]+)"`;

/** Written while a target needs no provider table. Without the features its last line has no end. */
const FALLBACK_FILE = new RegExp("^"
  + literal("# OpenCodex proxy fallback config (Design B)")
  + String.raw`# Root override that points Codex's built-in openai provider at the proxy on (?<host>\S+)\.\n`
  + literal("# Merge these root keys into ~/.codex/config.toml manually if auto-injection was removed.")
  + "openai_base_url = " + route("https?") + optional("\n" + CATALOG) + optional("\n" + FEATURES) + "$");

/** Written while it needs one. "rest" is what follows the root keys. */
const named = (host: string, rest: string): RegExp => new RegExp("^"
  + literal("# OpenCodex proxy profile — use with: codex --profile opencodex")
  + `# Routes all model requests through the opencodex proxy at (?<host>${host})\n`
  + literal('model_provider = "opencodex"') + optional(CATALOG + "\n") + rest + "$");
const table = (marker: string, name: string, scheme: string, admission: string): string =>
  "\n" + literal(marker) + literal("[model_providers.opencodex]") + "name = " + name + "\nbase_url = " + route(scheme) + "\n"
  + literal('wire_api = "responses"') + admission + optional(literal("supports_websockets = true"));
const LOGIN = literal("requires_openai_auth = true");
/** With an admission token, for client compaction, or for a Desktop without a login. Only one of the three has no login. */
const ADMISSION = "(?:" + LOGIN + optional(literal('env_key = "OPENCODEX_API_AUTH_TOKEN"')) + "|" + literal("requires_openai_auth = false") + ")";

/** One entry per form a release wrote. Lines that never occurred together are not a form. */
const GENERATED_FILES: readonly RegExp[] = [
  FALLBACK_FILE,
  // Until c29ee783ed the profile had the root keys alone and could only name this machine.
  named("localhost:[0-9]+", optional(features("true"))),
  // Until 59964ad775 the token went into a header.
  named(String.raw`\S+`, optional(FEATURES) + table(OCX_SECTION_MARKER, '"OpenCodex Proxy"', "http",
    LOGIN + optional(literal('env_http_headers = { "x-opencodex-api-key" = "OPENCODEX_API_AUTH_TOKEN" }')))),
  // Until 9880c3cad2 the marker did not name the undo command.
  named(String.raw`\S+`, optional(FEATURES) + table(OCX_SECTION_MARKER, text("label"), "https?", ADMISSION)),
  // Since 8ef15263e6 with the capabilities.
  named(String.raw`\S+`, optional(FEATURES) + table(OCX_ROUTING_MARKER_LINE, text("label"), "https?", ADMISSION)
    + optional(literal(OCX_PROVIDER_CAPABILITIES_LINE))),
];

/**
 * Whether a value is spelled as tomlString spells it, and one "accepts" lets through. Any other spelling was typed by
 * someone.
 */
function isWrittenByUs(raw: string | undefined, accepts: (value: string) => boolean): boolean {
  if (raw === undefined) return true;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "string" && tomlString(value) === raw && accepts(value);
  } catch { return false; }
}

/**
 * Whether OpenCodex would route to the URL, and the comment above names its host. The URL has the host as it was
 * configured. The comment has it like that in earlier releases, and as a URL is normally spelled in this one.
 */
function isOurRoute(url: string | undefined, host: string | undefined): boolean {
  // The first releases wrote a profile without the provider table, and so without a URL. The comment still names the host.
  const baseUrl = url ?? `http://${host}/v1`;
  const written = /^https?:\/\/([^/?#@]+)\/v1$/.exec(baseUrl)?.[1];
  if (written === undefined) return false;
  try {
    validateCodexRoutingTarget({ baseUrl, requiresAdmissionToken: false, tokenEnv: "OPENCODEX_API_AUTH_TOKEN" });
    return written === host || new URL(baseUrl).host === host;
  } catch { return false; }
}

/**
 * Whether opencodex.config.toml holds nothing but what a release of OpenCodex writes there.
 *
 * Without a journal the content is the only evidence of whose the file is, and restore deletes it on this answer. So the
 * whole file has to be one of the templates, byte by byte: a key, comment or table of the user, also one an injection
 * carried over, makes it theirs, and so does another empty line. Restore and its preview both ask here, through isGeneratedCodexProfileFile.
 *
 * An edit that ends in another file OpenCodex writes, such as the other fast_mode or a form without an optional line,
 * cannot be told apart. The next injection replaces such an edit too (buildProfileFileForTarget).
 */
export function isGeneratedCodexProfile(content: string | null): boolean {
  if (content === null) return false;
  return GENERATED_FILES.some(form => {
    const found = form.exec(content);
    return found !== null
      && isOurRoute(found.groups?.url, found.groups?.host)
      && isWrittenByUs(found.groups?.catalog, path => path !== "")
      && isWrittenByUs(found.groups?.label, label => resolveCodexProviderDisplayName(label) === label);
  });
}

/**
 * The same for the file "content" was read from. The usual read turns bytes that are no text into U+FFFD, so a file with
 * that character is read again in a way that refuses them.
 */
export function isGeneratedCodexProfileFile(path: string, content: string | null): boolean {
  if (content === null || !isGeneratedCodexProfile(content)) return false;
  if (!content.includes("\ufffd")) return true;
  try { return readBoundedCodexConfig(path, { strictUtf8: true }) === content; }
  catch { return false; }
}
