import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MB = 1024 * 1024;

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

function readNumber(file) {
  const raw = readText(file);
  if (raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function readCgroupLimits() {
  const result = {
    cpuCores: null,
    memoryLimitMb: null,
    memoryCurrentMb: null,
    memoryAnonymousMb: null,
    oomKills: 0,
  };

  // cgroup v2
  const cpuMax = readText('/sys/fs/cgroup/cpu.max');
  if (cpuMax) {
    const [quotaRaw, periodRaw] = cpuMax.split(/\s+/);
    const quota = Number(quotaRaw);
    const period = Number(periodRaw);
    if (quotaRaw !== 'max' && Number.isFinite(quota) && Number.isFinite(period) && period > 0) {
      result.cpuCores = quota / period;
    }
  }
  const memMaxRaw = readNumber('/sys/fs/cgroup/memory.max');
  if (memMaxRaw !== null && memMaxRaw < 2 ** 50) {
    result.memoryLimitMb = Math.round(memMaxRaw / MB);
  }
  const memCurrent = readNumber('/sys/fs/cgroup/memory.current');
  if (memCurrent !== null) result.memoryCurrentMb = Math.round(memCurrent / MB);
  const memoryStat = readText('/sys/fs/cgroup/memory.stat');
  if (memoryStat) {
    const anonMatch = /^anon\s+(\d+)/m.exec(memoryStat);
    if (anonMatch) result.memoryAnonymousMb = Math.round(Number(anonMatch[1]) / MB);
  }
  const events = readText('/sys/fs/cgroup/memory.events');
  if (events) {
    const match = /^oom_kill\s+(\d+)/m.exec(events);
    if (match) result.oomKills = Number(match[1]) || 0;
  }

  // cgroup v1 fallback
  if (result.cpuCores === null) {
    const quota = readNumber('/sys/fs/cgroup/cpu/cpu.cfs_quota_us');
    const period = readNumber('/sys/fs/cgroup/cpu/cpu.cfs_period_us');
    if (quota !== null && quota > 0 && period !== null && period > 0) {
      result.cpuCores = quota / period;
    }
  }
  if (result.memoryLimitMb === null) {
    const limit = readNumber('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    if (limit !== null && limit < 2 ** 50) {
      result.memoryLimitMb = Math.round(limit / MB);
    }
  }
  if (result.memoryCurrentMb === null) {
    const usage = readNumber('/sys/fs/cgroup/memory/memory.usage_in_bytes');
    if (usage !== null) result.memoryCurrentMb = Math.round(usage / MB);
  }
  if (result.memoryAnonymousMb === null) {
    const stat = readText('/sys/fs/cgroup/memory/memory.stat');
    if (stat) {
      const anonMatch = /^total_rss\s+(\d+)/m.exec(stat) ?? /^anon\s+(\d+)/m.exec(stat);
      if (anonMatch) result.memoryAnonymousMb = Math.round(Number(anonMatch[1]) / MB);
    }
  }

  return result;
}

function detectPhysicalCores(logicalCpus) {
  const cpuinfo = readText('/proc/cpuinfo');
  if (!cpuinfo) return logicalCpus;
  const cores = new Set();
  let physicalId = '0';
  let coreId = null;
  let sawIds = false;
  for (const line of cpuinfo.split(/\r?\n/)) {
    const [rawKey, rawValue] = line.split(':');
    if (!rawKey || rawValue === undefined) continue;
    const key = rawKey.trim();
    const value = rawValue.trim();
    if (key === 'physical id') physicalId = value || '0';
    if (key === 'core id') {
      coreId = value;
      sawIds = true;
      cores.add(`${physicalId}:${coreId}`);
    }
  }
  if (!sawIds || cores.size === 0) return logicalCpus;
  return cores.size;
}

function detectDiskFreeMb(directory) {
  try {
    let target = directory;
    while (target && !fs.existsSync(target)) {
      const parent = path.dirname(target);
      if (parent === target) break;
      target = parent;
    }
    if (!target) return null;
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(target);
      return Math.round((Number(stat.bavail) * Number(stat.bsize)) / MB);
    }
  } catch {
    // Disk detection is advisory only.
  }
  return null;
}

function modelSizeMb(filePath, fallbackMb) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.isFile() && stat.size > 0) return Math.ceil(stat.size / MB);
  } catch {
    // Missing models are handled by the worker; use a conservative estimate.
  }
  return fallbackMb;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Detect the real machine limits (including Docker/cgroup limits) and derive a
 * conservative, automatic ASR/queue configuration. Explicit environment
 * overrides always win over the derived values.
 */
