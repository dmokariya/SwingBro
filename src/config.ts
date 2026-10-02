import dotenv from "dotenv";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

// Load .env before any other module reads process.env at import time.
//
// ESM evaluates imports in source order, so the entrypoint imports this module
// FIRST. That matters for modules like auth/sibling.ts which read env (e.g.
// ZEBRA_ROOT) at module scope; a dotenv.config() call inside the entrypoint body
// would run too late, after those imports have already been evaluated.
const here = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(here, "..", ".env") });
