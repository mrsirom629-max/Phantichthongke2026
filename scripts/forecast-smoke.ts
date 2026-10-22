/** Smoke test: predictEnsembleTopK (đấu nối Lab → Dự báo) trên dữ liệu giả. */
import { mulberry32 } from '../lib/nn';
import { predictEnsembleTopK, type EnsembleForecastKind } from '../lib/forecastModel';
import type { DayResult } from '../lib/types';

function fmtDate(d: Date): string {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}-${mm}-${d.getFullYear()}`;
}

function sampleDistinct(rng: () => number, n: number, k: number): number[] {
  const pool = Array.from({ length: n }, (_, i) => i);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, k);
}

const rng = mulberry32(99);
const days: DayResult[] = [];
const base = new Date(2026, 7, 1);
for (let i = 0; i < 60; i++) {
  const d = new Date(base);
  d.setDate(base.getDate() + i);
  const nums = sampleDistinct(rng, 100, 30);
  days.push({
    date: fmtDate(d),
    weekday: 'Thứ hai',
    mien: 'nam',
    provinces: [
      {
        province: 'Fake',
        code: 'XFAKE',
        prizes: {
          db: nums.map((n) => `99${String(n).padStart(2, '0')}`),
          nhat: [],
          nhi: [],
          ba: [],
          tu: [],
          nam: [],
          sau: [],
          bay: [],
          tam: [],
        },
      },
    ],
  });
}

let failures = 0;
const kinds: EnsembleForecastKind[] = ['bag', 'sub', 'soft', 'hard', 'blend', 'gb'];
for (const kind of kinds) {
  try {
    const res = predictEnsembleTopK(kind, days, 5, 16, 30, 10);
    const out = res.numbers;
    const ok =
      out.length === 10 &&
      new Set(out).size === 10 &&
      out.every((s) => /^\d{2}$/.test(s)) &&
      res.scores.length === 100;
    console.log(`${ok ? 'PASS' : 'FAIL'} forecast ${kind}: [${out.join(' ')}]`);
    if (!ok) failures++;
  } catch (e) {
    console.log(`FAIL forecast ${kind}: ${e instanceof Error ? e.message : e}`);
    failures++;
  }
}

console.log(failures === 0 ? '\nALL FORECAST SMOKE TESTS PASSED' : `\n${failures} FAILURES`);
if (failures > 0) process.exit(1);
