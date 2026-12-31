/**
 * Runs in the server process before the CLI (`bun --preload`, see the Dockerfile CMD).
 *
 * In the same process, the locks taken for the check and the snapshot stay held until the server has its own.
 * As a separate command there would be a moment in which another container could change the state.
 */
import { handOverServerOwnership } from "../src/server/index/spend-ledger-lifecycle";
import { APP_ROOT, imageName, prepareState, readContainerImage, stateHomes } from "./state";

try {
  const image = readContainerImage(APP_ROOT);
  const { kind, snapshot, previousVersion, ownership } = prepareState(stateHomes(), image);
  handOverServerOwnership(ownership);
  if (kind === "saved") console.log(`State of ${imageName(previousVersion)} saved as ${snapshot} before the first start of this image (${imageName(image.version)}).`);
} catch (error) {
  console.error(`The hub was not started: ${error instanceof Error ? error.message : String(error)}`);
  console.error("Restarting this container does not go back to an earlier image or state. See https://opencodex.me/guides/remote-hub/#upgrade-and-roll-back-the-container");
  process.exit(1);
}
