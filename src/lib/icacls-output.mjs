/**
 * Whether `icacls <path> /findsid <sid>` found the SID on the absolute path. Only then does its output name the path; its other
 * words are translated and say nothing. It writes in the code page of the console and not in UTF-8, so a character outside
 * ASCII arrives as other bytes or as a question mark. Only the ASCII parts of the path are compared.
 */
export function icaclsNamesPath(output, path) {
  if (!path || !output) return false;
  const parts = path.split(/[^\x20-\x7e]+/);
  if (parts.length === 1) return output.includes(parts[0]);
  for (const line of output.split(/[\r\n]+/)) {
    let pos = parts[0].length === 0 ? 0 : line.indexOf(parts[0]);
    if (pos === -1) continue;
    pos += parts[0].length;
    let matched = true;
    for (let i = 1; i < parts.length; i += 1) {
      const minPos = pos + 1;
      const part = parts[i];
      if (part.length === 0) {
        if (minPos > line.length) {
          matched = false;
          break;
        }
        pos = minPos;
      } else {
        const next = line.indexOf(part, minPos);
        if (next === -1) {
          matched = false;
          break;
        }
        pos = next + part.length;
      }
    }
    if (matched) return true;
  }
  return false;
}
