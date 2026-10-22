/**
 * Huấn luyện & dự báo cho vòng lặp mô phỏng (dùng được cả client lẫn server).
 * - Train trên TOÀN BỘ quá khứ trước ngày mục tiêu (không rò rỉ tương lai).
 * - Điểm số đầu ra CHƯA hiệu chuẩn: chỉ dùng để xếp hạng top-k,
 *   không diễn giải thành "xác suất trúng".
 */
import { MLP, buildDataset, lotoOfDay, topK } from './nn';
import { cmpDate } from './stats';
import type { DayResult } from './types';
import { fmtNum } from './forecast';
import {
  blendWeights,
  hardVote,
  softVote,
  trainBagging,
  trainGradBoost,
  trainSubspaces,
  weightedVote,
  type ScoreFn,
} from './ensemble2';

export interface TrainProgress {
  epoch: number;
  total: number;
  loss: number;
}

/** Huấn luyện chia chunk qua setTimeout → không đơ UI trên trình duyệt. */
export async function trainAsync(
  mlp: MLP,
  X: number[][],
  Y: number[][],
  epochs: number,
  lr: number,
  chunk: number,
  onProgress?: (p: TrainProgress) => void,
): Promise<void> {
  let done = 0;
  while (done < epochs) {
    const step = Math.min(chunk, epochs - done);
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        mlp.fit(X, Y, step, lr, (e, loss) =>
          onProgress?.({ epoch: done + e + 1, total: epochs, loss }),
        );
        resolve();
      }, 0);
    });
    done += step;
  }
}

/**
 * Vector đặc trưng cho "kỳ tiếp theo": tần suất tương đối của 100 số lô tô
 * trong `lookback` ngày gần nhất — đúng cách buildDataset dựng feature X.
 */
export function featureForNext(days: DayResult[], lookback: number): number[] {
  const sorted = days.slice().sort((a, b) => cmpDate(a.date, b.date));
  const lotos = sorted.map(lotoOfDay);
  const counts = new Array<number>(100).fill(0);
  let total = 0;
  const start = Math.max(0, lotos.length - lookback);
  for (let j = start; j < lotos.length; j++) {
    for (const n of lotos[j]) {
      counts[n]++;
      total++;
    }
  }
  return counts.map((c) => (total > 0 ? c / total : 0));
}

/** Dự báo top-k bằng MLP đã huấn luyện. Trả về ["00".."99"] theo thứ hạng. */
export function predictTopK(
  mlp: MLP,
  days: DayResult[],
  lookback: number,
  k: number,
): string[] {
  const scores = mlp.forward(featureForNext(days, lookback));
  return topK(scores, k).map((i) => fmtNum(String(i)));
}

/** Số lần xuất hiện của 100 số lô tô trong toàn bộ cửa sổ dữ liệu. */
export function freqCounts(days: DayResult[]): number[] {
  const counts = new Array<number>(100).fill(0);
  for (const d of days) for (const n of lotoOfDay(d)) counts[n]++;
  return counts;
}

/** Baseline tần suất: k số xuất hiện nhiều nhất trong cửa sổ dữ liệu. */
export function freqTopK(days: DayResult[], k: number): string[] {
  return topK(freqCounts(days), k).map((i) => fmtNum(String(i)));
}

/**
 * Huấn luyện trọn gói một mô hình MLP dự báo trên dữ liệu quá khứ.
 * Trả về mlp đã train xong (toàn bộ mẫu, không tách test — "test" là tương lai).
 */
export async function trainForecastMLP(
  days: DayResult[],
  lookback: number,
  hidden: number,
  epochs: number,
  lr: number,
  seed: number,
  onProgress?: (p: TrainProgress) => void,
): Promise<MLP> {
  const ds = buildDataset(days, lookback);
  if (ds.X.length === 0) throw new Error('Không đủ dữ liệu để dựng mẫu huấn luyện.');
  const mlp = new MLP([100, hidden, 100], seed);
  await trainAsync(mlp, ds.X, ds.Y, epochs, lr, 25, onProgress);
  return mlp;
}

