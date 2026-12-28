import React, { Suspense } from "react";
import ReactDOM from "react-dom/client";
import { installApiAuthFetch } from "./api";
import { createBootScreen } from "./boot-screen";
import { installChunkRecovery } from "./lib/chunk-recovery";
import { installRuntimeWriteGuard } from "./runtime-compatibility";
import { installUnsavedInputTracking } from "./unsaved-input";
// Design system v2 entry: tokens, Tailwind utilities, and every legacy stylesheet in a lower
// `legacy` cascade layer, so migrated components win and unmigrated pages look unchanged.
import "./design/theme.css";

const isTray = window.location.hash.split("?")[0] === "#/tray";
if (isTray) {
  installApiAuthFetch();
  installRuntimeWriteGuard();
}
// Before the first screen starts loading, so a missing App file is recovered as well.
installUnsavedInputTracking();
installChunkRecovery();
// Entry-point component is mounted here, never imported for fast refresh.
// oxlint-disable-next-line react/only-export-components
const BootScreen = createBootScreen(() => (isTray ? import("./pages/Tray") : import("./App")));

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Suspense fallback={null}>
      <BootScreen />
    </Suspense>
  </React.StrictMode>
);
