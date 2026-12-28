import { MANAGEMENT_ROUTES } from "../src/server/management/route-registry";

// Keep declaration order and all exemption metadata. Redirect stdout to choose a destination.
await Bun.write(Bun.stdout, JSON.stringify(MANAGEMENT_ROUTES, null, 2) + "\n");
