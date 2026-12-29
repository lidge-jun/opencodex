/**
 * Whether `icacls <path> /findsid <sid>` found the SID on the absolute path. Only then does its output name the path; its other
 * words are translated and say nothing. It writes in the code page of the console and not in UTF-8, so a character outside
 * ASCII arrives as other bytes or as a question mark. Only the ASCII parts of the path are compared.
 */
export function icaclsNamesPath(output, path) {
  const parts = path.split(/[^\x20-\x7e]+/).map(part => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
  return new RegExp(parts.join("[^\\r\\n]+")).test(output);
}
