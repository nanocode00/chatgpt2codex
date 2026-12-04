import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export type JobStatus = "active" | "paused" | "completed" | "blocked" | "canceled";

export type JobAction = "pause" | "resume" | "block" | "complete" | "cancel";

const transitions: Record<JobAction, { from: JobStatus[]; to: JobStatus }> = {
  pause: { from: ["active"], to: "paused" },
  resume: { from: ["paused", "blocked"], to: "active" },
  block: { from: ["active"], to: "blocked" },
  complete: { from: ["active"], to: "completed" },
  cancel: { from: ["active", "paused", "blocked"], to: "canceled" },
};

export function jobActions(status: JobStatus): JobAction[] {
  return (Object.keys(transitions) as JobAction[]).filter(action => transitions[action].from.includes(status));
}

export interface DurableJobSummary {
  id: string;
  status: JobStatus;
  projectId?: string;
  mode?: string;
  turnCount: number;
  maxTurns?: number;
  sessionId?: string;
  updatedAt: string;
  goalPreview?: string;
  nextActions: string[];
  manualNextActions: string[];
  availableActions: JobAction[];
  statusReason?: string;
}

export interface DurableJobDetail extends DurableJobSummary {
  turns: unknown[];
  lastResult?: string;
  filePath: string;
}

interface LocatedJob {
  filePath: string;
  payload: Record<string, unknown>;
  statMtimeMs: number;
}

function goalsRoot(stateDir: string): string {
  return path.join(stateDir, "goals");
}

export function jobDirectory(stateDir: string, instance = "default"): string {
  if (instance === "." || instance === "..") throw new Error("invalid job instance");
  return instance === "default" ? goalsRoot(stateDir) : path.join(goalsRoot(stateDir), instance);
}

export function normalizeJobStatus(value: unknown, turnCount: number, maxTurns?: number): JobStatus {
  if (value === "active" || value === "paused" || value === "completed" || value === "blocked" || value === "canceled") {
    return value;
  }
  if (maxTurns !== undefined && turnCount >= maxTurns) return "paused";
  return "active";
}

function summaryFromLocated(job: LocatedJob): DurableJobDetail {
  const payload = job.payload;
  const turns = Array.isArray(payload.turns) ? payload.turns : [];
  const lastTurn =
    turns.length > 0 && turns[turns.length - 1] && typeof turns[turns.length - 1] === "object"
      ? turns[turns.length - 1] as Record<string, unknown>
      : undefined;
  const maxTurns =
    typeof payload.maxTurns === "number" && Number.isInteger(payload.maxTurns)
      ? payload.maxTurns
      : undefined;
  const nextActions = Array.isArray(lastTurn?.nextActions)
    ? lastTurn.nextActions.filter((item): item is string => typeof item === "string")
    : [];
  const status = normalizeJobStatus(payload.status, turns.length, maxTurns);
  return {
    id: String(payload.loopId ?? path.basename(job.filePath, ".loop.json")),
    status,
    availableActions: jobActions(status),
    ...(typeof payload.statusReason === "string" ? { statusReason: payload.statusReason } : {}),
    ...(typeof payload.projectId === "string" ? { projectId: payload.projectId } : {}),
    ...(typeof payload.mode === "string" ? { mode: payload.mode } : {}),
    turnCount: turns.length,
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(typeof payload.sessionId === "string" ? { sessionId: payload.sessionId } : {}),
    updatedAt:
      typeof payload.updatedAt === "string"
        ? payload.updatedAt
        : new Date(job.statMtimeMs).toISOString(),
    ...(typeof payload.goalPreview === "string" ? { goalPreview: payload.goalPreview } : {}),
    nextActions,
    manualNextActions: readManualNextActions(payload.manualNextActions),
    turns,
    ...(typeof lastTurn?.lastResult === "string" ? { lastResult: lastTurn.lastResult } : {}),
    filePath: job.filePath,
  };
}

