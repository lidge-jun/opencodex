import { AGY_ACP_DELEGATION } from "../adapters/agy-acp/delegation";

// Reserve both states before detached starts or restarts inherit Bun's environment.
process.env.OCX_AGY_ACP_DELEGATION = AGY_ACP_DELEGATION ? "1" : "0";
