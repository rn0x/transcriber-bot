/**
 * Small DB-friendly fair job queue. Unlike p-queue, the ordering comparator is
 * evaluated when the next slot becomes free, so shorter jobs are preferred
 * while aging prevents long jobs from starving.
 */
export class FairJobQueue {
  constructor({ concurrency = 1, compare } = {}) {
    this.concurrency = Math.max(1, Number(concurrency) || 1);
    this.compare = compare ?? ((a, b) => a.addedAt - b.addedAt || a.seq - b.seq);
    this.waiting = [];
    this.running = new Map();
    this.paused = false;
    this.idleWaiters = [];
    this.seq = 0;
  }

  get size() {
    return this.waiting.length;
  }

  get pending() {
    return this.running.size;
  }

  add(task, meta = {}) {
    return new Promise((resolve, reject) => {
      const entry = {
        seq: ++this.seq,
        addedAt: Date.now(),
        task,
        meta,
        resolve,
        reject,
      };
      this.waiting.push(entry);
      this.drain();
    });
  }

  sortedWaiting() {
    return [...this.waiting].sort((a, b) => this.compare(a, b));
  }

  drain() {
    if (this.paused) {
      this.checkIdle();
      return;
    }
    while (this.running.size < this.concurrency && this.waiting.length > 0) {
      const sorted = this.sortedWaiting();
      const entry = sorted[0];
      this.waiting = this.waiting.filter((item) => item !== entry);
      this.running.set(entry.seq, entry);
      Promise.resolve()
        .then(() => entry.task())
        .then(entry.resolve, entry.reject)
        .finally(() => {
          this.running.delete(entry.seq);
          this.drain();
        });
    }
    this.checkIdle();
  }

  checkIdle() {
    if (this.running.size === 0 && this.waiting.length === 0) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  onIdle() {
    if (this.running.size === 0 && this.waiting.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    this.drain();
  }

  waitingEntries() {
    return this.sortedWaiting();
  }

  runningEntries() {
    return [...this.running.values()];
  }

  /**
   * Entries ahead of a job (running + waiting sorted before it). If the job is
   * not currently in the queue, every running/waiting entry is ahead.
   */
  aheadEntries(jobId) {
    const ahead = [...this.runningEntries()];
    if (!jobId) return ahead;
    const sorted = this.sortedWaiting();
    const ownIndex = sorted.findIndex((entry) => entry.meta?.jobId === jobId);
    if (ownIndex === -1) return [...ahead, ...sorted];
    return [...ahead, ...sorted.slice(0, ownIndex)];
  }

  positionOf(jobId) {
    return this.aheadEntries(jobId).length + 1;
  }
}