async function collectLoopFiles(root: string, recursive: boolean): Promise<string[]> {
  const result: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = await fs.readdir(current, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [] as import("node:fs").Dirent[];
      throw err;
    });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (recursive) stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".loop.json")) {
        result.push(full);
      }
    }
  }
  return result;
}

async function locateJobs(stateDir: string, directory?: string): Promise<LocatedJob[]> {
  const files = await collectLoopFiles(directory ?? goalsRoot(stateDir), directory === undefined);
  const jobs: LocatedJob[] = [];
  for (const filePath of files) {
    try {
      const [raw, stat] = await Promise.all([fs.readFile(filePath, "utf8"), fs.stat(filePath)]);
      const payload = JSON.parse(raw) as unknown;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
      jobs.push({ filePath, payload: payload as Record<string, unknown>, statMtimeMs: stat.mtimeMs });
    } catch {
      // Ignore incomplete/corrupt historical loop files.
    }
  }
  return jobs;
}

export async function listDurableJobs(stateDir: string, directory?: string): Promise<DurableJobSummary[]> {
  const jobs = (await locateJobs(stateDir, directory)).map(summaryFromLocated);
  jobs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return jobs.map(({ turns: _turns, filePath: _filePath, lastResult: _lastResult, ...summary }) => summary);
}

export async function readDurableJob(stateDir: string, id: string, directory?: string): Promise<DurableJobDetail | null> {
  if (!/^loop-[A-Za-z0-9.-]+$/.test(id)) throw new Error("invalid job id");
  const matches = (await locateJobs(stateDir, directory))
    .map(summaryFromLocated)
    .filter((job) => job.id === id);
  if (matches.length === 0) return null;
  if (matches.length > 1) throw new Error("job id is ambiguous across runtime namespaces: " + id);
  return matches[0]!;
}

export async function atomicWriteJob(filePath: string, payload: Record<string, unknown>): Promise<void> {
  const tmp = filePath + "." + process.pid + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmp, filePath);
}

export async function createDurableJob(directory: string, input: {
  goal: string;
  projectId?: string;
  maxTurns?: number;
}): Promise<DurableJobSummary> {
  const goal = input.goal.trim();
  const projectId = input.projectId?.trim();
  const maxTurns = input.maxTurns ?? 12;
  if (!goal || goal.length > 512 || /[\x00-\x1f\x7f]/.test(goal)) {
    throw new Error("A single-line job goal of 1 to 512 characters is required");
  }
  if (projectId && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(projectId)) throw new Error("Invalid project ID");
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 50) throw new Error("maxTurns must be 1–50");
  const id = "loop-" + randomUUID();
  const filePath = path.join(directory, id + ".loop.json");
  const payload = {
    loopId: id, goalPreview: goal, projectId, status: "active", maxTurns,
    updatedAt: new Date().toISOString(), turns: [],
  };
  await fs.mkdir(directory, { recursive: true });
  await atomicWriteJob(filePath, payload);
  const { filePath: _file, turns: _turns, lastResult: _result, ...summary } =
    summaryFromLocated({ filePath, payload, statMtimeMs: 0 });
  return summary;
}

export async function withJobWriteLock<T>(filePath: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = filePath + ".lock";
  const lock = await fs.open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new Error("Job is being updated; retry shortly.");
    throw error;
  });
  try {
    return await operation();
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}

export function readManualNextActions(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 8) : [];
}

