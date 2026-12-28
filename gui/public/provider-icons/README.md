Provider logo assets for the dashboard.

Sources:

- Existing baseline copied from `../cli-jaw/public/assets/providers`.
- Additional candidates copied from `devlog/_plan/260705_provider-quota-dashboard/svg-candidates`.

License/source notes for the additional candidates are recorded in
`devlog/_fin/260705_provider-quota-dashboard/21_svg_candidates.md` and its
`svg-candidates/manifest.json` (that unit has since closed, so the path is under
`_fin/` rather than `_plan/`).

Export-client marks (used by the API tab's connect rows, not the provider list):

- `cline-color.svg` — reuses the existing provider mark already tracked in this directory
  for Cline CLI; no new image was imported for the file integration.
- `commandcode-color.svg` — reuses the Command Code provider mark already tracked in this
  directory (the ⌘ mark in brand purple `#8C4EDD`, added in `b143984642`) for the Command
  Code client integration; no new image was imported.

- `pi.svg` — fetched 2026-08-02 from `https://pi.dev/favicon.svg`, the Pi
  project's own favicon, unmodified. Pi is `earendil-works/pi`
  (formerly `badlogic/pi-mono`).
- `opencode.svg` — part of the existing baseline above; the API tab reuses it as
  the OpenCode export-client mark.
- `oh-my-pi.svg` — fetched 2026-08-31 from `https://omp.sh/favicon.svg`, the Oh My Pi
  project's own favicon, unmodified. Oh My Pi is `can1357/oh-my-pi`.
- `openclaw.svg` — fetched 2026-08-31 from
  `https://raw.githubusercontent.com/openclaw/openclaw/main/ui/public/favicon.svg`,
  the OpenClaw project's own favicon, unmodified. OpenClaw is `openclaw/openclaw`.
- `deepseek-harness.svg` — fetched 2026-08-31 from
  `https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/website/public/favicon.svg`,
  unmodified. DSH is first-party DeepSeek: they publish
  `deepseek-ai/deepseek-harness` and scope its packages `@deepseek-ai/dsh-*`. This is
  the harness's own mark, deliberately not the `deepseek-color.svg` provider logo.
- `prime-agent.svg` — fetched 2026-08-31 from
  `https://raw.githubusercontent.com/PrimeIntellect-ai/prime-agent/main/assets/brand/prime-butterfly.svg`,
  unmodified (it carries its authoring editor's metadata). Prime Agent is
  `PrimeIntellect-ai/prime-agent`. It has its own mark, so `pi.svg` is not reused for
  it even though Prime reads Pi's config contract.
- `zcode.svg` — fetched 2026-08-31 from
  `https://z-cdn.chatglm.cn/z-ai/static/logo.svg`, Z.ai's own logo, unmodified (it
  carries its authoring tool's generator comment).
- `kimi-color.svg` — already in the baseline as a provider icon; the API tab reuses
  it for the Kimi Code client, which is the same Moonshot AI brand.
- `aside.svg` — extracted 2026-08-31 from the installed Aside application, module
  `Contents/Frameworks/Aside Framework.framework/Versions/1.0.825.1/Libraries/AsideAgentManager/assets/official-brand-symbol-*.js`.
  It is Aside's own brand symbol, named as such by the vendor and rendered by
  Aside's onboarding, permission, and settings surfaces. The module is a compiled
  React component rather than a file, so the single 24x24 `evenodd` path was
  lifted verbatim into a standalone SVG with its original `viewBox` and its
  `currentColor` fill; no path data was redrawn. Aside does not publish this mark
  on the web (`aside.com/favicon.svg` is a 404), so the shipping application is
  the first-party source.

- `raycast.svg` — fetched 2026-09-04 from
  `https://fz1sd71lwhbqy6sh.public.blob.vercel-storage.com/press/images/logo/raycast-logo-dark.svg`,
  the "Logo (dark)" download Raycast's own press kit (`raycast.com/press`) links.
  `raycast.com/favicon.svg` and the other conventional paths are 404s, so the
  press kit is the first-party source. Path data and the `#FF6363` fill are
  verbatim; the fixed `width`/`height` are dropped in favour of the `viewBox`,
  and the `<clipPath>` wrapper — a full-frame white `<rect>` the export tool left
  behind — is removed because the path never leaves the frame and the rect
  would read as a second ink to the mark tooling here.

- `omo.svg` — fetched 2026-09-12 from `https://omo.dev/brand/omo-mark.svg`, the
  24px header mark on omo's own site. The identical file (4021 bytes, MD5
  `c33f72d7c4612c290834ba860f644557`) is committed as
  `.github/assets/omo-icon-light.svg` in `code-yeongyu/oh-my-openagent` and
  rendered as that README's logo, which is what identifies it as the intended
  square lockup rather than an incidental asset. Note the branch: that repository's
  default branch is `dev`, so the `main` raw path 404s. Copied unmodified,
  `viewBox="0 0 1024 1024"`. Used for the `omo` client (`omo-ai@beta`).
  `omo.dev/icon.svg` was rejected for being a single `<text>O</text>` glyph, the
  same rule that sent Hermes to a trace; `omo-logo.png` is a superseded 3D
  illustration and `omo.png` a landscape screenshot. The npm tarball ships no
  image at all.

- `minimax.svg` — fetched 2026-08-31 from
  `https://raw.githubusercontent.com/MiniMax-AI/MiniMax-01/main/figures/minimax.svg`,
  MiniMax's own symbol as committed in their own model repository. The API-docs
  asset (`mintcdn.com/minimax-zh/.../logo/light.svg`) is the 129x32 horizontal
  lockup and was rejected: a wordmark in a 20px square is unreadable. This is the
  publisher's mark — MiniMax Code ships none of its own — used for the `mcode`
  client. Path data is verbatim; the Chinese-language `<title>` and layer-name
  metadata the authoring tool left behind are removed, and the gradient id
  `未命名的渐变_6` ("unnamed gradient 6") is renamed `minimax-wave` because a
  non-ASCII id collides awkwardly across inlined documents.

Two marks are TRACED rather than fetched. Their vendors publish no usable
vector, and a trace that follows the source pixels is a truer mark than a
monogram. What is still refused either way: a horizontal wordmark squeezed into
this square slot, and a full-frame silhouette plate that renders as a filled box
at 20px.

- `hermes-agent.svg` — traced 2026-08-31 from
  `NousResearch/hermes-agent` `apps/desktop/assets/icon.png` (574273 bytes,
  1024x1024 RGBA), the icon the Hermes desktop application itself ships, so this
  is the product's own mark. Two earlier candidates were rejected:
  `website/static/img/favicon.svg` is 113 bytes and its entire body is one
  `<text>` element with no path data, and `nousresearch.com/safari-pinned-tab.svg`
  opens with the full 512-unit frame as its first path, so it renders as a black
  square. Traced with
  `potrace -s --flat --turdsize 8 --alphamax 1.0 --opttolerance 0.2` over the
  mask `alpha > 128 AND mean(rgb) < 110`, which keeps the black artwork and
  discards the light plate behind it. One path, `currentColor`, squared to
  `viewBox="0 0 823 823"` by centering the 823x806 trace. Named
  `hermes-agent` rather than `hermes` because Hermes is also a provider name
  and this directory is one flat namespace.
- `devin.svg` — fetched 2026-09-12 from `https://docs.devin.ai/logo/light.svg`,
  Devin's own documentation logo, and CROPPED to its symbol. The source is a
  160x24 horizontal lockup: the three-leaf mark occupies the left 24 units and
  the `devin` wordmark starts at x=34.2, so a `viewBox="0 0 24 24"` window keeps
  the whole symbol and excludes every wordmark path. The thirteen symbol paths
  and all seven gradients are verbatim — nothing is translated, so the
  `userSpaceOnUse` gradient coordinates stay valid — and only the two wordmark
  paths are dropped. Cropping a lockup to its symbol is what `cursor-color.svg`
  and `gajae-code.svg` already do; the alternative here was a wordmark in a 20px
  box, which this file refuses.

  `devin.ai/favicon.svg` sits behind a Vercel security checkpoint that answers
  429 with an HTML page, and `cognition.ai` publishes only a raster favicon, so
  the docs site is the reachable first-party vector. Windsurf does publish
  `windsurf.com/favicon.svg` — a plated `W` — but that names the retired brand
  for a provider labelled Cognition. Multi-colour gradient, so it is drawn as an
  image and is not a candidate for the masked set. The single icon serves the
  merged `devin` provider; the former `devin-cli` row was folded into it and
  remains only as a deprecated alias, so no second mapping is needed.

- `gajae-code.svg` — traced 2026-08-31 from `Yeachan-Heo/gajae-code`
  `assets/character.png` (3190496 bytes, 1550x2048 RGBA), the mascot. No SVG
  exists upstream: `assets/` and `docs/` hold only raster, `public/` is a 404,
  the five plausible `logo.svg`/`favicon.svg` paths all 404, no published
  `@gajae-code/*` tarball at 0.15.6 contains one, and `docs/brand-assets.md`
  lists the marks as PNG. The source is a vertical lockup, so only the mascot is
  traced — rows 1650-1682 are fully transparent, which is the seam the crop uses,
  and the `gajae-code` wordmark below it is discarded. The artwork is upscaled
  pixel art, so tracing at source resolution followed every staircase and gave a
  1.3 MB file; downsampling to a 128px box (Lanczos, then a 0.6px Gaussian)
  first gives ~31 KB. Seven color layers, k-means++ seeded at 3 so the
  quantization is deterministic, painted largest-area first. The smallest layer
  is 292 px and a fixed area floor would have dropped it — it is the visor
  green, which is the feature that makes the character recognizable, so the
  floor is a fraction of the opaque area instead.

## How a mark is painted

Provenance is not the only fact that has to survive a handoff. Every mark is
drawn one of two ways, and picking wrong makes a logo vanish rather than look
slightly off:

- **image** — the `<svg>` is rendered as-is, keeping its own colors. Correct for
  anything multi-color, and for a single ink that *is* the brand.
- **mask** — the file is used as a shape and filled with the surrounding text
  color, so it follows the theme. Correct for a neutral silhouette, which would
  otherwise be invisible against one of the two surfaces.

The set lives in `gui/src/components/integration-marks.ts`. It is derived from
`MONOCHROME_CLIENT_MARKS` for export clients, plus `MASKED_NATIVE_MARKS` for rows
that have no export client to be keyed by.

Decisions that are not obvious from looking at the file:

- `grok.svg` **is masked.** One `#000000` fill on transparency measured about
  1.9:1 on the dark card surface (`rgb(48,48,48)`) — effectively gone. Masking
  does not modify xAI's file; it reads it as a shape, which is how xAI renders it
  on their own dark surfaces. 11.17:1 dark and 17.67:1 light afterwards.
- `openai.svg` **is not masked**, despite also being a single fill. That fill is
  #10A37F, OpenAI's brand green, and repainting it discards information a reader
  uses to identify the mark. Neutrality is the test, not ink count.
- `deepseek-harness.svg` **is not masked** for the same reason: #4d6bfe is
  DeepSeek blue. Its dark-theme contrast is adequate; if it ever is not, the fix
  is a surface change, not a repaint.
- `hermes-agent.svg` **is masked.** The trace is one near-black path, so it is
  invisible on `#0d1117` untinted. Nothing about the Hermes brand is carried by
  that particular black.
- `minimax.svg` and `gajae-code.svg` **are not masked.** A gradient wave and a
  seven-layer mascot respectively; masking would flatten both to one ink.
- `prime-agent.svg` **is masked.** White on transparency, so as an image it was
  invisible in light mode. This one shipped broken.
- `opencode.svg` (#211E1E) and `kimi-color.svg` (#1A1A1A) **are masked.** Both
  near-black single inks, invisible in dark mode as images. Both shipped broken
  too, which is what established the rule.
- `aside.svg` **is masked.** It already paints with `currentColor`, so it would
  follow the theme either way; masking keeps it consistent with the other
  silhouettes rather than depending on inherited color.
- `raycast.svg` **is not masked.** One ink, but that ink is #FF6363 — Raycast
  red, the same case as `openai.svg` and `deepseek-harness.svg`. Legible on both
  surfaces as an image.
- `omo.svg` **is not masked.** Two inks: an `#F4F4F4` rounded plate carrying an
  `#041617` face. The plate is opaque and covers most of the canvas, so masking
  — which reads alpha, not color — would paint a filled rounded tile and discard
  the face entirely. This is the plated case `qoder.svg` already established, and
  it is why a plated mark is not a candidate for the monochrome set however
  neutral its inks look.

Both directions are enforced in `gui/tests/integration-marks.test.ts`, including a
luminance check that fails any single-ink near-neutral mark left as an image. That
direction was missing until it caught `grok`; the same class of defect had already
shipped once for `prime`, `opencode` and `kimi`.

## Provider marks (2026-09-01)

Sourced for the providers that were rendering a coloured initial tile. Every
entry below was fetched from the vendor's own domain, taken from the registry's
`baseUrl`/`dashboardUrl` rather than guessed.

Published as SVG and committed with only comments, `<title>`/`<desc>` and
`data-name` attributes stripped:

- `digitalocean.svg` — `digitalocean.com` favicon, 32x32.
- `featherless.svg` — `featherless.ai/favicon.svg`, 256x256.
- `kilo.svg` — `kilo.ai/favicon/favicon.svg`, 32x32. Keeps its `oklch()` plate.
- `opper.svg` — supplied in PR #4823 by an Opper employee, 315x315 single-ink mark.
- `nanogpt.svg` — `nano-gpt.com/logo.svg`, 181x187, gradient.
- `nebius.svg` — `nebius.com/favicon/favicon.svg`, 96x96.
- `neuralwatt.svg` — the site's Webflow-hosted brand asset, 32x32.
- `parallel.svg` — `parallel.ai/icon.svg`, 96x96.
- `scaleway.svg` — `scaleway.com/favicon/website/favicon.svg`, 16x16.
- `synthetic.svg` — `synthetic.new/favicon.svg`, 54x54.
- `zai.svg` — `z-cdn.chatglm.cn/z-ai/static/logo.svg`, 30x30.
- `zenmux.svg` — the site's CDN-hosted brand mark, 160x160.

Traced from raster, because the vendor publishes no square SVG mark. Same
technique as `hermes-agent.svg` and `gajae-code.svg`: `potrace -s --flat` for a
single-ink silhouette, k-means colour layers (seeded at 3, largest area first)
for multi-colour art, downsampled to a 160px box first so the trace does not
follow every upscaled pixel edge.

- `cerebras.svg`, `novita.svg`, `siliconflow.svg`, `deepinfra.svg` — single-ink.
- `baseten.svg`, `hyperbolic.svg`, `sambanova.svg`, `umans.svg`, `venice.svg`,
  `vultr.svg`, `bizrouter.svg`, `orcarouter.svg` — colour-layered.
- `nous.svg` — traced from `nousresearch.com/apple-touch-icon.png` (180x180). This
  is the Nous Research company mark, distinct from `hermes-agent.svg`, which is
  the Hermes product's own icon. Attributing one to the other would be wrong even
  though the same organization ships both.

Found on a docs subdomain after the vendor's marketing site offered only a
wordmark:

- `together.svg` — `docs.together.ai/favicon.svg`, 1.07:1.
- `litellm.svg` — `docs.litellm.ai/img/logo.svg`, 1:1. The marketing site's SVGs
  are third-party model logos, not LiteLLM's own mark.

**The plate problem, recorded because the first pass shipped it.** A favicon is
usually a glyph on a filled rounded square. Tracing luminance alone captured the
square and produced a solid box: `baseten` came out 97.7% ink, `bizrouter` 89.3%.
The fix reads the border ring, takes its median colour as the plate when the ring
is uniform, and masks by distance from that colour instead of by darkness. It
found real plates behind `baseten` (#19e76e), `cerebras` (#ef5b27), `hyperbolic`
(#1a1a1a), `umans`/`bizrouter` (#000000) and `orcarouter` (#ffffff).

### Rejected, and why

- **`nousresearch.com/safari-pinned-tab.svg`** — opens with the full 512-unit
  frame as its first path, so it renders as a black square. This is the identical
  candidate the Hermes client mark rejected. The apple-touch-icon was used instead.
- **LiteLLM's marketing-site SVGs** — third-party model logos, and the favicon
  traces to a muddy blob with no legible silhouette at 19px. The docs logo was
  used instead.
- **Wordmarks refused** for `cerebras` (843x320 from Sanity CDN), `siliconflow`
  (188x28), `zhipu-bigmodel` (123x25), `vultr` (218x52), `baseten` (1001x151) and
  `chutes` (192x30). A lockup in the rail's 19px box is an illegible smear, so
  each was replaced by a traced square mark or left to the fallback.

### Still unmarked, and what was searched

Six ids keep the fallback tile. Each was probed at its registry `baseUrl` and
`dashboardUrl`, plus the vendor's docs subdomain and the conventional icon paths
(`/favicon.svg`, `/favicon.ico`, `/apple-touch-icon.png`, `/logo.svg`, `/icon.svg`):

- `chutes` — `chutes.ai` and `docs.chutes.ai` serve only the 192x30 wordmark.
- `nscale` — `nscale.com` and `docs.nscale.com` returned no icon at any path.
- `volcengine`, `volcengine-coding-plan`, `volcengine-agent-plan` — the Ark
  console's SVGs are UI glyphs rather than a product mark.
- `tencent-coding-plan` — `cloud.tencent.com` serves a 32x32 favicon whose trace
  is unreadable at 19px.

These are recorded results, not skipped work. Inventing a mark, or borrowing a
neighbouring brand's, is a misattribution that outlives the commit.

`zhipu-bigmodel` and `zhipu-bigmodel-coding` share `zai.svg`: Z.AI and BigModel
are the same company, and the mainland console publishes only the wordmark.

## Meta (2026-09-03)

- `meta.svg` — the `aria-label="Meta symbol"` inline SVG that `dev.meta.ai`
  renders in its own navigation header, read 2026-09-03 through a signed-in
  browser session. Meta publishes no square vector at the conventional paths:
  `dev.meta.ai/favicon.svg`, `/icon.svg` and `/logo.svg` all 404, and the
  site's declared icon is a 32x32 `.ico` on `static.xx.fbcdn.net`. The rendered
  header mark is therefore the first-party vector, taken from the developer
  console the two providers actually belong to.

  Path data and gradient stops are verbatim. Three normalizations: React's
  generated gradient ids (`_r_d_`, `_r_e_`, `_r_f_`) become
  `meta-mark-a/-b/-c`, because a generated id collides when several marks are
  inlined into one document — the same reason `minimax.svg` renamed its
  `未命名的渐变_6`; the presentational `height`/`width`/`role`/`aria-label`
  are dropped in favour of the `viewBox`; and `xmlns` is added so the file
  stands alone.

  Wired to both `meta-model` (the direct Meta Model API provider) and
  `meta-muse` (the Muse Code credential import). One brand, two credentials —
  the same shape as the three Alibaba ids sharing `alibaba-color.svg`.
  **Not masked:** three linear gradients in Meta brand blue
  (#0064E0 -> #0278F1), and masking flattens a gradient to a single ink.

## Qoder (2026-09-08)

- `qoder.svg` — fetched 2026-09-08 from `https://qoder.com/favIcon.svg`, the icon
  the site declares in its own `<link rel="icon" type="image/svg+xml">`. The
  conventional paths are all 404s here (`/favicon.svg`, `/icon.svg`, `/logo.svg`),
  and the lowercase spelling is one of them — the served path capitalizes the I.
  Unmodified: no comments, no `<title>`/`<desc>`, no `data-name`, `xmlns` already
  present, so nothing needed stripping.

  Corroborated four ways rather than assumed. `qoder.cn/favIcon.svg` and
  `qoder.com.cn/favIcon.svg` serve the same 73379 bytes (MD5 `95f4aecb…`), and so
  does the `logo` URL Qoder declares in its own schema.org `Organization` block
  (`img.alicdn.com/imgextra/i4/O1CN018ikLCF1sGya2c3YY4_!!6000000005740-55-tps-206-206.svg`).
  The 105x26 lockup on the marketing site is the wordmark and is refused for the
  usual reason.

  Wired to both `qoder` and `qoder-cn`. One brand on two operators — Global is
  BRIGHT ZENITH PRIVATE LIMITED, CN is 通义云启（杭州）信息技术有限公司 with
  Alibaba Cloud as co-provider — which is the `meta-model`/`meta-muse` shape, not
  a plan split. **Not masked:** an `#F3F3F3` rounded plate carrying a `#0F0D0C`
  glyph, 94.5% opaque at 160px. Both inks are neutral, so masking would collapse
  plate and glyph into the single filled box the plate problem above records.
  As an image it reads on both surfaces.

  Neither terms document prohibits this. Qoder's Terms of Service
  (`qoder.com/product-service`, updated 2026-04-29) reserve rights generally in
  §4.1 and confine §9 Intellectual Property to a complaints procedure; its only
  trademark sentence warrants the user's own marks in User Content. The CN
  agreement (`qoder.cn/product-service`, updated 2026-05-20) §五(a) reserves
  商标 rights without restricting third-party use. Silence plus reserved rights
  is the same posture under which `meta.svg` shipped.

  The file is 73 KB, the largest here, all of it high-precision path
  coordinates. `docs.qoder.com/logo.svg` is the same symbol at 39665 bytes on a
  dark `#111113` plate and would be an acceptable swap under the same
  docs-subdomain precedent as `together.svg`; the favicon was preferred for its
  corroboration.

### CodeBuddy: mark exists, terms forbid it

`codebuddy` and `codebuddy-cn` keep the fallback tile by decision, not for lack
of an asset. Tencent publishes a usable 40x40 square symbol — a gradient roundel
at `codebuddy-1328495429.cos.accelerate.myqcloud.com/web/ide/logo.svg`, declared
as the site icon, byte-identical to the one `codebuddy.cn` serves from
`download.codebuddy.cn` — and it would render well at 19px.

It is not ours to use. §9.3 "Tencent Logo" of the CodeBuddy service agreement,
identical on `codebuddy.ai/document/term` and `codebuddy.cn/document/term`:
"You shall not use Tencent's trademarks service marks, trade names, domain
names, website names or other distinctive brand features of Tencent under any
circumstances… Without the prior written consent of the Tencent, you shall not
display, use, or otherwise dispose of the aforesaid Tencent Logos in any way,
either alone or in combination." §6.2 adds that unauthorized use "may also
violate applicable laws including… trademark laws." "Under any circumstances"
and "other distinctive brand features" reach the CodeBuddy product mark, which
is a Tencent Cloud brand.

There is no brand-permission page to rely on: `codebuddy.ai/document/brand`
returns 200 but is byte-identical to a route that does not exist, so it is the
SPA catch-all shell; `/press` is a real 404.

This one needs to stay written down. The wiring test only fires when an asset
named after the provider id is already committed, so an absent mark produces no
signal at all — nothing would stop a later pass from fetching that logo and
committing it.

## Provider marks (2026-09-11)

- `crusoe.svg` — the Crusoe lozenge with its four-stop brand gradient (`#F4BF45`,
  `#E48047`, `#C73361`, `#A42F5F`), `viewBox="0 0 24 24"`. Crusoe publishes no
  square SVG of its own: `crusoe.ai` serves a 32px PNG favicon from Webflow and
  the only vendor SVG in the wild is the 121x30 wordmark on models.dev. The file
  is `icons/crusoe-color.svg` from `@lobehub/icons-static-svg` 1.95.0 (MIT),
  fetched 2026-09-11 from jsDelivr and committed unmodified (628 bytes, MD5
  `b60df52303ba7170772b256c20c04940`), gradient id and all. The contributor works
  at Crusoe and confirms this is the company mark. Painted as an image: the
  gradient is the brand, so it must never be masked.

- `factory-droid.svg` — Factory Docs favicon, fetched 2026-09-28 from `https://docs.factory.ai/favicon.svg`; unmodified first-party asset for Factory Droid.

## TokenLab (2026-09-29)

- `tokenlab.svg` — TokenLab's "Specimen Split" symbol, `logos/tokenlab-symbol.svg` from the
  sponsor asset pack TokenLab supplied for its Standard sponsorship (`SPONSORS.md`), committed
  byte for byte (416 bytes, MD5 `fcb8c1325a34ed52b1dc89eabf08a0e6`), `<title>`/`<desc>` included
  since they do not affect rendering. `viewBox="0 0 48 48"`, one `#151714` ink, so it is
  **masked** like `packycode.svg`: as an image it vanishes on the dark tile. The pack's reverse
  symbol (`#F5F5F1`) is the same geometry and is not needed once the mark follows the theme.

## OpenGateway (2026-10-02)

- `opengateway.svg` — OpenGateway's header logo, `https://opengateway.ai/logo.svg` (the asset the
  site's own header renders), committed byte for byte (860 bytes, MD5 `b510e841406d8bcb24fb4ad584f128fd`). `viewBox="0 0 1140 650"`
  (1.75:1, inside the 2.5 lockup limit), pure geometry (`rect`/`path`), drawn in `currentColor`, so it
  is **masked**: as an image `currentColor` resolves to black and vanishes on the dark tile. The site
  favicon `https://opengateway.ai/icon.svg` was rejected: its "OG" is a `<text>` glyph.

## WorkBuddy AI (2026-10-22)

- `workbuddy-color.svg` — unchanged SVG from the international WorkBuddy site's
  declared favicon (`https://www.workbuddy.ai/`):
  `https://download.codebuddy.ai/web/workbuddy/2365138d79c29bb1cbce4644f5cbbffd2b561a5c/assets/logo.svg`.
  The 40×40 artwork retains its green background, gradients and white mark;
  render it as an image in either theme. Used to identify the `workbuddy-ai`
  provider, with the same asset embedded by the native tray.
## GitHub Copilot (2026-11-25)

- `github-copilot.svg` — the `copilot` octicon, `icons/copilot-16.svg` from `primer/octicons`
  (MIT, © GitHub Inc.), fetched 2026-11-25 from the repository's default branch and committed with
  the fixed `width`/`height` dropped so the `viewBox` scales (1524 bytes). `viewBox="0 0 16 16"`,
  one filled path and no ink of its own, so it is **masked** like `prime-agent.svg`: as an image the
  default black fill vanishes on the dark tile.

## T3 Code (2026-10-22)

- `t3code.svg` — `assets/prod/logo.svg` from `pingdotgg/t3code` (MIT, © T3 Tools Inc.), the
  production app icon the project ships, read at commit `f054d1b8` and committed byte for byte
  (1048 bytes, MD5 `a2254eaba3e380cbc0b0101301cb5c9f`). `viewBox="0 0 128 128"`, a black rounded
  plate carrying a white "T3" glyph. **Not masked:** two neutral inks on an opaque plate, the
  plated case `qoder.svg` and `omo.svg` already record, so masking would fill the tile and
  discard the glyph. As an image it reads on both surfaces.

## Open Design (2026-11-27)

- `opendesign.svg` — `apps/web/public/logo-mark.svg` from `nexu-io/open-design`
  (Apache-2.0, © Powerformer Inc.), the web app's own square mark, read at the `main` tip
  and committed byte for byte (1205 bytes, MD5 `10dad4282a1f8edf92d9dcec04a998ee`).
  `viewBox="0 0 256 256"`: a `#202020` rounded plate carrying the white Open Design symbol
  (the arrows/quill monogram the app renders beside the brand). **Not masked:** the opaque
  dark plate with a white glyph is the same two-neutral-ink plated case as `t3code.svg` and
  `qoder.svg` — masking would read the alpha, fill the tile and discard the glyph — and a
  dark plate would be wrong anyway; the art already reads on both surfaces as an image.

## Orca (2026-12-24)

- `orca.svg` uses [Orca's logo](https://github.com/stablyai/orca/blob/3321bbd02283b7a0c4f4bc6a950cce7b7edb9329/resources/logo.svg)
  (MIT, © 2026 Lovecast Inc., license included in the SVG). The path is unchanged. The white fill
  is black so Usage and Logs can invert it on dark surfaces. Connect uses the same file as a mask.

## GOAT (2026-12-16)

- `goat.svg` — `apps/mobile/assets/widget/GoatMark.svg` from `goat-si/goat` (MIT, © goat-si
  contributors), the mark GOAT's own widget renders, last changed in commit `c8e1ace355` and
  committed byte for byte (475 bytes, MD5 `69c727f380b5735c077be5750d25e77e`). `viewBox="2 2 20 20"`, two horns and a
  chevron in a single black ink on a transparent ground. The Logs and Usage client marks list it as
  monochrome, so dark themes invert it like the other single-ink client marks. Used for the `goat`
  client.

## GitHub Copilot Desktop App

- `github-copilot-color.svg` — reused without modification from the existing
  GitHub Copilot provider asset in this repository (`8dc2dea9`). The artwork
  uses a single dark ink, so the client mark is masked to follow the theme.

## Gemini CLI

- `gemini-color.svg` — reused without modification from the existing Gemini provider
  asset in this repository (`db31c44669`). Google ships the CLI under the Gemini name
  and mark. It is multi-color, so the client mark is not masked.
