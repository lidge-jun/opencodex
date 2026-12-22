import { spyOn } from "bun:test";

export function responseWithThrowingReader(status: number, message: string) {
  const response = new Response("{}", { status });
  const body = response.body!;
  const getReader = spyOn(body, "getReader").mockImplementation(() => { throw new Error(message); });
  // The refusal probe reads a native clone. Keep the failing reader on the
  // response the error handler reads, even when clone() tees its internal stream.
  Object.defineProperty(response, "body", { value: body });
  return { response, getReader };
}
