export const INFERENCE_HEADER = "x-opencodex-inference";

export const KEYLESS_EXPORT_HINT = "The local inference listener needs no API key.";

type CatalogFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function captureCatalogInference(request: CatalogFetch) {
  let value: string | null = null;
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const response = await request(input, { ...init, redirect: "error" });
    if (response.ok && !response.redirected) value = response.headers.get(INFERENCE_HEADER);
    return response;
  };
  return {
    fetchImpl: fetchImpl as typeof fetch,
    resolve(publicBaseUrl: string) {
      if (value === null) return { baseUrl: publicBaseUrl };
      if (value === "admission") return { baseUrl: publicBaseUrl, keylessInference: false };
      const port = /^(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/.exec(value)?.[1];
      if (!port || Number(port) > 65535) throw new Error("Invalid inference listener in the management catalog.");
      return { baseUrl: `http://${value}/v1`, keylessInference: true };
    },
  };
}