/**
 * Các mô hình ensemble của Lab mục 7e, đưa vào pipeline Dự báo.
 * Điểm đấu nối Lab → Dự báo: cùng một hàm train (trainBagging, trainSubspaces,
 * trainGradBoost, softVote, hardVote, blendWeights) mà Lab dùng để kiểm định
 * trên tập test quá khứ — ở đây train lại trên TOÀN BỘ quá khứ trước ngày mục
 * tiêu rồi dự báo kỳ tiếp theo. Tần suất dùng chung là freqCounts trên toàn
 * bộ quá khứ (đúng chuẩn freqTopK), không rò rỉ tương lai.
 * Blending tách hold-out 30% trong train để học trọng số (không nhìn test).
 */
export type EnsembleForecastKind = 'bag' | 'sub' | 'soft' | 'hard' | 'blend' | 'gb';

/** Kết quả đầy đủ của một mô hình ensemble — số + điểm + thành phần (để giải thích). */
export interface EnsembleForecastResult {
  numbers: string[];
  /** Điểm ensemble cho từng số 00–99 tại feature kỳ mục tiêu. */
  scores: number[];
  /** Điểm từng mô hình thành phần (soft/hard/blend: MLP + tần suất). */
  components?: { label: string; scores: number[] }[];
  /** Trọng số blending tương ứng components (chỉ có ở kind 'blend'). */
  weights?: number[];
}

export function predictEnsembleTopK(
  kind: EnsembleForecastKind,
  days: DayResult[],
  lookback: number,
  hidden: number,
  epochs: number,
  k: number,
): EnsembleForecastResult {
  const ds = buildDataset(days, lookback);
  if (ds.X.length === 0) throw new Error('Không đủ dữ liệu để dựng mẫu huấn luyện.');
  const feature = featureForNext(days, lookback);
  const freqScores = freqCounts(days);
  const freqFn: ScoreFn = () => freqScores;
  const LEARNERS = 3;
  let scoreFn: ScoreFn;
  let components: { label: string; scores: number[] }[] | undefined;
  let weights: number[] | undefined;
  switch (kind) {
    case 'bag':
      scoreFn = trainBagging(ds.X, ds.Y, { learners: LEARNERS, hidden, epochs, lr: 0.5, seed: 101 });
      break;
    case 'sub':
      scoreFn = trainSubspaces(ds.X, ds.Y, { learners: LEARNERS, hidden, epochs, lr: 0.5, seed: 102, frac: 0.5 });
      break;
    case 'gb':
      scoreFn = trainGradBoost(ds.X, ds.Y, { learners: LEARNERS, hidden, epochs, lr: 0.5, seed: 103, learnRate: 0.3 });
      break;
    case 'soft': {
      const mlp = new MLP([100, hidden, 100], 42);
      mlp.fit(ds.X, ds.Y, epochs, 0.5);
      const mlpScores = mlp.forward(feature);
      scoreFn = softVote([(x) => mlp.forward(x), freqFn]);
      components = [
        { label: 'MLP', scores: mlpScores },
        { label: 'Tần suất', scores: freqScores },
      ];
      break;
    }
    case 'hard': {
      const mlp = new MLP([100, hidden, 100], 42);
      mlp.fit(ds.X, ds.Y, epochs, 0.5);
      const mlpScores = mlp.forward(feature);
      scoreFn = hardVote([(x) => mlp.forward(x), freqFn], k);
      components = [
        { label: 'MLP', scores: mlpScores },
        { label: 'Tần suất', scores: freqScores },
      ];
      break;
    }
    case 'blend': {
      const nBl = Math.max(1, Math.floor(ds.X.length * 0.3));
      const Xsub = ds.X.slice(0, ds.X.length - nBl);
      const Ysub = ds.Y.slice(0, ds.Y.length - nBl);
      const Xbl = ds.X.slice(ds.X.length - nBl);
      const Ybl = ds.Y.slice(ds.Y.length - nBl);
      const mlp = new MLP([100, hidden, 100], 43);
      mlp.fit(Xsub, Ysub, epochs, 0.5);
      const mlpSubFn: ScoreFn = (x) => mlp.forward(x);
      const w = blendWeights([mlpSubFn, freqFn], Xbl, Ybl, k);
      scoreFn = weightedVote([mlpSubFn, freqFn], w);
      components = [
        { label: 'MLP', scores: mlp.forward(feature) },
        { label: 'Tần suất', scores: freqScores },
      ];
      weights = w;
      break;
    }
  }
  const scores = scoreFn(feature);
  return {
    numbers: topK(scores, k).map((i) => fmtNum(String(i))),
    scores,
    components,
    weights,
  };
}
