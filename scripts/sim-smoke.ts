/** Smoke test cho lib/simulation.ts — chạy bằng tsc + node, không vào UI. */
import { runMonteCarlo, randomExpectation, DEFAULT_SIM } from '../lib/simulation';

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

console.log('Ky vong ly thuyet random precision@10 (perDay=30):', pct(randomExpectation(30)));

// 1. Null: freq va random deu phai ~30%
const nullRes = runMonteCarlo({ ...DEFAULT_SIM, trials: 30, mlpTrials: 1, mlpEpochs: 50 }, 'null');
console.log('\n[NULL] freq mean:', pct(nullRes.freq.mean), 'sd:', pct(nullRes.freq.sd), 'beatRandom:', pct(nullRes.freq.beatRandom));
console.log('[NULL] rand mean:', pct(nullRes.rand.mean), 'sd:', pct(nullRes.rand.sd));
console.log('[NULL] mlp mean:', nullRes.mlp ? pct(nullRes.mlp.mean) : 'n/a', 'beatRandom:', nullRes.mlp ? pct(nullRes.mlp.beatRandom) : 'n/a');

// 2. Planted: freq phai vuot random ro ret
const plantedRes = runMonteCarlo(
  { ...DEFAULT_SIM, trials: 30, mlpTrials: 0, hot: [7, 42], boost: 3 },
  'planted',
);
console.log('\n[PLANTED boost=3] freq mean:', pct(plantedRes.freq.mean), 'beatRandom:', pct(plantedRes.freq.beatRandom));
console.log('[PLANTED boost=3] rand mean:', pct(plantedRes.rand.mean));

// 3. Determinism: chay lai null, ket qua phai giong het
const nullRes2 = runMonteCarlo({ ...DEFAULT_SIM, trials: 30, mlpTrials: 1, mlpEpochs: 50 }, 'null');
console.log('\n[DETERMINISM] freq mean lan 2:', pct(nullRes2.freq.mean), '=== lan 1:', nullRes2.freq.mean === nullRes.freq.mean);

// Ket luan nhanh
const nullOk = Math.abs(nullRes.freq.mean - 0.3) < 0.03 && Math.abs(nullRes.rand.mean - 0.3) < 0.03;
const plantedOk = plantedRes.freq.mean > plantedRes.rand.mean + 0.05;
const detOk = nullRes2.freq.mean === nullRes.freq.mean;
console.log('\nNULL ~30%:', nullOk ? 'PASS' : 'FAIL');
console.log('PLANTED freq > rand:', plantedOk ? 'PASS' : 'FAIL');
console.log('DETERMINISM:', detOk ? 'PASS' : 'FAIL');
if (!nullOk || !plantedOk || !detOk) process.exit(1);
console.log('\nALL SMOKE TESTS PASSED');
