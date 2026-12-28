// Bundled and run by update-lint-node.ts. Node gives the parser the stream handles that Bun does not.
import { API } from "typescript/unstable/sync";
import { updateLintFindings } from "./update-lint-findings";

const api = new API();
try { process.stdout.write(JSON.stringify(updateLintFindings(api))); }
finally { api.close(); }
