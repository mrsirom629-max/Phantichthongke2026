/**
 * Mô phỏng Monte Carlo cho Lab — đấu nối kỷ luật eval từ tri thức LLM
 * (kim chỉ nam 16/10) sang web xổ số.
 *
 * Tri thức chuyển sang được KHÔNG phải decoding (MLP không có temperature
 * hay top_p — các núm đó chỉ có ý nghĩa với LLM), mà là KỶ LUẬT ĐÁNH GIÁ:
 * - Eval set cố định, chấm tự động, so sánh trước–sau (như eval set 23 cases
 *   của gateway).
 * - Determinism: mọi thứ tái lập được từ seed (mulberry32).
 * - Grounding: kiểm định pipeline trên dữ liệu có GROUND TRUTH ĐÃ BIẾT
 *   trước khi tin điểm số trên dữ liệu thật.
 * - Verification: một mô hình chỉ "tốt" khi vượt random cả trên dữ liệu thật
 *   LẪN giữ im lặng trên dữ liệu ngẫu nhiên thuần (không tự sinh tín hiệu giả).
 *
 * Hai chế độ mô phỏng:
 * - "null": mỗi ngày là tập lô tô ngẫu nhiên thuần túy, không có tín hiệu.
 *   Kỳ vọng: mọi mô hình ≈ baseline ngẫu nhiên (precision@k ≈ perDay/100).
 *   Nếu pipeline cho ra "vượt trội" ở đây thì pipeline có lỗi.
 * - "planted": cấy tín hiệu đã biết — một số số "hot" có trọng số cao hơn.
 *   Đo khả năng phát hiện (detection power): tín hiệu phải mạnh đến đâu thì
 *   mô hình mới nhìn thấy được. Tín hiệu yếu hơn ngưỡng này chìm trong nhiễu.
 *
 * QUAN TRỌNG: mô phỏng KHÔNG làm dự đoán chính xác hơn. Các kỳ quay thật là
 * độc lập ngẫu nhiên — mô phỏng chỉ hiệu chuẩn ĐỘ TIN CẬY của điểm đánh giá,
 * để khỏi ngộ nhận dao động ngẫu nhiên thành "mô hình tốt".
 */
import { MLP, mulberry32, splitChrono, topK } from './nn';

export type SimMode = 'null' | 'planted';

export interface SimConfig {
  /** Số ngày mỗi lịch sử mô phỏng (mặc định 90, giống Lab). */
  days: number;
  /** Số lô tô phân biệt mỗi ngày (mặc định 30, gần thực tế XSMN 2 tỉnh). */
  perDay: number;
  /** Top-k đánh giá (mặc định 10). */
  k: number;
  /** Lookback cho feature tần suất (mặc định 5, giống Lab). */
  lookback: number;
  /** Số trial Monte Carlo cho freq/random (mặc định 100). */
  trials: number;
  /** Seed gốc — mỗi trial dùng seed + trial, kết quả tái lập được. */
  seed: number;
  /** Số trial chạy thêm MLP (mặc định 3 — MLP đắt, không chạy mọi trial). */
  mlpTrials: number;
  /** Epoch huấn luyện MLP trong mô phỏng (mặc định 100). */
  mlpEpochs: number;
  /** Số nơ-ron tầng ẩn của MLP (mặc định 32, giống Lab). */
  mlpHidden: number;
  /** Chế độ planted: các số hot được cấy (ví dụ [7, 42]). */
  hot: number[];
  /** Chế độ planted: trọng số của số hot so với số thường (ví dụ 2 = gấp đôi). */
  boost: number;
}

export const DEFAULT_SIM: SimConfig = {
  days: 90,
  perDay: 30,
  k: 10,
  lookback: 5,
  trials: 100,
  seed: 20261022,
  mlpTrials: 3,
  mlpEpochs: 100,
  mlpHidden: 32,
  hot: [7, 42],
  boost: 2,
};

/** Kỳ vọng lý thuyết của precision@k khi đoán ngẫu nhiên k số phân biệt. */
export function randomExpectation(perDay: number): number {
  return perDay / 100;
}