export function buildSystemProfile(config) {
  const logicalCpus = Math.max(1, os.cpus()?.length || 1);
  const physicalCpus = detectPhysicalCores(logicalCpus);
  const cgroup = readCgroupLimits();
  const quotaCpus = cgroup.cpuCores && cgroup.cpuCores > 0 ? cgroup.cpuCores : null;
  const effectiveCpus = Math.max(
    1,
    Math.min(physicalCpus || logicalCpus, quotaCpus ? Math.floor(quotaCpus * 100) / 100 : Number.POSITIVE_INFINITY),
  );

  const hostMemMb = Math.round(os.totalmem() / MB);
  const effectiveMemMb =
    cgroup.memoryLimitMb && cgroup.memoryLimitMb > 0
      ? Math.min(hostMemMb, cgroup.memoryLimitMb)
      : hostMemMb;

  const accurateModelMb = modelSizeMb(config.asrAccurateModelPath, 1340);
  const fastModelMb = modelSizeMb(config.asrModelPath, 528);
  // Model weights are memory-mapped, but KV/runtime/Node/ffmpeg memory must
  // also fit. These overheads are deliberately conservative.
  const accurateOverheadMb = 420;
  const fastOverheadMb = 300;
  const accuratePerWorkerMb = accurateModelMb + accurateOverheadMb;
  const fastPerWorkerMb = fastModelMb + fastOverheadMb;

  const reserveMemMb = Math.max(
    768,
    Math.round(effectiveMemMb * 0.15),
    Number(config.autoTuneReserveMemMb) || 0,
  );
  const memoryBudgetMb = Math.max(512, effectiveMemMb - reserveMemMb);
  const explicitReserveCpus = Number(config.autoTuneReserveCpus) || 0;
  const autoReserveCpus = effectiveCpus <= 4
    ? 0
    : Math.min(2, Math.max(1, Math.floor(effectiveCpus * 0.08)));
  const reserveCpus = clamp(
    explicitReserveCpus > 0 ? explicitReserveCpus : autoReserveCpus,
    0,
    Math.max(0, Math.floor(effectiveCpus) - 1),
  );
  const usableCpus = Math.max(1, Math.floor(effectiveCpus - reserveCpus));

  const envThreads = Number(config.asrThreads) > 0 ? Number(config.asrThreads) : 0;
  const envAccuratePool = Number(config.asrAccuratePoolSize) > 0 ? Number(config.asrAccuratePoolSize) : 0;
  const envFastPool = Number(config.asrFastPoolSize) > 0 ? Number(config.asrFastPoolSize) : 0;

  const memSlotsAccurate = Math.max(1, Math.floor(memoryBudgetMb / accuratePerWorkerMb));
  const memSlotsFast = Math.max(1, Math.floor(memoryBudgetMb / fastPerWorkerMb));
  const cpuPoolCap = Math.max(1, Math.min(usableCpus, 8));
  // Prefer at least 2 threads per worker, but ensure 4+ core hosts run at
  // least two workers so one long file cannot block the whole queue.
  const preferredCpuWorkers = usableCpus >= 4
    ? Math.max(2, Math.floor(usableCpus / 2))
    : 1;

  const accurateCap = envAccuratePool ? clamp(envAccuratePool, 1, 16) : cpuPoolCap;
  const fastCap = envFastPool ? clamp(envFastPool, 1, 16) : cpuPoolCap;
  const accurateWorkers = clamp(
    envAccuratePool || Math.min(memSlotsAccurate, preferredCpuWorkers),
    1,
    accurateCap,
  );
  const fastWorkers = clamp(
    envFastPool || Math.min(memSlotsFast, preferredCpuWorkers),
    1,
    fastCap,
  );

  const accurateThreads = envThreads || Math.max(1, Math.floor(usableCpus / accurateWorkers));
  const fastThreads = envThreads || Math.max(1, Math.floor(usableCpus / fastWorkers));

  const prepareConcurrency = Number(config.prepareConcurrency) > 0
    ? clamp(Number(config.prepareConcurrency), 1, 8)
    : clamp(Math.floor(usableCpus / 2), 1, 3);
  const pipelineCap = clamp(Math.max(8, Number(config.maxQueue) || 50), 2, 64);
  const pipelineConcurrency = Number(config.queueConcurrency) > 0
    ? clamp(Number(config.queueConcurrency), 1, 64)
    : pipelineCap;

  const diskFreeMb = detectDiskFreeMb(config.tmpDir);
  const diskGuardMb = 2048;
  const lowDisk = diskFreeMb !== null && diskFreeMb < diskGuardMb;

  const tuning = {
    mode: config.autoTune === false ? 'manual' : 'auto',
    accurateWorkers,
    fastWorkers,
    accurateThreads,
    fastThreads,
    accuratePerWorkerMb,
    fastPerWorkerMb,
    accurateModelMb,
    fastModelMb,
    prepareConcurrency: lowDisk ? 1 : prepareConcurrency,
    pipelineConcurrency: lowDisk ? Math.min(pipelineConcurrency, 2) : pipelineConcurrency,
    recycleJobs: Number(config.workerRecycleJobs) || 100,
    idleTtlMs: Number(config.workerIdleTtlMs) || 600_000,
    lowDisk,
    diskGuardMb,
  };

  const profile = {
    detected: {
      logicalCpus,
      physicalCpus,
      cgroupCpuCores: quotaCpus,
      effectiveCpus: Math.floor(effectiveCpus * 100) / 100,
      usableCpus,
      hostMemMb,
      cgroupMemLimitMb: cgroup.memoryLimitMb,
      effectiveMemMb,
      reserveMemMb,
      memoryBudgetMb,
      memoryCurrentMb: cgroup.memoryCurrentMb,
      oomKills: cgroup.oomKills,
      diskFreeMb,
      os: `${os.platform()} ${os.release()}`,
      node: process.version,
    },
    tuning,
    overrides: {
      threads: envThreads || null,
      accurateWorkers: envAccuratePool || null,
      fastWorkers: envFastPool || null,
      queueConcurrency: Number(config.queueConcurrency) > 0 ? Number(config.queueConcurrency) : null,
    },
  };
  return profile;
}

