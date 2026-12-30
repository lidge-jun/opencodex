import type { TFn, TKey } from "./i18n/translation-context";

const PROVIDER_ICON_ALIASES: Record<string, string> = {
  anthropic: "claude-color.svg",
  anthropic2: "claude-green.svg",
  "anthropic-apikey": "claude-color.svg",
  "claude-cli": "claude-color.svg",
  "azure-openai": "openai.svg",
  chatgpt: "openai.svg",
 "cloudflare-ai-gateway": "cloudflare-ai-gateway-color.svg",
  "cloudflare-workers-ai": "cloudflare-ai-gateway-color.svg",
  cline: "cline-color.svg",
  "cline-pass": "cline-color.svg",
  "command-code": "commandcode-color.svg",
  commandcode: "commandcode-color.svg",
  cursor: "cursor-color.svg",
  "cursor-acp": "cursor-color.svg",
  "mistral-vibe-acp": "mistral-color.svg",
  deepseek: "deepseek-color.svg",
  "dsh-account": "deepseek-color.svg",
  "workbuddy-ai": "workbuddy-color.svg",
  opendesign: "opendesign.svg",
  devin: "devin.svg",
  firepass: "firepass-color.svg",
  fireworks: "fireworks-color.svg",
  github: "github-copilot-color.svg",
  "github-copilot": "copilot-color.svg",
  "m365-copilot": "copilot-color.svg",
  "gitlab-duo": "gitlab-duo-color.svg",
  google: "gemini-color.svg",
  "google-antigravity": "antigravity-color.svg",
  "antigravity-acp": "antigravity-color.svg",
  "google-vertex": "gemini-color.svg",
  groq: "groq-color.svg",
  huggingface: "huggingface-color.svg",
  kimi: "kimi-color.svg",
  "kimi-code": "kimi-color.svg",
  "kimi-responses": "kimi-color.svg",
  kiro: "kiro-color.svg",
  "lm-studio": "lm-studio-color.svg",
  "meta-model": "meta.svg",
  "meta-muse": "meta.svg",
  mistral: "mistral-color.svg",
  minimax: "minimax.svg",
  "minimax-cn": "minimax.svg",
  moonshot: "moonshot-color.svg",
  nvidia: "nvidia-color.svg",
  ollama: "ollama-color.svg",
  "ollama-cloud": "ollama-color.svg",
  openai: "openai.svg",
  "openai-apikey": "openai.svg",
  "codex-app-server": "openai.svg",
  "opencode-free": "opencode.svg",
  "opencode-go": "opencode.svg",
  "opencode-zen": "opencode.svg",
  openrouter: "openrouter-color.svg",
  opengateway: "opengateway.svg",
  opper: "opper.svg",
  qianfan: "qianfan-color.svg",
  qoder: "qoder.svg",
  "qoder-cn": "qoder.svg",
  alibaba: "alibaba-color.svg",
  "alibaba-token-plan": "alibaba-color.svg",
  "alibaba-token-plan-intl": "alibaba-color.svg",
  baseten: "baseten.svg",
  bizrouter: "bizrouter.svg",
  cerebras: "cerebras.svg",
  crusoe: "crusoe.svg",
  deepinfra: "deepinfra.svg",
  digitalocean: "digitalocean.svg",
  featherless: "featherless.svg",
  hyperbolic: "hyperbolic.svg",
  kilo: "kilo.svg",
  nanogpt: "nanogpt.svg",
  nebius: "nebius.svg",
  neuralwatt: "neuralwatt.svg",
  nous: "nous.svg",
  novita: "novita.svg",
  orcarouter: "orcarouter.svg",
  "orcarouter-oauth": "orcarouter.svg",
  packycode: "packycode.svg",
  tokenlab: "tokenlab.svg",
  parallel: "parallel.svg",
  sambanova: "sambanova.svg",
  scaleway: "scaleway.svg",
  stepfun: "stepfun-color.svg",
  siliconflow: "siliconflow.svg",
  synthetic: "synthetic.svg",
  together: "together.svg",
  umans: "umans.svg",
  venice: "venice.svg",
  vultr: "vultr.svg",
  litellm: "litellm.svg",
  zenmux: "zenmux.svg",
  zai: "zai.svg",
  "zhipu-bigmodel": "zai.svg",
  "zhipu-bigmodel-coding": "zai.svg",
  "qwen-cloud": "qwen-portal-color.svg",
  "vercel-ai-gateway": "vercel-ai-gateway-color.svg",
  vllm: "vllm-color.svg",
  xai: "grok.svg",
  "grok-acp": "grok.svg",
  "grok-legacy-oauth": "grok.svg",
  "mimo-free": "xiaomi-color.svg",
  mimo: "xiaomi-color.svg",
  xiaomi: "xiaomi-color.svg",
  "xiaomi-mimo": "xiaomi-color.svg",
};

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  anthropic: "Anthropic Claude",
  "anthropic-apikey": "Anthropic Claude",
  chatgpt: "ChatGPT",
  openai: "OpenAI (Codex login)",
  "openai-apikey": "OpenAI API",
  "azure-openai": "Azure OpenAI",
  "antigravity-acp": "Antigravity CLI (ACP)",
 "cloudflare-ai-gateway": "Cloudflare AI Gateway",
  "cloudflare-workers-ai": "Cloudflare Workers AI",
  cline: "Cline",
  "cline-pass": "ClinePass",
  nvidia: "NVIDIA NIM",
  ollama: "Ollama",
  "ollama-cloud": "Ollama Cloud",
  xai: "xAI Grok",
  "mimo-free": "MiMo Free",
  xiaomi: "Xiaomi",
  cursor: "Cursor",
  "cursor-acp": "Cursor CLI (ACP)",
  "mistral-vibe-acp": "Mistral Vibe (ACP)",
  deepseek: "DeepSeek",
  zed: "Zed",
  "dsh-account": "DeepSeek Account (DSH)",
  "workbuddy-ai": "WorkBuddy AI",
  devin: "Devin",
  github: "GitHub",
  "github-copilot": "GitHub Copilot",
  "gitlab-duo": "GitLab Duo",
  openrouter: "OpenRouter",
  opengateway: "OpenGateway",
  opper: "Opper",
  "opencode-go": "OpenCode Go",
  "opencode-free": "OpenCode Free",
  "opencode-zen": "OpenCode Zen",
  orcarouter: "OrcaRouter - API",
  "orcarouter-oauth": "OrcaRouter - Auth",
  packycode: "PackyCode",
  tokenlab: "TokenLab",
  mistral: "Mistral",
  groq: "Groq",
  "meta-model": "Meta Model API",
  "meta-muse": "Muse Code",
  alibaba: "Alibaba Coding Plan",
  "alibaba-token-plan": "Alibaba Token Plan",
  "alibaba-token-plan-intl": "Alibaba Token Plan (Intl)",
  kimi: "Kimi",
  "kimi-code": "Kimi",
  "kimi-responses": "Kimi",
  moonshot: "Moonshot",
  google: "Google",
  "google-vertex": "Google Vertex",
  "lm-studio": "LM Studio",
  huggingface: "Hugging Face",
  "qwen-cloud": "Qwen Cloud",
  siliconflow: "SiliconFlow",
  stepfun: "StepFun",
  "tencent-coding-plan": "Tencent Cloud Coding Plan",
  codebuddy: "CodeBuddy",
  "codebuddy-cn": "CodeBuddy CN",
  qoder: "Qoder",
  "qoder-cn": "Qoder CN",
  "vercel-ai-gateway": "Vercel AI Gateway",
  vllm: "vLLM",
  litellm: "LiteLLM",
};