/** Chọn n số phân biệt ngẫu nhiên từ 0–99 (Fisher-Yates rút gọn). */
function sampleDistinct(rng: () => number, n: number): number[] {
  const pool: number[] = Array.from({ length: 100 }, (_, i) => i);
  const out: number[] = [];
  for (let i = 0; i < n && pool.length > 0; i++) {
    const idx = Math.floor(rng() * pool.length);
    out.push(pool.splice(idx, 1)[0]);
  }
  return out;
}

/**
 * Lấy mẫu không hoàn lại có trọng số (Efraimidis–Spirakis A-ES):
 * key_i = u_i^(1/w_i), chọn perDay key lớn nhất. Đúng phân bố, không cần lặp.
 */
function sampleWeighted(rng: () => number, weights: number[], n: number): number[] {
  const keyed = weights.map((w, i) => ({ i, key: Math.pow(rng(), 1 / w) }));
  keyed.sort((a, b) => b.key - a.key);
  return keyed.slice(0, Math.min(n, weights.length)).map((o) => o.i);
}

/** Một lịch sử mô phỏng: mỗi ngày là một tập lô tô (số phân biệt 00–99). */
export type LotoHistory = number[][];

/** Chế độ null: mọi ngày ngẫu nhiên thuần túy, không tín hiệu. */
export function genNullHistory(rng: () => number, days: number, perDay: number): LotoHistory {
  const hist: LotoHistory = [];
  for (let d = 0; d < days; d++) hist.push(sampleDistinct(rng, perDay));
  return hist;
}

/** Chế độ planted: các số hot có trọng số `boost` lần số thường. */
export function genPlantedHistory(
  rng: () => number,
  days: number,
  perDay: number,
  hot: number[],
  boost: number,
): LotoHistory {
  const weights = new Array<number>(100).fill(1);
  for (const h of hot) if (h >= 0 && h < 100) weights[h] = boost;
  const hist: LotoHistory = [];
  for (let d = 0; d < days; d++) hist.push(sampleWeighted(rng, weights, perDay));
  return hist;
}

interface XY {
  X: number[][];
  Y: number[][];
}

/**
 * Dựng feature/label từ lịch sử lô tô — đúng công thức buildDataset của Lab
 * (feature = tần suất tương đối trong lookback ngày trước, label = multi-hot
 * của ngày tiếp theo), chỉ khác đầu vào là tập lô tô thay vì DayResult.
 */
export function buildXY(history: LotoHistory, lookback: number): XY {
  const X: number[][] = [];
  const Y: number[][] = [];
  for (let i = lookback; i < history.length; i++) {
    const counts = new Array<number>(100).fill(0);
    let total = 0;
    for (let j = i - lookback; j < i; j++) {
      for (const n of history[j]) {
        counts[n]++;
        total++;
      }
    }
    X.push(counts.map((c) => (total > 0 ? c / total : 0)));
    const y = new Array<number>(100).fill(0);
    for (const n of history[i]) y[n] = 1;
    Y.push(y);
  }
  return { X, Y };
}

