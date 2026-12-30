/** Tool-loading settings of the Claude Code inbound (`claudeCode.*`). */
export interface OcxClaudeCodeToolLoadingConfig {
  /** Opt-in resolved provider/model routes verified to accept Responses additional_tools. */
  appendOnlyToolLoadingModels?: string[];
  /**
   * Opt-in direct openai-chat routes (same selector syntax, validation and skips): the catalog
   * carries one stable `use_loaded_tool` dispatcher across ToolSearch loads, loaded definitions
   * ride the ToolSearch result as text, and dispatcher calls are rewritten to the named tool
   * before the client sees them. Absent/empty is off and byte-identical to an unset key.
   */
  chatToolDispatchModels?: string[];
  /** Opt-in ENABLE_TOOL_SEARCH injection for launched Claude Code sessions. */
  toolSearch?: boolean | string;
}
