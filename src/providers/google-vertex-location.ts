// Vertex regional hosts are formed as `<location>-aiplatform.googleapis.com`, and the `us`/`eu`
// multi-regions as `aiplatform.<location>.rep.googleapis.com` (vertexHostForLocation).
const GOOGLE_VERTEX_LOCATION_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function googleVertexLocationConfigError(location: unknown): string | null {
  if (typeof location !== "string" || !GOOGLE_VERTEX_LOCATION_LABEL.test(location)) {
    return "Vertex AI location must be a single lowercase Google Cloud location label (for example, us-central1 or global)";
  }
  return null;
}
