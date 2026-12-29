import { join } from "node:path";
import { runScan } from "./scan-runner.ts";
import { createLogger } from "./shared/logger.ts";

const logger = createLogger({ logFile: join("logs", "scan.log") });

try {
  const result = await runScan({ logger });
  console.log(result.outputText);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  logger.error("Scan failed", { error: message });
  process.exit(1);
}
