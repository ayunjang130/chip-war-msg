'use strict';
// How busy this server is, for the organizer: CPU used against this
// machine's CPU share (Render's free plan gets 0.1 CPU) and how late the
// server answers. A lagging server is unfair (late locks, late updates), so
// the console shows this next to the live matches.
const fs = require('fs');
const os = require('os');
const { monitorEventLoopDelay } = require('perf_hooks');

const RESOLUTION_MS = 20;

// The CPU limit of this container in cores (0.1, 0.5, 1…), or null when
// there is none or it can't be read.
function readCpuQuota() {
  try {
    const [q, p] = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(/\s+/);
    if (q !== 'max' && Number(q) > 0 && Number(p) > 0) return Number(q) / Number(p);
    if (q === 'max') return null;
  } catch (e) {
    // not cgroup v2
  }
  try {
    const q = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf8'));
    const p = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf8'));
    if (q > 0 && p > 0) return q / p;
  } catch (e) {
    // no cgroup v1 either
  }
  return null;
}

function levelOf(sharePct, lagMs) {
  if ((sharePct != null && sharePct >= 85) || lagMs >= 150) return 'overloaded';
  if ((sharePct != null && sharePct >= 60) || lagMs >= 60) return 'busy';
  return 'fine';
}

function createLoadMeter(opts) {
  const o = opts || {};
  const everyMs = o.everyMs || 5000;
  // MSX_CPU_QUOTA (cores) overrides what the container reports
  const quota = o.quota !== undefined ? o.quota : Number(process.env.MSX_CPU_QUOTA) > 0 ? Number(process.env.MSX_CPU_QUOTA) : readCpuQuota();
  const hist = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  hist.enable();
  let lastAt = process.hrtime.bigint();
  let lastCpu = process.cpuUsage();
  const samples = []; // the last minute: { cores, lagMs }
  const timer = setInterval(() => {
    const now = process.hrtime.bigint();
    const cpu = process.cpuUsage();
    const wallUs = Number(now - lastAt) / 1000;
    const usedUs = cpu.user - lastCpu.user + (cpu.system - lastCpu.system);
    lastAt = now;
    lastCpu = cpu;
    // the histogram counts the sampling interval itself: take it off
    const lagMs = Math.max(0, hist.percentile(99) / 1e6 - RESOLUTION_MS);
    hist.reset();
    samples.push({ cores: wallUs > 0 ? usedUs / wallUs : 0, lagMs });
    if (samples.length > Math.ceil(60000 / everyMs)) samples.shift();
  }, everyMs);
  if (timer.unref) timer.unref();

  return {
    quota,
    // averages over the last 30 seconds
    read() {
      const recent = samples.slice(-Math.max(1, Math.round(30000 / everyMs)));
      if (!recent.length) return { quota, cpus: os.cpus().length, cores: null, sharePct: null, lagMs: null, level: 'fine', measuring: true };
      const cores = recent.reduce((s, x) => s + x.cores, 0) / recent.length;
      const lagMs = Math.max(...recent.map((x) => x.lagMs));
      const sharePct = quota ? (cores / quota) * 100 : null;
      return {
        quota,
        cpus: os.cpus().length,
        cores: Math.round(cores * 1000) / 1000,
        sharePct: sharePct == null ? null : Math.round(sharePct),
        lagMs: Math.round(lagMs),
        level: levelOf(sharePct, lagMs)
      };
    },
    stop() {
      clearInterval(timer);
      hist.disable();
    }
  };
}

module.exports = { createLoadMeter, readCpuQuota, levelOf };
