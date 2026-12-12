/**
 * edge-tts-api: pure TypeScript port of edge-tts (the Microsoft Edge online
 * text-to-speech client) and edge-tts-api (an Azure Speech-compatible TTS
 * service wrapping it).
 */

export { Communicate } from "./communicate.js";
export type { CommunicateOptions } from "./communicate.js";
export {
  getHeadersAndData,
  removeIncompatibleCharacters,
  connectId,
  splitTextByByteLength,
  mkssml,
  dateToString,
  ssmlHeadersPlusData,
} from "./communicate.js";
export { listVoices, VoicesManager } from "./voices.js";
export type { ListVoicesOptions } from "./voices.js";
export { SubMaker } from "./submaker.js";
export { compose, makeLegalContent, msToSrtTimestamp, subtitleToSrt, sortAndReindex } from "./srtComposer.js";
export type { Subtitle } from "./srtComposer.js";
export { DRM } from "./drm.js";
export { TTSConfig } from "./dataClasses.js";
export type { Boundary, TTSChunk, Voice, VoiceTag, VoicesManagerVoice, VoicesManagerFind } from "./dataClasses.js";
export {
  EdgeTTSException,
  UnknownResponse,
  UnexpectedResponse,
  NoAudioReceived,
  WebSocketError,
  SkewAdjustmentError,
} from "./exceptions.js";
export * from "./constants.js";