const PROVIDER_DISPLAY_NAME_KEYS: Record<string, TKey> = {
  anthropic2: "provider.name.anthropic2",
  "command-code": "provider.name.commandCodeAuth",
  commandcode: "provider.name.commandCodeApi",
  orcarouter: "provider.name.orcaRouterApi",
  "orcarouter-oauth": "provider.name.orcaRouterAuth",
  volcengine: "provider.name.volcengine",
  "volcengine-coding-plan": "provider.name.volcengineCodingPlan",
  "volcengine-agent-plan": "provider.name.volcengineAgentPlan",
};

const CATALOG_PROVIDER_IDS = new Set([
  ...Object.keys(PROVIDER_DISPLAY_NAMES),
  ...Object.keys(PROVIDER_DISPLAY_NAME_KEYS),
]);

type ProviderIconHints = {
  adapter?: string;
  baseUrl?: string;
};

function providerIconAlias(provider: string): string | undefined {
  const key = provider.toLowerCase();
  return Object.hasOwn(PROVIDER_ICON_ALIASES, key) ? PROVIDER_ICON_ALIASES[key] : undefined;
}

// The native menu bar panel embeds the same table in desktop/src-tauri/src/provider_icons.rs;
// gui/tests/provider-icons-native.test.ts keeps the two identical.
export function providerIconAliasEntries(): Array<[provider: string, file: string]> {
  return Object.entries(PROVIDER_ICON_ALIASES);
}

