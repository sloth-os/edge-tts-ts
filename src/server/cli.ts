#!/usr/bin/env node
/**
 * Run the edge-tts batch synthesis service.
 *
 * Usage: edge-tts-server [--host HOST] [--port PORT] [--concurrency N]
 */

import { parseArgs } from "node:util";
import { AzureCompatibleTtsServer } from "./app.js";
import * as config from "./config.js";

function main(): void {
  const { values: argv } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      host: { type: "string", short: "h" },
      port: { type: "string", short: "p" },
      concurrency: { type: "string", short: "c" },
    },
  });

  config.loadConfig({
    host: argv.host ?? process.env.EDGE_TTS_API_HOST ?? "127.0.0.1",
    port: Number(argv.port ?? process.env.EDGE_TTS_API_PORT ?? "8000"),
    concurrency: Number(
      argv.concurrency ?? process.env.EDGE_TTS_API_CONCURRENCY ?? "4",
    ),
  });

  const server = new AzureCompatibleTtsServer();
  void server.start().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });

  process.on("SIGINT", () => {
    console.info("shutting down");
    void server.stop().then(() => process.exit(0));
  });
}

main();