export function readLiveMemory() {
  const cgroup = readCgroupLimits();
  const host = os;
  return {
    memoryLimitMb: cgroup.memoryLimitMb ?? Math.round(host.totalmem() / MB),
    memoryCurrentMb: cgroup.memoryCurrentMb,
    memoryAnonymousMb: cgroup.memoryAnonymousMb,
    oomKills: cgroup.oomKills,
  };
}

/**
 * Returns true when spawning another worker is unlikely to trigger the OOM
 * killer. File-backed model pages are reclaimable, so the check focuses on the
 * cgroup's anonymous/current usage plus a safety margin.
 */
export function hasMemoryHeadroom(profile, extraOverheadMb = 300, safetyMb = 384) {
  const live = readLiveMemory();
  const usedMb = live.memoryAnonymousMb ?? live.memoryCurrentMb;
  if (usedMb === null || !live.memoryLimitMb) return true;
  return usedMb + extraOverheadMb + safetyMb <= live.memoryLimitMb;
}

export function describeProfile(profile) {
  const d = profile.detected;
  const t = profile.tuning;
  return {
    cpu: `${d.effectiveCpus} CPU (${d.physicalCpus} cores, quota ${d.cgroupCpuCores ?? 'none'}, usable ${d.usableCpus})`,
    memoryMb: d.effectiveMemMb,
    memoryLimitMb: d.cgroupMemLimitMb,
    diskFreeMb: d.diskFreeMb,
    workers: t.accurateWorkers,
    fastWorkers: t.fastWorkers,
    threadsPerWorker: t.accurateThreads,
    fastThreadsPerWorker: t.fastThreads,
    prepareConcurrency: t.prepareConcurrency,
    pipelineConcurrency: t.pipelineConcurrency,
    lowDisk: t.lowDisk,
  };
}
