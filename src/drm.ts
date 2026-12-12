/**
 * DRM module is used to handle DRM operations with clock skew correction.
 * Currently the only DRM operation is generating the Sec-MS-GEC token value
 * used in all API requests to Microsoft Edge's online text-to-speech service.
 */

import { createHash, randomBytes } from "node:crypto";
import { TRUSTED_CLIENT_TOKEN } from "./constants.js";
import { SkewAdjustmentError } from "./exceptions.js";

const WIN_EPOCH = 11644473600;
const S_TO_NS = 1e9;

export class DRM {
  /** Clock skew in seconds, in case the system clock is off. */
  static clockSkewSeconds = 0;

  /**
   * Adjust the clock skew in seconds in case the system clock is off.
   *
   * @param skewSeconds The number of seconds to adjust the clock skew to.
   */
  static adjClockSkewSeconds(skewSeconds: number): void {
    DRM.clockSkewSeconds += skewSeconds;
  }

  /**
   * Gets the current timestamp in Unix format with clock skew correction.
   */
  static getUnixTimestamp(): number {
    return Date.now() / 1000 + DRM.clockSkewSeconds;
  }

  /**
   * Parses an RFC 2616 date string into a Unix timestamp.
   *
   * @param date RFC 2616 date string to parse.
   * @returns Unix timestamp of the parsed date string, or null if parsing failed.
   */
  static parseRFC2616Date(date: string): number | null {
    const ts = Date.parse(date);
    if (Number.isNaN(ts)) {
      return null;
    }
    return ts / 1000;
  }

  /**
   * Handle a client response error.
   *
   * Adjusts the clock skew based on the server date in the response headers
   * and raises a SkewAdjustmentError if the server date is missing or invalid.
   *
   * @param serverDate The Date header value of the error response.
   */
  static handleClientResponseError(serverDate: string | null | undefined): void {
    if (serverDate == null) {
      throw new SkewAdjustmentError("No server date in headers.");
    }
    const serverDateParsed = DRM.parseRFC2616Date(serverDate);
    if (serverDateParsed == null) {
      throw new SkewAdjustmentError(`Failed to parse server date: ${serverDate}`);
    }
    const clientDate = DRM.getUnixTimestamp();
    DRM.adjClockSkewSeconds(serverDateParsed - clientDate);
  }

  /**
   * Generates the Sec-MS-GEC token value.
   *
   * This function generates a token value based on the current time in
   * Windows file time format adjusted for clock skew, and rounded down to
   * the nearest 5 minutes. The token is then hashed using SHA256 and
   * returned as an uppercased hex digest.
   *
   * See Also:
   * https://github.com/rany2/edge-tts/issues/290#issuecomment-2464956570
   */
  static generateSecMsGec(): string {
    // Get the current timestamp in Unix format with clock skew correction
    let ticks = DRM.getUnixTimestamp();

    // Switch to Windows file time epoch (1601-01-01 00:00:00 UTC)
    ticks += WIN_EPOCH;

    // Round down to the nearest 5 minutes (300 seconds)
    ticks -= ticks % 300;

    // Convert the ticks to 100-nanosecond intervals (Windows file time format)
    ticks *= S_TO_NS / 100;

    // Create the string to hash by concatenating the ticks and the trusted client token
    const strToHash = `${ticks.toFixed(0)}${TRUSTED_CLIENT_TOKEN}`;

    // Compute the SHA256 hash and return the uppercased hex digest
    return createHash("sha256").update(strToHash, "ascii").digest("hex").toUpperCase();
  }

  /**
   * Generates a random MUID.
   */
  static generateMUID(): string {
    return randomBytes(16).toString("hex").toUpperCase();
  }

  /**
   * Returns a copy of the given headers with the MUID header added.
   */
  static headersWithMuid(headers: Record<string, string>): Record<string, string> {
    if ("Cookie" in headers) {
      throw new EdgeTTSExceptionLike("Cookie already in headers");
    }
    return { ...headers, Cookie: `muid=${DRM.generateMUID()};` };
  }
}

class EdgeTTSExceptionLike extends Error {}
