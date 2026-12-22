import process from 'node:process';
import { getConfig } from '../src/config.mjs';

try {
  const config = getConfig();
  const profile = config.runtimeProfile;
  const summary = {
    detected: profile.detected,
    tuning: profile.tuning,
    overrides: profile.overrides,
    // Never print tokens or secret values.
    config: {
      autoTune: config.autoTune,
      accurateModeDefault: config.accurateModeDefault,
      asrBackend: config.asrBackend,
      segmentSeconds: config.segmentSeconds,
      workerRecycleJobs: config.workerRecycleJobs,
      queueConcurrency: config.queueConcurrency,
      prepareConcurrency: config.prepareConcurrency,
      etaUpdateMs: config.etaUpdateMs,
      deliveryMaxAttempts: config.deliveryMaxAttempts,
      jobDrainMs: config.jobDrainMs,
    },
  };
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  console.error(`Could not inspect system profile: ${error.message}`);
  process.exitCode = 1;
}
