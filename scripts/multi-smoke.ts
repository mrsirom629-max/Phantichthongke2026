/** Smoke test cho lib/multivariate.ts + lib/ensemble2.ts. */
import { mulberry32, splitChrono, topK, MLP } from '../lib/nn';
import { pca, efa, kmeans, trainLDA } from '../lib/multivariate';
import {
  trainBagging,
  trainSubspaces,
  trainGradBoost,
  softVote,
  hardVote,
  blendWeights,
  weightedVote,
  evalScoreFn,
} from '../lib/ensemble2';
import { genNullHistory, buildXY } from '../lib/simulation';

/** Chuẩn N(0,1) bằng Box-Muller từ mulberry32. */
function randn(rng: () => number): number {
  let u = 0;
  while (u === 0) u = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

let failures = 0;
const check = (name: string, ok: boolean, detail: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`);
  if (!ok) failures++;
};

// 1. PCA: 1 nhân tố mạnh phải chiếm ưu thế
{
  const rng = mulberry32(1);
  const p = 30;
  const v = Array.from({ length: p }, () => rng());
  const vn = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  const dir = v.map((x) => x / vn);
  const X: number[][] = [];
  for (let i = 0; i < 80; i++) {
    const z = randn(rng) * 5; // tín hiệu mạnh
    X.push(dir.map((d) => z * d + randn(rng) * 0.5));
  }
  const res = pca(X, 3);
  check('PCA PC1 explained', res.explained[0] > 0.6, `PC1=${(res.explained[0] * 100).toFixed(1)}%`);
  const totalVar = res.eigenvalues.reduce((s, x) => s + Math.max(0, x), 0);
  check('PCA eigenvalues sum', totalVar > 0, `sum=${totalVar.toFixed(2)}`);
}

// 2. EFA: 2 khối biến phải tải lên 2 nhân tố khác nhau
{
  const rng = mulberry32(2);
  const X: number[][] = [];
  for (let i = 0; i < 200; i++) {
    const f1 = randn(rng);
    const f2 = randn(rng);
    const row: number[] = [];
    for (let j = 0; j < 20; j++) {
      row.push((j < 10 ? 0.8 * f1 : 0.8 * f2) + randn(rng) * 0.4);
    }
    X.push(row);
  }
  const res = efa(X, 2);
  // Trung bình |loading| theo khối × nhân tố
  const blockMean = (r0: number, r1: number, f: number) => {
    let s = 0;
    for (let i = r0; i < r1; i++) s += Math.abs(res.loadings[i][f]);
    return s / (r1 - r0);
  };
  const b1f0 = blockMean(0, 10, 0);
  const b1f1 = blockMean(0, 10, 1);
  const b2f0 = blockMean(10, 20, 0);
  const b2f1 = blockMean(10, 20, 1);
  const best1 = b1f0 > b1f1 ? 0 : 1;
  const best2 = b2f0 > b2f1 ? 0 : 1;
  check(
    'EFA block structure',
    best1 !== best2 && Math.max(b1f0, b1f1) > 0.4 && Math.max(b2f0, b2f1) > 0.4,
    `block1 best=F${best1} (${Math.max(b1f0, b1f1).toFixed(2)}), block2 best=F${best2} (${Math.max(b2f0, b2f1).toFixed(2)})`,
  );
}

// 3. K-means: 2 cụm tách biệt phải khôi phục được
{
  const rng = mulberry32(3);
  const X: number[][] = [];
  for (let i = 0; i < 50; i++) X.push([randn(rng) * 0.5, randn(rng) * 0.5]);
  for (let i = 0; i < 50; i++) X.push([10 + randn(rng) * 0.5, 10 + randn(rng) * 0.5]);
  const res = kmeans(X, 2, 7);
  // Độ tinh khiết: mỗi cụm chứa ≥90% điểm từ một blob
  let pure = true;
  for (let c = 0; c < 2; c++) {
    let first = 0;
    let second = 0;
    for (let i = 0; i < 100; i++) {
      if (res.assignments[i] === c) {
        if (i < 50) first++;
        else second++;
      }
    }
    const tot = first + second;
    if (tot > 0 && Math.max(first, second) / tot < 0.9) pure = false;
  }
  check('K-means purity', pure, `sizes=${res.sizes.join('/')}, iter=${res.iterations}`);
}

// 4. LDA: dữ liệu ngẫu nhiên → accuracy ≈ base rate; dữ liệu tách biệt → cao
{
  const rng = mulberry32(4);
  const Xr: number[][] = [];
  const yr: number[] = [];
  for (let i = 0; i < 100; i++) {
    Xr.push(Array.from({ length: 5 }, () => randn(rng)));
    yr.push(i % 2);
  }
  const resR = trainLDA(Xr.slice(0, 70), yr.slice(0, 70), Xr.slice(70), yr.slice(70));
  check(
    'LDA random ≈ baseRate',
    Math.abs(resR.accuracy - resR.baseRate) < 0.2,
    `acc=${(resR.accuracy * 100).toFixed(0)}% base=${(resR.baseRate * 100).toFixed(0)}%`,
  );
  const Xs: number[][] = [];
  const ys: number[] = [];
  for (let i = 0; i < 50; i++) {
    Xs.push(Array.from({ length: 5 }, () => randn(rng)));
    ys.push(0);
  }
  for (let i = 0; i < 50; i++) {
    Xs.push(Array.from({ length: 5 }, () => 4 + randn(rng)));
    ys.push(1);
  }
  const resS = trainLDA(Xs.slice(0, 70), ys.slice(0, 70), Xs.slice(70), ys.slice(70));
  check('LDA separable', resS.accuracy > 0.85, `acc=${(resS.accuracy * 100).toFixed(0)}%`);
}

// 5. Ensemble trên lịch sử null: bagging ≈ kỳ vọng ngẫu nhiên, blending weights tổng = 1
{
  const rng = mulberry32(5);
  const hist = genNullHistory(rng, 90, 30);
  const { X, Y } = buildXY(hist, 5);
  const { Xtr, Ytr, Xte, Yte } = splitChrono(X, Y, 0.3);
  const bag = trainBagging(Xtr, Ytr, { learners: 2, hidden: 16, epochs: 30, lr: 0.5, seed: 11 });
  const bagP = evalScoreFn(bag, Xte, Yte, 10);
  check('Bagging null ≈ 30%', Math.abs(bagP - 0.3) < 0.08, `precision@10=${(bagP * 100).toFixed(1)}%`);
  const sub = trainSubspaces(Xtr, Ytr, { learners: 2, hidden: 16, epochs: 30, lr: 0.5, seed: 12, frac: 0.5 });
  const subP = evalScoreFn(sub, Xte, Yte, 10);
  check('Subspaces null sane', subP >= 0 && subP <= 0.6, `precision@10=${(subP * 100).toFixed(1)}%`);
  const gb = trainGradBoost(Xtr, Ytr, { learners: 2, hidden: 16, epochs: 30, lr: 0.5, seed: 13, learnRate: 0.3 });
  const gbP = evalScoreFn(gb, Xte, Yte, 10);
  check('GradBoost null sane', gbP >= 0 && gbP <= 0.6, `precision@10=${(gbP * 100).toFixed(1)}%`);
  // Blending: tách hold-out từ train (70/30 chrono)
  const nBl = Math.max(1, Math.floor(Xtr.length * 0.3));
  const Xsub = Xtr.slice(0, Xtr.length - nBl);
  const Ysub = Ytr.slice(0, Ytr.length - nBl);
  const Xbl = Xtr.slice(Xtr.length - nBl);
  const Ybl = Ytr.slice(Ytr.length - nBl);
  const mlp = new MLP([100, 16, 100], 14);
  mlp.fit(Xsub, Ysub, 30, 0.5);
  const colSum = new Array<number>(100).fill(0);
  for (const row of Xsub) for (let j = 0; j < 100; j++) colSum[j] += row[j];
  const freqFn = () => colSum;
  const w = blendWeights([ (x) => mlp.forward(x), freqFn ], Xbl, Ybl, 10);
  const wSum = w.reduce((a, b) => a + b, 0);
  check('Blending weights sum=1', Math.abs(wSum - 1) < 1e-9, `w=[${w.map((v) => v.toFixed(2)).join(', ')}]`);
  const blendP = evalScoreFn(weightedVote([ (x) => mlp.forward(x), freqFn ], w), Xte, Yte, 10);
  check('Blending eval sane', blendP >= 0 && blendP <= 0.6, `precision@10=${(blendP * 100).toFixed(1)}%`);
  const sv = softVote([ (x) => mlp.forward(x), freqFn ]);
  const hv = hardVote([ (x) => mlp.forward(x), freqFn ], 10);
  check('Soft/hard vote length', sv(Xte[0]).length === 100 && hv(Xte[0]).length === 100, 'score vectors length 100');
  void topK;
}

console.log(failures === 0 ? '\nALL MULTI SMOKE TESTS PASSED' : `\n${failures} FAILURES`);
if (failures > 0) process.exit(1);