/** Precision@k trung bình trên tập test cho một hàm dự đoán. */
function precisionAtK(
  predFn: (x: number[]) => number[],
  Xte: number[][],
  Yte: number[][],
  k: number,
): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < Xte.length; i++) {
    const pred = new Set(predFn(Xte[i]));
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

/** Baseline ngẫu nhiên: k số phân biệt mỗi kỳ, một luồng rng xuyên suốt. */
function randomK(rng: () => number, k: number): number[] {
  return sampleDistinct(rng, k);
}

export interface TrialScore {
  freq: number;
  rand: number;
  mlp: number | null; // null khi trial này không chạy MLP
}

/** Đánh giá freq + random (+ MLP nếu yêu cầu) trên một lịch sử mô phỏng. */
export function evalHistory(
  history: LotoHistory,
  cfg: SimConfig,
  runMLP: boolean,
  mlpSeed: number,
): TrialScore {
  const { X, Y } = buildXY(history, cfg.lookback);
  const { Xtr, Ytr, Xte, Yte } = splitChrono(X, Y, 0.3);
  // Baseline tần suất: k số hay về nhất trong phần train
  const colSum = new Array<number>(100).fill(0);
  for (const row of Xtr) for (let j = 0; j < 100; j++) colSum[j] += row[j];
  const freqTop = topK(colSum, cfg.k);
  const rng = mulberry32(mlpSeed + 99991); // luồng riêng cho baseline random
  const freq = precisionAtK(() => freqTop, Xte, Yte, cfg.k);
  const rand = precisionAtK(() => randomK(rng, cfg.k), Xte, Yte, cfg.k);
  let mlp: number | null = null;
  if (runMLP && Xtr.length > 0) {
    const net = new MLP([100, cfg.mlpHidden, 100], mlpSeed);
    net.fit(Xtr, Ytr, cfg.mlpEpochs, 0.5);
    mlp = precisionAtK((x) => topK(net.forward(x), cfg.k), Xte, Yte, cfg.k);
  }
  return { freq, rand, mlp };
}

export interface ModelStats {
  mean: number;
  sd: number;
  min: number;
  max: number;
  /** Tỷ lệ trial mà mô hình vượt baseline ngẫu nhiên (chỉ tính khi có rand). */
  beatRandom: number;
  n: number;
}

export interface MonteCarloResult {
  mode: SimMode;
  cfg: SimConfig;
  freq: ModelStats;
  rand: ModelStats;
  mlp: ModelStats | null;
  /** Kỳ vọng lý thuyết của precision@k ngẫu nhiên (= perDay/100). */
  theory: number;
}

function summarize(values: number[], randValues: number[] | null): ModelStats {
  const n = values.length;
  const mean = n > 0 ? values.reduce((a, b) => a + b, 0) / n : 0;
  const variance =
    n > 1 ? values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1) : 0;
  let beat = 0;
  if (randValues) {
    for (let i = 0; i < Math.min(values.length, randValues.length); i++) {
      if (values[i] > randValues[i] + 1e-12) beat++;
    }
  }
  return {
    mean,
    sd: Math.sqrt(variance),
    min: n > 0 ? Math.min(...values) : 0,
    max: n > 0 ? Math.max(...values) : 0,
    beatRandom: randValues && randValues.length > 0 ? beat / Math.min(values.length, randValues.length) : 0,
    n,
  };
}

/**
 * Runner chạy từng trial — để UI gọi step() theo từng nhịp setInterval
 * (không đơ trình duyệt khi chạy MLP). runMonteCarlo dùng chung runner này.
 */
export interface MonteCarloRunner {
  total: number;
  done: number;
  step(): void;
  finished(): boolean;
  result(): MonteCarloResult;
}

export function createMonteCarloRunner(cfg: SimConfig, mode: SimMode): MonteCarloRunner {
  const freqs: number[] = [];
  const rands: number[] = [];
  const mlps: number[] = [];
  let done = 0;
  return {
    total: cfg.trials,
    get done() {
      return done;
    },
    step() {
      if (done >= cfg.trials) return;
      const t = done;
      const rng = mulberry32(cfg.seed + t);
      const history =
        mode === 'planted'
          ? genPlantedHistory(rng, cfg.days, cfg.perDay, cfg.hot, cfg.boost)
          : genNullHistory(rng, cfg.days, cfg.perDay);
      const score = evalHistory(history, cfg, t < cfg.mlpTrials, cfg.seed + t);
      freqs.push(score.freq);
      rands.push(score.rand);
      if (score.mlp !== null) mlps.push(score.mlp);
      done++;
    },
    finished() {
      return done >= cfg.trials;
    },
    result(): MonteCarloResult {
      return {
        mode,
        cfg,
        freq: summarize(freqs, rands),
        rand: summarize(rands, null),
        mlp: mlps.length > 0 ? summarize(mlps, rands.slice(0, mlps.length)) : null,
        theory: randomExpectation(cfg.perDay),
      };
    },
  };
}

/**
 * Chạy Monte Carlo: lặp `trials` lịch sử mô phỏng độc lập (seed + trial),
 * đánh giá freq + random mọi trial, MLP chỉ `mlpTrials` trial đầu.
 * onTrial(trial, total) gọi sau mỗi trial để UI cập nhật tiến độ.
 */
export function runMonteCarlo(
  cfg: SimConfig,
  mode: SimMode,
  onTrial?: (trial: number, total: number) => void,
): MonteCarloResult {
  const runner = createMonteCarloRunner(cfg, mode);
  while (!runner.finished()) {
    runner.step();
    if (onTrial) onTrial(runner.done, runner.total);
  }
  return runner.result();
}
