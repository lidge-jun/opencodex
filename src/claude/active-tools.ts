type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The tools a Messages body offers in its current turn: the `tools` catalog with the additions,
 * replacements and removals that system messages make to it.
 */
export function activeMessagesTools(body: Readonly<Rec>): Rec[] {
  const definitions = new Map<string, Rec[]>();
  const withdrawn = new Set<string>();
  const anonymous: Rec[] = [];
  if (Array.isArray(body.tools)) for (const tool of body.tools) {
    if (!isRec(tool)) continue;
    if (typeof tool.name !== "string") { anonymous.push(tool); continue; }
    const declarations = definitions.get(tool.name) ?? [];
    declarations.push(tool);
    definitions.set(tool.name, declarations);
  }
  if (Array.isArray(body.messages)) for (const message of body.messages) {
    if (!isRec(message) || message.role !== "system" || !Array.isArray(message.content)) continue;
    // Upstream rejects tool changes in turn-scoped messages; do not depend on that. An addition
    // always counts, and only a permanent removal withdraws a declaration (fail closed).
    const permanent = message.clear_at === undefined || message.clear_at === "never";
    for (const block of message.content) {
      if (!isRec(block) || !isRec(block.tool)) continue;
      const tool = block.tool;
      if (block.type === "tool_addition" && tool.type === "tool_definition" && isRec(tool.definition)) {
        const definition = tool.definition;
        if (typeof definition.name !== "string") { anonymous.push(definition); continue; }
        // A temporary replacement keeps the declaration it shadows in scope as well.
        // These arrays belong to this check, not to the caller's declarations.
        const declarations = permanent ? [] : definitions.get(definition.name) ?? [];
        declarations.push(definition);
        definitions.set(definition.name, declarations);
        withdrawn.delete(definition.name);
      } else if (tool.type === "tool_reference" && typeof tool.name === "string") {
        if (block.type === "tool_removal" && permanent) withdrawn.add(tool.name);
        if (block.type === "tool_addition") withdrawn.delete(tool.name);
      }
    }
  }
  // Deferred definitions can still be loaded by tool search in the current turn.
  return [...anonymous, ...[...definitions].flatMap(([name, tools]) => withdrawn.has(name) ? [] : tools)];
}

/** Whether a system message defines a tool or withdraws one for good. Offering a declared tool again changes nothing by itself. */
function changesTools(body: Readonly<Rec>): boolean {
  return Array.isArray(body.messages) && body.messages.some(message => isRec(message) && message.role === "system"
    && Array.isArray(message.content) && message.content.some(block => isRec(block) && isRec(block.tool)
      && ((block.type === "tool_addition" && block.tool.type === "tool_definition" && isRec(block.tool.definition))
        || (block.type === "tool_removal" && block.tool.type === "tool_reference"
          && (message.clear_at === undefined || message.clear_at === "never")))));
}

/**
 * The body as a route without system-message tool changes has to send it: `tools` holds the active
 * tools (#10090). A body without such changes is returned as it is, so its catalog and its cached
 * prefix stay byte for byte the same.
 *
 * With every tool withdrawn the catalog stays and `tool_choice` becomes `none`, because a provider
 * may reject a history of tool calls without any tools. A forced choice is left alone: forcing a
 * withdrawn tool is handled like forcing one that was never declared.
 */
export function withActiveMessagesTools<T extends Readonly<Rec>>(body: T): T {
  if (!changesTools(body)) return body;
  // A client definition for one turn is active beside the one it shadows; send only the first of the two.
  // Hosted declarations and the caller's own duplicates all stay, because a restriction on any of them
  // counts for the request.
  const declared = new Set<unknown>(Array.isArray(body.tools) ? body.tools : []);
  const names = new Set<unknown>();
  const active = activeMessagesTools(body).filter(tool => {
    if (!isRec(tool.input_schema)) return true;
    const shadows = names.has(tool.name) && !declared.has(tool);
    names.add(tool.name);
    return !shadows;
  });
  const choice = isRec(body.tool_choice) ? body.tool_choice.type : undefined;
  if (active.length === 0 && Array.isArray(body.tools) && body.tools.length > 0 && choice !== "any" && choice !== "tool") {
    return { ...body, tool_choice: { type: "none" } };
  }
  return { ...body, tools: active };
}
