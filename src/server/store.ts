/** In-memory job store with disk persistence for the batch synthesis service. */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { JobRecord } from "./schemas.js";

// Job statuses as defined by the Azure batch synthesis API.
export const STATUS_NOT_STARTED = "NotStarted";
export const STATUS_RUNNING = "Running";
export const STATUS_SUCCEEDED = "Succeeded";
export const STATUS_FAILED = "Failed";
export const TERMINAL_STATUSES = [STATUS_SUCCEEDED, STATUS_FAILED];

/**
 * Return the current UTC time in Azure's 7-digit ISO-8601 format.
 */
export function utcNowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z").replace(
    /Z$/,
    (m) => `${new Date().toISOString().slice(20, 23)}${m}`,
  );
}

/**
 * Thread-safe store of batch synthesis jobs.
 *
 * Job records are kept in memory and mirrored to `output/<id>/job.json`
 * so that completed jobs (and their result ZIPs) survive restarts.
 */
export class JobStore {
  outputDir: string;
  #jobs = new Map<string, JobRecord>();

  constructor(outputDir: string) {
    this.outputDir = outputDir;
  }

  jobDir(jobId: string): string {
    return path.join(this.outputDir, jobId);
  }

  jobRecordPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "job.json");
  }

  /**
   * Load persisted job records from the output directory.
   */
  load(): void {
    fs.mkdirSync(this.outputDir, { recursive: true });
    for (const entry of fs.readdirSync(this.outputDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const recordPath = path.join(this.outputDir, entry.name, "job.json");
      if (!fs.existsSync(recordPath)) continue;
      let record: JobRecord;
      try {
        record = JSON.parse(fs.readFileSync(recordPath, "utf-8")) as JobRecord;
      } catch {
        continue;
      }
      // A job that was mid-flight when the service stopped can never
      // complete; mark it failed so clients see a terminal state.
      if (!TERMINAL_STATUSES.includes(record.status)) {
        record.status = STATUS_FAILED;
        record.properties.error = {
          code: "InternalServerError",
          message: "The service was restarted before the job completed.",
        };
        record.lastActionDateTime = utcNowIso();
        this.#persist(record);
      }
      this.#jobs.set(record.id, record);
    }
  }

  #persist(record: JobRecord): void {
    const jobDir = this.jobDir(record.id);
    fs.mkdirSync(jobDir, { recursive: true });
    const payload = { ...record } as Record<string, unknown>;
    delete payload._inputs;
    delete payload._properties;
    delete payload._voice;
    const tmp = `${this.jobRecordPath(record.id)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, this.jobRecordPath(record.id));
  }

  create(record: JobRecord): void {
    this.#jobs.set(record.id, record);
    this.#persist(record);
  }

  get(jobId: string): JobRecord | undefined {
    return this.#jobs.get(jobId);
  }

  allJobs(): JobRecord[] {
    return [...this.#jobs.values()];
  }

  update(jobId: string, changes: Partial<JobRecord>): JobRecord | undefined {
    const record = this.#jobs.get(jobId);
    if (record === undefined) {
      return undefined;
    }
    Object.assign(record, changes);
    this.#persist(record);
    return record;
  }

  delete(jobId: string): boolean {
    if (!this.#jobs.has(jobId)) {
      return false;
    }
    this.#jobs.delete(jobId);
    fs.rmSync(this.jobDir(jobId), { recursive: true, force: true });
    return true;
  }

  /**
   * Delete completed jobs whose timeToLiveInHours has elapsed.
   */
  sweepExpired(): number {
    const now = Date.now();
    let removed = 0;
    for (const record of this.allJobs()) {
      if (!TERMINAL_STATUSES.includes(record.status)) {
        continue;
      }
      const completed = Date.parse(record.lastActionDateTime);
      const ttlMs = (record.properties.timeToLiveInHours ?? 744) * 3600 * 1000;
      if (Number.isNaN(completed)) continue;
      if (now > completed + ttlMs) {
        this.delete(record.id);
        removed += 1;
      }
    }
    return removed;
  }
}

/**
 * Internal GUID used in summary.json, mirroring Azure's jobID.
 */
export function newInternalId(): string {
  return randomUUID();
}
