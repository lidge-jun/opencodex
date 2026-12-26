/**
 * Length cuts for text the Advisor sends or returns. A cut that keeps half of a surrogate pair
 * serializes as a lone "\ud83d" escape, and providers refuse a request body that contains one.
 */

/** At most max UTF-16 units from the start, without a dangling high surrogate. */
export function cutHead(text: string, max: number): string {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

/** At most max UTF-16 units from the end, without a dangling low surrogate. */
export function cutTail(text: string, max: number): string {
  return text.slice(-max).replace(/^[\uDC00-\uDFFF]/, "");
}
