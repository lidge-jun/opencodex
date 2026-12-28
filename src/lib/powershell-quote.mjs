/**
 * One value as a single-quoted PowerShell string. PowerShell ends such a string at a typographic
 * quotation mark too, for example in a user folder named O’Brien, and a doubled mark stands for itself.
 * Plain ESM: the Node launcher and the dashboard use it as well.
 *
 * @param {string} value
 * @returns {string}
 */
export function quotePowerShell(value) {
  return "'" + value.replace(/['\u2018-\u201b]/g, "$&$&") + "'";
}
