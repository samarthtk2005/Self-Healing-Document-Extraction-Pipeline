import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createServices } from "./factory.js";
import { logger } from "./logger.js";

const config = loadConfig();
const services = createServices(config);
const app = createApp(config, services);
const server = app.listen(config.PORT, () => {
  logger.info("server.started", {
    port: config.PORT,
    url: `http://localhost:${config.PORT}`,
    provider: config.LLM_PROVIDER,
    ocr_engine: config.OCR_ENGINE,
  });
});

let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    server.close((error) => {
      void services.close().then(
        () => {
          if (error) {
            logger.error("server.close_failed", { error: error.message });
            process.exitCode = 1;
          }
        },
        (closeError: unknown) => {
          logger.error("server.shutdown_failed", {
            error:
              closeError instanceof Error ? closeError.message : "unknown error",
          });
          process.exitCode = 1;
        },
      );
    });
  });
}
