/**
 * Ensemble viết tay — nạp từ 10 slide ensemble vào Lab.
 *
 * - Bootstrap sampling (02): lấy mẫu có hoàn lại, lặp được phép.
 * - Bagging (01): f̂(x) = (1/B)·Σ f̂_b(x) — B mô hình trên B bootstrap sample.
 * - Random subspaces (03): mỗi mô hình chỉ thấy một tập con đặc trưng ngẫu
 *   nhiên — "different views of the same observations".
 * - Random forests (04): bagging + subspaces trên CÂY quyết định. Ở đây gốc
 *   học là MLP (không có cây) nên hai kỹ thuật đó đã hiện thực dưới dạng
 *   bagging và subspaces — không có cây quyết định riêng.
 * - Boosting (05) / Gradient boosting (06): dãy learner nối tiếp, learner sau
 *   học phần dư của learner trước: r_im = −∂ℓ/∂F | F=F_{m−1}(x_i).
 * - Hard voting (07): lớp/số nào nhiều phiếu top-k nhất thì thắng.
 * - Soft voting (08): trung bình điểm đã chuẩn hóa rồi mới xếp hạng.
 * - Stacking (09): meta-model học trên dự báo out-of-fold. Blending (10) là
 *   biến thể đơn giản hơn: học trọng số tổ hợp trên MỘT tập hold-out.
 *   Ở đây hiện thực blending bằng coordinate ascent trên simplex (xác định,
 *   không ngẫu nhiên); stacking = blending với k-fold thay cho hold-out đơn.
 *
 * TRUNG THỰC: ensemble giảm phương sai / thiên lệch của MÔ HÌNH, không tạo
 * ra tín hiệu từ dữ liệu ngẫu nhiên. Trên dữ liệu ngẫu nhiên thuần, mọi
 * ensemble vẫn ≈ baseline ngẫu nhiên — kiểm chứng bằng mục 6 Monte Carlo.
 * Điểm số đầu ra CHƯA hiệu chuẩn: chỉ dùng để xếp hạng top-k.
 */
import { MLP, mulberry32, topK } from './nn';

export type ScoreFn = (x: number[]) => number[];

/** Chuẩn hóa min-max theo từng mẫu (để cộng điểm các mô hình khác thang). */
export function minMaxNorm(scores: number[]): number[] {
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  if (max - min < 1e-12) return scores.map(() => 0.5);
  return scores.map((s) => (s - min) / (max - min));
}

/** Precision@k trung bình cho một hàm điểm số (đúng chuẩn Lab). */
export function evalScoreFn(
  predFn: ScoreFn,
  Xte: number[][],
  Yte: number[][],
  k: number,
): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < Xte.length; i++) {
    const pred = new Set(topK(predFn(Xte[i]), k));
    const truth: number[] = [];
    for (let j = 0; j < 100; j++) if (Yte[i][j] === 1) truth.push(j);
    if (truth.length === 0) continue;
    let hit = 0;
    for (const t of truth) if (pred.has(t)) hit++;
    sum += hit / k;
    n++;
  }
  return n > 0 ? sum / n : 0;
}

/** Chỉ số bootstrap: lấy lại có hoàn lại từ n mẫu. */
function bootstrapIndices(rng: () => number, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(Math.floor(rng() * n));
  return out;
}

export interface EnsembleOpts {
  learners: number;
  hidden: number;
  epochs: number;
  lr: number;
  seed: number;
}

/** Bagging: B MLP trên bootstrap resample, trung bình điểm số. */
export function trainBagging(
  Xtr: number[][],
  Ytr: number[][],
  opts: EnsembleOpts,
): ScoreFn {
  const models: MLP[] = [];
  for (let b = 0; b < opts.learners; b++) {
    const rng = mulberry32(opts.seed + b);
    const idx = bootstrapIndices(rng, Xtr.length);
    const net = new MLP([100, opts.hidden, 100], opts.seed + b);
    net.fit(
      idx.map((i) => Xtr[i]),
      idx.map((i) => Ytr[i]),
      opts.epochs,
      opts.lr,
    );
    models.push(net);
  }
  return (x) => {
    const acc = new Array<number>(100).fill(0);
    for (const m of models) {
      const o = m.forward(x);
      for (let j = 0; j < 100; j++) acc[j] += o[j];
    }
    return acc.map((v) => v / models.length);
  };
}

/** Random subspaces: mỗi MLP chỉ thấy một tập con đặc trưng ngẫu nhiên. */
export function trainSubspaces(
  Xtr: number[][],
  Ytr: number[][],
  opts: EnsembleOpts & { frac: number },
): ScoreFn {
  const models: { net: MLP; subset: number[] }[] = [];
  const p = Xtr[0].length;
  const subSize = Math.max(5, Math.floor(p * opts.frac));
  for (let b = 0; b < opts.learners; b++) {
    const rng = mulberry32(opts.seed + 1000 + b);
    // Chọn tập con đặc trưng: xáo trộn chỉ số cột rồi lấy đầu
    const perm = Array.from({ length: p }, (_, i) => i);
    for (let i = perm.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [perm[i], perm[j]] = [perm[j], perm[i]];
    }
    const subset = perm.slice(0, subSize);
    const net = new MLP([subSize, opts.hidden, 100], opts.seed + 1000 + b);
    net.fit(
      Xtr.map((row) => subset.map((j) => row[j])),
      Ytr,
      opts.epochs,
      opts.lr,
    );
    models.push({ net, subset });
  }
  return (x) => {
    const acc = new Array<number>(100).fill(0);
    for (const { net, subset } of models) {
      const o = net.forward(subset.map((j) => x[j]));
      for (let j = 0; j < 100; j++) acc[j] += o[j];
    }
    return acc.map((v) => v / models.length);
  };
}