export async function jobNextActions(filePath: string, steps?: unknown): Promise<DurableJobDetail> {
  const read = async () => JSON.parse(await fs.readFile(filePath, "utf8")) as Record<string, unknown>;
  if (steps === undefined) return summaryFromLocated({ filePath, payload: await read(), statMtimeMs: 0 });
  if (!Array.isArray(steps) || steps.length > 8 || steps.some(step =>
    typeof step !== "string" || !step.trim() || step.trim().length > 300 || /[\x00-\x1f\x7f]/.test(step))) {
    throw new Error("Expected up to eight single-line next steps of 1–300 characters");
  }
  const normalized = (steps as string[]).map(step => step.trim());
  return withJobWriteLock(filePath, async () => {
    const raw = await read();
    raw.manualNextActions = normalized;
    raw.updatedAt = new Date().toISOString();
    await atomicWriteJob(filePath, raw);
    return summaryFromLocated({ filePath, payload: raw, statMtimeMs: 0 });
  });
}

/** Called with the job write lock held. All turn writers use this record format. */
export async function writeJobTurn(filePath: string, payload: Record<string, unknown>, existingTurns: unknown[],
  lastResult: string | undefined, nextActions: string[]): Promise<DurableJobDetail> {
  if (lastResult !== undefined && (!lastResult.trim() || lastResult.length > 1000)) {
    throw new Error("A job result must be 1–1000 characters");
  }
  const at = new Date().toISOString();
  const updated = { ...payload, updatedAt: at, turns: [...existingTurns,
    { turn: existingTurns.length + 1, at, lastResult, nextActions }] };
  await atomicWriteJob(filePath, updated);
  return summaryFromLocated({ filePath, payload: updated, statMtimeMs: 0 });
}

export function statusAfterJobTurn(turn: number, maxTurns: number): JobStatus {
  return turn >= maxTurns ? "paused" : "active";
}

export async function recordJobProgress(filePath: string, result: string): Promise<DurableJobDetail> {
  return withJobWriteLock(filePath, async () => {
    const raw = JSON.parse(await fs.readFile(filePath, "utf8")) as Record<string, unknown>;
    const job = summaryFromLocated({ filePath, payload: raw, statMtimeMs: 0 });
    if (job.status !== "active") throw new Error(`Cannot record progress for a job in state ${job.status}`);
    raw.status = statusAfterJobTurn(job.turnCount + 1, job.maxTurns ?? 12);
    return writeJobTurn(filePath, raw, job.turns, result.trim(), job.nextActions);
  });
}

export async function transitionJobFile(filePath: string, action: JobAction, reason?: string): Promise<DurableJobDetail> {
  return withJobWriteLock(filePath, async () => {
    const raw = JSON.parse(await fs.readFile(filePath, "utf8")) as Record<string, unknown>;
    const job = summaryFromLocated({ filePath, payload: raw, statMtimeMs: 0 });
    if (!job.availableActions.includes(action)) throw new Error(`Cannot ${action} a job in state ${job.status}`);
    const note = reason?.trim();
    if (action === "block" && !note) throw new Error("Blocking a job requires a reason");
    if (note && note.length > 1000) throw new Error("Job status reason must be at most 1000 characters");
    raw.status = transitions[action].to;
    raw.updatedAt = new Date().toISOString();
    if (note) raw.statusReason = note;
    else delete raw.statusReason;
    await atomicWriteJob(filePath, raw);
    return summaryFromLocated({ filePath, payload: raw, statMtimeMs: 0 });
  });
}

export async function transitionDurableJob(stateDir: string, id: string, action: JobAction, reason?: string, directory?: string): Promise<DurableJobDetail | null> {
  const job = await readDurableJob(stateDir, id, directory);
  return job ? transitionJobFile(job.filePath, action, reason) : null;
}

export async function durableJobLogs(
  stateDir: string,
  id: string,
  limit = 10,
  directory?: string,
): Promise<{ job: DurableJobSummary; turns: unknown[]; lastResult?: string } | null> {
  const job = await readDurableJob(stateDir, id, directory);
  if (!job) return null;
  const { turns, filePath: _filePath, lastResult, ...summary } = job;
  return {
    job: summary,
    turns: turns.slice(-Math.max(1, Math.min(limit, 50))),
    ...(lastResult ? { lastResult } : {}),
  };
}
