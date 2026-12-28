export interface HeaderField {
  name: string;
  value: string;
}

export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function findHeader(headers: readonly HeaderField[], name: string): string | undefined {
  return headers.find((header) => header.name.toLowerCase() === name)?.value;
}

/**
 * Whether one Content-Length or one chunked Transfer-Encoding says where the body ends. Two of them, or both, are
 * invalid, so the headers then stay in the comparison.
 */
export function hasOneFraming(headers: readonly HeaderField[]): boolean {
  const count = (name: string) => headers.filter((header) => header.name.toLowerCase() === name).length;
  return count("content-length") + count("transfer-encoding") <= 1;
}
