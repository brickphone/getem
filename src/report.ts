import { join } from "node:path";
import { buildReports } from "./report-builder.ts";
import { createLogger } from "./shared/logger.ts";

const logger = createLogger({ logFile: join("logs", "report.log") });

try {
  const result = buildReports({ logger });
  console.log(result.outputText);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  logger.error("Report generation failed", { error: message });
  process.exit(1);
}