/** Soft voting: trung bình điểm đã chuẩn hóa min-max của các mô hình gốc. */
export function softVote(fns: ScoreFn[]): ScoreFn {
  return (x) => {
    const acc = new Array<number>(100).fill(0);
    for (const fn of fns) {
      const norm = minMaxNorm(fn(x));
      for (let j = 0; j < 100; j++) acc[j] += norm[j];
    }
    return acc.map((v) => v / fns.length);
  };
}

/**
 * Hard voting: mỗi mô hình bỏ phiếu cho top-k của nó; điểm = số phiếu.
 * Hòa phiếu thì topK (sort ổn định của JS) giữ số nhỏ trước.
 */
export function hardVote(fns: ScoreFn[], k: number): ScoreFn {
  return (x) => {
    const votes = new Array<number>(100).fill(0);
    for (const fn of fns) {
      for (const idx of topK(fn(x), k)) votes[idx]++;
    }
    return votes;
  };
}

/**
 * Học trọng số blending trên tập hold-out bằng coordinate ascent trên simplex:
 * bắt đầu từ trọng số đều, lần lượt thử ±step cho từng trọng số (chuẩn hóa lại
 * về tổng 1), giữ thay đổi nếu precision@k trên hold-out tăng; giảm step dần.
 * Xác định hoàn toàn (không ngẫu nhiên).
 */
export function blendWeights(
  fns: ScoreFn[],
  Xbl: number[][],
  Ybl: number[][],
  k: number,
): number[] {
  const m = fns.length;
  if (m === 0) return [];
  if (m === 1) return [1];
  let w = new Array<number>(m).fill(1 / m);
  const scoreOf = (weights: number[]): number => {
    const fn = (x: number[]) => {
      const acc = new Array<number>(100).fill(0);
      for (let t = 0; t < m; t++) {
        const norm = minMaxNorm(fns[t](x));
        for (let j = 0; j < 100; j++) acc[j] += weights[t] * norm[j];
      }
      return acc;
    };
    return evalScoreFn(fn, Xbl, Ybl, k);
  };
  let best = scoreOf(w);
  let step = 0.2;
  for (let iter = 0; iter < 60 && step >= 0.025; iter++) {
    let improved = false;
    for (let t = 0; t < m; t++) {
      for (const dir of [1, -1]) {
        const cand = w.slice();
        cand[t] += dir * step;
        if (cand[t] < 0) continue;
        const sum = cand.reduce((a, b) => a + b, 0);
        const normed = cand.map((v) => v / sum);
        const s = scoreOf(normed);
        if (s > best + 1e-12) {
          w = normed;
          best = s;
          improved = true;
        }
      }
    }
    if (!improved) step /= 2;
  }
  return w;
}

/** Tổ hợp có trọng số của các mô hình gốc (điểm đã chuẩn hóa min-max). */
export function weightedVote(fns: ScoreFn[], weights: number[]): ScoreFn {
  return (x) => {
    const acc = new Array<number>(100).fill(0);
    for (let t = 0; t < fns.length; t++) {
      const norm = minMaxNorm(fns[t](x));
      for (let j = 0; j < 100; j++) acc[j] += weights[t] * norm[j];
    }
    return acc;
  };
}

export interface GradBoostOpts {
  learners: number;
  hidden: number;
  epochs: number;
  lr: number;
  seed: number;
  /** Tốc độ học (shrinkage) cho mỗi learner — nhỏ thì ít overfit hơn. */
  learnRate: number;
}

/**
 * Gradient boosting cho log-loss với learner yếu là MLP (MSE loss):
 * - F_0 = tỷ lệ base rate từng đầu ra.
 * - Mỗi bước: p = F hiện tại; phần dư r = Y − p; learner học target (r+1)/2
 *   bằng MSE rồi map ngược về [−1, 1]; F += ν · phần dư ước lượng.
 * - Điểm cuối được clip về [0.01, 0.99] để luôn là điểm số hợp lệ.
 */
export function trainGradBoost(
  Xtr: number[][],
  Ytr: number[][],
  opts: GradBoostOpts,
): ScoreFn {
  const n = Xtr.length;
  const base = new Array<number>(100).fill(0);
  for (const y of Ytr) for (let j = 0; j < 100; j++) base[j] += y[j] / n;
  // F[i] = ước lượng hiện tại cho mẫu i (khởi tạo = base rate)
  const F: number[][] = Array.from({ length: n }, () => base.slice());
  const weak: MLP[] = [];
  const clip = (v: number) => Math.min(0.99, Math.max(0.01, v));
  for (let mIdx = 0; mIdx < opts.learners; mIdx++) {
    const targets = F.map((Fi, i) =>
      Fi.map((f, j) => (Ytr[i][j] - f + 1) / 2),
    );
    const net = new MLP([100, opts.hidden, 100], opts.seed + 5000 + mIdx);
    net.fit(Xtr, targets, opts.epochs, opts.lr, undefined, 'mse');
    weak.push(net);
    for (let i = 0; i < n; i++) {
      const o = net.forward(Xtr[i]);
      for (let j = 0; j < 100; j++) {
        F[i][j] = clip(F[i][j] + opts.learnRate * (2 * o[j] - 1));
      }
    }
  }
  return (x) => {
    const out = base.slice();
    for (const net of weak) {
      const o = net.forward(x);
      for (let j = 0; j < 100; j++) {
        out[j] = clip(out[j] + opts.learnRate * (2 * o[j] - 1));
      }
    }
    return out;
  };
}
