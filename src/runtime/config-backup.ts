import { createHash } from "node:crypto";
import { parseRuntimeConfig, readRuntimeConfig, writeRuntimeConfig } from "./config.js";
import {
  parseManagedProfiles, parseManagedRepositories, readManagedProfiles, readManagedRepositories,
  writeManagedProfiles, writeManagedRepositories,
} from "./catalog.js";

export const CONFIG_BACKUP_MAX_BYTES = 128 * 1024;

export async function exportConfigBackup(configDir: string) {
  const [config, profiles, repositories] = await Promise.all([
    readRuntimeConfig(configDir), readManagedProfiles(configDir), readManagedRepositories(configDir),
  ]);
  return { version: 1 as const, containsSecrets: false as const, config, profiles, repositories };
}

type Backup = Awaited<ReturnType<typeof exportConfigBackup>>;
type Change = { group: "setting" | "python" | "docker" | "repository"; name: string; action: "add" | "replace" };

function parseBackup(input: unknown): Backup {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid config backup");
  const bundle = input as Record<string, unknown>;
  if (bundle.version !== 1 || bundle.containsSecrets !== false ||
      Object.keys(bundle).some(key => !["version", "containsSecrets", "config", "profiles", "repositories"].includes(key))) {
    throw new Error("unsupported configuration backup or backup contains credentials");
  }
  return {
    version: 1, containsSecrets: false,
    config: parseRuntimeConfig(bundle.config),
    profiles: parseManagedProfiles(bundle.profiles),
    repositories: parseManagedRepositories(bundle.repositories),
  };
}

export async function prepareConfigImport(configDir: string, input: unknown) {
  const incoming = parseBackup(input);
  const current = await exportConfigBackup(configDir);
  const changes: Change[] = [];

  function merge<T extends object>(group: Change["group"], before: T, after: T, prefix = "") {
    for (const [key, value] of Object.entries(after)) {
      const exists = Object.hasOwn(before, key);
      if (exists && JSON.stringify(before[key as keyof T]) === JSON.stringify(value)) continue;
      changes.push({ group, name: prefix + key, action: exists ? "replace" : "add" });
    }
    return { ...before, ...after };
  }

  const mergedDefaults = merge("setting", current.config.defaults, incoming.config.defaults, "기본 · ");
  const mergedInstances = { ...current.config.instances };
  for (const [instance, settings] of Object.entries(incoming.config.instances)) {
    const merged = merge("setting", Object.hasOwn(mergedInstances, instance) ? mergedInstances[instance]! : {}, settings, instance + " · ");
    Object.defineProperty(mergedInstances, instance, { value: merged, enumerable: true, configurable: true, writable: true });
  }
  const python = merge("python", current.profiles.python, incoming.profiles.python);
  const docker = merge("docker", current.profiles.docker, incoming.profiles.docker);
  const keyed = (backup: Backup) => Object.fromEntries(backup.repositories.repositories.map(repo => [repo.id, repo]));
  const repositories = Object.values(merge("repository", keyed(current), keyed(incoming))).sort((a, b) => a.id.localeCompare(b.id));

  const next: Backup = {
    version: 1, containsSecrets: false,
    config: parseRuntimeConfig({ version: 1, defaults: mergedDefaults, instances: mergedInstances }),
    profiles: parseManagedProfiles({ version: 1, python, docker }),
    repositories: parseManagedRepositories({ version: 1, repositories }),
  };
  const revision = createHash("sha256").update(JSON.stringify([current, next])).digest("hex");
  return { current, next, changes, revision };
}

export async function applyConfigImport(configDir: string, plan: Awaited<ReturnType<typeof prepareConfigImport>>) {
  const { current, next, changes } = plan;
  const rollback: Array<() => Promise<void>> = [];
  try {
    if (changes.some(change => change.group === "setting")) {
      await writeRuntimeConfig(configDir, next.config);
      rollback.push(() => writeRuntimeConfig(configDir, current.config));
    }
    if (changes.some(change => change.group === "python" || change.group === "docker")) {
      await writeManagedProfiles(configDir, next.profiles);
      rollback.push(() => writeManagedProfiles(configDir, current.profiles));
    }
    if (changes.some(change => change.group === "repository")) {
      await writeManagedRepositories(configDir, next.repositories);
    }
  } catch (error) {
    const restored = await Promise.allSettled(rollback.reverse().map(restore => restore()));
    if (restored.some(result => result.status === "rejected")) {
      throw new Error("configuration import failed and could not restore every original file", { cause: error });
    }
    throw error;
  }
}
