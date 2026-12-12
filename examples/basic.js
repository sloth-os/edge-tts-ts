/**
 * Basic usage example for the edge-tts-api library.
 *
 * Run: npm run example
 */

import { Communicate, listVoices, SubMaker } from "../dist/index.js";
import { writeFile } from "node:fs/promises";

async function main() {
  // 1. List a few voices.
  const voices = await listVoices();
  console.log(`Fetched ${voices.length} voices.`);
  console.log("First voice:", voices[0]?.ShortName);

  // 2. Synthesize speech (streaming chunks).
  const tts = new Communicate(
    "The rainbow has seven colors.",
    "en-US-JennyNeural",
  );
  const submaker = new SubMaker();
  const audioChunks = [];
  for await (const chunk of tts.stream()) {
    if (chunk.type === "audio") {
      audioChunks.push(Buffer.from(chunk.data));
    } else {
      submaker.feed(chunk);
    }
  }
  await writeFile("examples/output.mp3", Buffer.concat(audioChunks));
  console.log("Wrote examples/output.mp3");
  console.log("Subtitles:\n" + submaker.getSrt());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
