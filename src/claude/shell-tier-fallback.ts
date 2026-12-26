import { CLAUDE_CODE_TIER_FILLS } from "./tier-fills";

/** One automatic tier slot: the shared value and the value an older Claude Code needs. */
export interface OlderClaudeCodeTier {
  name: string;
  current: string;
  older: string;
}

/**
 * Shell lines that lower automatic tier models when this shell's own `claude` is provably older
 * than the version the shared values were chosen for (#10025).
 *
 * The file is sourced by every new interactive shell, so the block never starts Claude Code. It
 * runs only while a slot still holds the automatic value, then reads the version from the
 * launcher's link target, or from package.json for npm and Bun. Anything it cannot read (an alias,
 * a wrapper script, a version-manager shim) keeps the shared value. Written for bash, zsh and dash.
 * Command names are escaped because zsh global aliases expand anywhere in a sourced file, and only
 * the first 50 lines of package.json are read: published manifests have the version on line 3.
 */
export function olderClaudeCodeTierLines(tiers: readonly OlderClaudeCodeTier[], quote: (value: string) => string): string[] {
  if (tiers.length === 0) return [];
  const [major, minor, patch] = CLAUDE_CODE_TIER_FILLS.minClaudeCode.split(".");
  const held = tiers.map(tier => `[ "\${${tier.name}-}" = ${quote(tier.current)} ]`);
  return `
# A claude older than ${CLAUDE_CODE_TIER_FILLS.minClaudeCode} on this shell's PATH gets the previous automatic models.
if ${held.join(" || ")}; then
  __ocx_claude_is_older() {
    local ocx_link ocx_next ocx_hop ocx_version ocx_line ocx_count ocx_rest
    ocx_version=
    ocx_link=$(\\command -v \\claude 2>/dev/null) || return 1
    case "$ocx_link" in /*) ;; *) return 1 ;; esac
    for ocx_hop in 1 2 3 4; do
      ocx_next=$(\\command '/usr/bin/readlink' "$ocx_link" 2>/dev/null) || return 1
      case "$ocx_next" in
        /*) ocx_link=$ocx_next ;;
        ?*) ocx_link=\${ocx_link%/*}/$ocx_next ;;
        *) return 1 ;;
      esac
      case "$ocx_link" in
        */claude/versions/*)
          ocx_version=\${ocx_link##*/claude/versions/}
          ocx_version=\${ocx_version#bundles/}
          break ;;
        */Caskroom/claude-code/*/*)
          ocx_version=\${ocx_link##*/Caskroom/claude-code/}
          break ;;
        */Caskroom/claude-code@latest/*/*)
          ocx_version=\${ocx_link##*/Caskroom/claude-code@latest/}
          break ;;
        */@anthropic-ai/claude-code/* | */@anthropic-ai/claude-code-*/*)
          ocx_link=\${ocx_link%/@anthropic-ai/*}/@anthropic-ai/claude-code/package.json
          [ -f "$ocx_link" ] && [ -r "$ocx_link" ] || return 1
          ocx_count=0
          while [ "$ocx_count" -lt 50 ] && { IFS= read -r ocx_line || [ -n "$ocx_line" ]; }; do
            ocx_count=$((ocx_count + 1))
            case "$ocx_line" in
              *'"version"'*:*'"'*'"'*)
                ocx_version=\${ocx_line#*'"version"'}
                ocx_version=\${ocx_version#*'"'}
                ocx_version=\${ocx_version%%'"'*}
                break ;;
            esac
          done < "$ocx_link"
          break ;;
      esac
    done
    ocx_version=\${ocx_version%%/*}
    ocx_version=\${ocx_version%%@*}
    case "$ocx_version" in
      *[!0-9.]* | .* | *. | *..* | *.*.*.* | ????????????????*) return 1 ;;
      *.*.*) ;;
      *) return 1 ;;
    esac
    ocx_rest=\${ocx_version#*.}
    [ "\${ocx_version%%.*}" -eq ${major} ] || { [ "\${ocx_version%%.*}" -lt ${major} ]; return; }
    [ "\${ocx_rest%%.*}" -eq ${minor} ] || { [ "\${ocx_rest%%.*}" -lt ${minor} ]; return; }
    [ "\${ocx_rest#*.}" -lt ${patch} ]
  }
  if __ocx_claude_is_older; then
${tiers.map((tier, index) => `    if ${held[index]}; then export ${tier.name}=${quote(tier.older)}; fi`).join("\n")}
  fi
  unset -f __ocx_claude_is_older
fi`.slice(1).split("\n");
}
