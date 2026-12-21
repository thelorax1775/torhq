import { randomUUID } from "node:crypto";
import type { ArrFlavor, ArrRelease } from "../adapters/arr.js";


export type SearchStatus = "running" | "done" | "error";

export interface SearchJob {
  id: string;
  service: ArrFlavor;
  label: string;
  status: SearchStatus;
  startedAt: number;
  finishedAt?: number;
  releases?: ArrRelease[];
  error?: string;
}

export interface SearchJobView {
  id: string;
  service: ArrFlavor;
  label: string;
  status: SearchStatus;
  elapsedMs: number;
  releases: ArrRelease[] | null;
  error: string | null;
}

const TTL_MS = 15 * 60 * 1000;
const MAX_RUN_MS = 5 * 60 * 1000;

const jobs = new Map<string, SearchJob>();

function sweep(now = Date.now()): void {
  for (const [id, job] of jobs) {
    if (job.status === "running") {
      if (now - job.startedAt > MAX_RUN_MS) {
        job.status = "error";
        job.error = "the search did not finish in five minutes";
        job.finishedAt = now;
      }
      continue;
    }
    if (now - (job.finishedAt ?? job.startedAt) > TTL_MS) jobs.delete(id);
  }
}

export function startSearch(
  service: ArrFlavor,
  label: string,
  work: () => Promise<ArrRelease[]>,
): SearchJob {
  sweep();
  const job: SearchJob = { id: randomUUID(), service, label, status: "running", startedAt: Date.now() };
  jobs.set(job.id, job);
  void work().then(
    (releases) => {
      job.releases = sortReleases(releases);
      job.status = "done";
      job.finishedAt = Date.now();
    },
    (err: unknown) => {
      job.error = err instanceof Error ? err.message : String(err);
      job.status = "error";
      job.finishedAt = Date.now();
    },
  );
  return job;
}

function sortReleases(releases: ArrRelease[]): ArrRelease[] {
  return [...releases].sort((a, b) => {
    if (a.rejected !== b.rejected) return a.rejected ? 1 : -1;
    return (b.seeders ?? -1) - (a.seeders ?? -1);
  });
}

export function getSearch(id: string): SearchJob | null {
  sweep();
  return jobs.get(id) ?? null;
}

export function viewOf(job: SearchJob): SearchJobView {
  return {
    id: job.id,
    service: job.service,
    label: job.label,
    status: job.status,
    elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt,
    releases: job.releases ?? null,
    error: job.error ?? null,
  };
}

export function resetSearches(): void {
  jobs.clear();
}