/** Optional hints kept for call-site compatibility; resolution is name-based for now. */
export function providerIconSrc(provider: string, _hints?: ProviderIconHints): string | undefined {
  void _hints;
  const icon = providerIconAlias(provider);
  return icon ? `/provider-icons/${icon}` : undefined;
}

const MASKED_PROVIDER_ICONS: ReadonlySet<string> = new Set([
  "cerebras.svg",
  "deepinfra.svg",
  "neuralwatt.svg",
  "nous.svg",
  "novita.svg",
  "packycode.svg",
  "tokenlab.svg",
  "opper.svg",
  "opengateway.svg",
  "siliconflow.svg",
  "synthetic.svg",
  "zenmux.svg",

  "grok.svg",
  "kimi-color.svg",
  "ollama-color.svg",
  "opencode.svg",
  "vercel-ai-gateway-color.svg",
]);

const PLATED_PROVIDER_ICONS: ReadonlySet<string> = new Set([
  "baseten.svg",
  "kilo.svg",
  "sambanova.svg",
  "venice.svg",
  "zai.svg",
]);

const DARK_PLATED_PROVIDER_ICONS: ReadonlySet<string> = new Set([
  "bizrouter.svg",
  "featherless.svg",
  "hyperbolic.svg",
  "nebius.svg",
  "parallel.svg",
  "umans.svg",
]);

/** How a provider mark must be painted so it survives both themes. */
type ProviderIconPaint = "mask" | "plate" | "dark-plate" | "image";

export function providerIconPaint(src: string | undefined): ProviderIconPaint {
  if (!src) return "image";
  const file = src.split("/").pop() ?? "";
  if (MASKED_PROVIDER_ICONS.has(file)) return "mask";
  if (PLATED_PROVIDER_ICONS.has(file)) return "plate";
  if (DARK_PLATED_PROVIDER_ICONS.has(file)) return "dark-plate";
  return "image";
}

/** Display label with proper brand casing when known; otherwise original name. */
export function formatProviderDisplayName(provider: string, t: TFn): string {
  const key = provider.toLowerCase();
  const displayNameKey = Object.hasOwn(PROVIDER_DISPLAY_NAME_KEYS, key)
    ? PROVIDER_DISPLAY_NAME_KEYS[key]
    : undefined;
  if (displayNameKey) return t(displayNameKey);
  const displayName = Object.hasOwn(PROVIDER_DISPLAY_NAMES, key)
    ? PROVIDER_DISPLAY_NAMES[key]
    : undefined;
  if (displayName) return displayName;
  // Title-case simple ids like "my-provider" without mangling mixedCase custom names.
  if (provider === key && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(provider)) {
    return provider
      .split("-")
      .map(part => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
      .join(" ");
  }
  return provider;
}

/** True for known registry/preset ids (hide ID/adapter/URL behind Advanced by default). */
export function isCatalogProviderId(provider: string): boolean {
  return CATALOG_PROVIDER_IDS.has(provider.toLowerCase());
}

/** Distinguishable lowercase-dash slug for a provider id (command-code -> commandcode-auth). */
export function providerDisplaySlug(provider: string): string {
  if (provider === "command-code") return "commandcode-auth";
  if (provider === "commandcode") return "commandcode-api";
  return provider;
}

export function formatNamespacedModelId(namespaced: string, _t: TFn): string {
  const slash = namespaced.indexOf("/");
  if (slash <= 0) return namespaced;
  const provider = namespaced.slice(0, slash);
  let model = namespaced.slice(slash + 1);
  if (provider === "command-code" || provider === "commandcode") {
    // The live catalog model id is `<vendor>/<model>` (e.g. deepseek/deepseek-v4-flash),
    // encoded as `<vendor>-<model>`; drop the duplicated `<vendor>-` prefix for display.
    const m = model.match(/^([a-z0-9]+)-([a-z0-9]+(?:-[a-z0-9]+)+)$/i);
    if (m && model.startsWith(`${m[1]}-${m[1]}-`)) model = model.slice(m[1]!.length + 1);
    return `${provider === "command-code" ? "commandcode-auth" : "commandcode-api"}/${model}`;
  }
  return namespaced;
}
