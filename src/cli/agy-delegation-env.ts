import { AGY_ACP_DELEGATION, VIBE_ACP_DELEGATION } from "../adapters/agy-acp/delegation";

// Pin the decided override before detached starts or restarts inherit Bun's environment. Without
// one, drop the variable so a value from a project .env never looks inherited to a child.
if (AGY_ACP_DELEGATION === undefined) delete process.env.OCX_AGY_ACP_DELEGATION;
else process.env.OCX_AGY_ACP_DELEGATION = AGY_ACP_DELEGATION ? "1" : "0";
if (VIBE_ACP_DELEGATION === undefined) delete process.env.OCX_VIBE_ACP_DELEGATION;
else process.env.OCX_VIBE_ACP_DELEGATION = VIBE_ACP_DELEGATION ? "1" : "0";
