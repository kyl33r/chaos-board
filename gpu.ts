// GPU per machine (docs/processes.md, "GPU"), from the #gpu section of the process read: what the OS lets
// an ordinary user see, and "not readable" for the rest, never a guess.
//   Linux with an NVIDIA card: nvidia-smi, per GPU (utilization, memory) and per process (GPU memory).
//   macOS: the IOAccelerator's PerformanceStatistics (device utilization, GPU memory in use) through ioreg.
//     Per-process GPU use needs root (powermetrics), so it is not read.
//   Anything else: no GPU the board can read.

/** Appended to the process script: one cheap read, no root. */
export const GPU_SCRIPT = 'echo "#gpu"; if command -v nvidia-smi >/dev/null 2>&1; then ' +
  'nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits 2>/dev/null | sed "s/^/gpu /"; ' +
  'nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits 2>/dev/null | sed "s/^/gproc /"; ' +
  'elif [ "$(uname)" = Darwin ]; then echo "chip $(sysctl -n machdep.cpu.brand_string 2>/dev/null)"; ' +
  'ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null | grep -o \'"PerformanceStatistics" = {[^}]*}\' | head -1; fi; ';

export interface GpuDevice { name: string; util_pct: number | null; mem_used: number | null; mem_total: number | null }
export interface GpuRead {
  source: "nvidia-smi" | "ioreg" | "none";
  devices: GpuDevice[];
  procs: { pid: number; mem: number }[] | null; // null: not readable here
  note: string;
}

const MiB = 1024 ** 2;
export function parseGpu(section: string): GpuRead {
  const gpus = [...section.matchAll(/^gpu (\d+), ([^,]+), (\d+|\[N\/A\]), (\d+|\[N\/A\]), (\d+|\[N\/A\])$/gm)];
  if (gpus.length) {
    const n = (s: string) => (/^\d+$/.test(s) ? Number(s) : null);
    return {
      source: "nvidia-smi",
      devices: gpus.map((m) => ({ name: m[2].trim(), util_pct: n(m[3]), mem_used: n(m[4]) == null ? null : n(m[4])! * MiB, mem_total: n(m[5]) == null ? null : n(m[5])! * MiB })),
      procs: [...section.matchAll(/^gproc (\d+), (\d+)$/gm)].map((m) => ({ pid: Number(m[1]), mem: Number(m[2]) * MiB })).sort((a, b) => b.mem - a.mem),
      note: "nvidia-smi: utilization and memory per GPU, GPU memory per process",
    };
  }
  const perf = /"PerformanceStatistics" = \{([^}]*)\}/.exec(section)?.[1];
  if (perf) {
    const num = (k: string) => { const m = new RegExp(`"${k}"=(\\d+)`).exec(perf); return m ? Number(m[1]) : null; };
    const chip = /^chip (.+)$/m.exec(section)?.[1]?.trim() || "Apple GPU";
    return {
      source: "ioreg",
      devices: [{ name: chip, util_pct: num("Device Utilization %"), mem_used: num("In use system memory"), mem_total: num("Alloc system memory") }],
      procs: null,
      note: "ioreg: device utilization and GPU memory in use (shared with the CPU); per-process GPU use needs root (powermetrics), not read",
    };
  }
  return { source: "none", devices: [], procs: null, note: "no GPU the board can read here (no nvidia-smi, not a Mac)" };
}
