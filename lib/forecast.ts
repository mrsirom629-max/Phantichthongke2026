/**
 * Vòng lặp dự báo → nhật ký → đối chiếu → cải tiến liên tục ("mức độ tiên hóa").
 *
 * Nguyên tắc audit được áp dụng (từ TRADE2026_AUDIT_KAIZEN_HANDOFF):
 * - Journal ghi snapshot TRƯỚC khi outcome xuất hiện; cấm backfill dự báo
 *   vào sự kiện cũ (A19).
 * - Kỷ luật thời gian: mô phỏng chỉ dùng dữ liệu trước ngày mục tiêu (A04/A07).
 * - Đánh giá trung thực kèm baseline trên cùng tập truth (A05); điểm số mô
 *   hình CHƯA hiệu chuẩn, không gọi là "xác suất trúng".
 * - Mô hình mới chạy ở chế độ shadow: chỉ ghi nhận để đo lường.
 *
 * Module này thuần túy (client & server đều dùng được).
 */
import type { DayResult, Mien } from './types';
import { lotoOf, analysisProvinces } from './stats';

export type ForecastModel =
  | 'mlp'
  | 'freq'
  | 'graph'
  | 'all'
  | 'bag'
  | 'sub'
  | 'soft'
  | 'hard'
  | 'blend'
  | 'gb';

export interface ForecastParams {
  lookback: number;
  hidden: number;
  epochs: number;
  lr: number;
  seed: number;
}

export interface ForecastDataRange {
  from: string; // DD-MM-YYYY
  to: string; // DD-MM-YYYY (ngày dữ liệu mới nhất, < targetDate)
  days: number;
  live: number; // số ngày live Minh Ngọc
  seed: number; // số ngày dùng mẫu
}

export interface ForecastMetrics {
  hits: number;
  hitNumbers: string[]; // các số mô phỏng TRÚNG (nằm trong tập truth) — để tô đậm trên UI
  precision: number; // hits / k
  recall: number; // hits / truthSize
  truthSize: number; // số lô tô phân biệt thật trong ngày
  baselinePrecision: number; // kỳ vọng của đoán ngẫu nhiên = truthSize / 100
}

export interface ForecastEntry {
  id: string;
  createdAt: string; // ISO
  targetDate: string; // DD-MM-YYYY — ngày được mô phỏng
  mien: Mien; // miền của mô phỏng (entry cũ thiếu trường này = 'nam')
  model: ForecastModel;
  modelVersion: string;
  mode: 'shadow'; // luôn shadow: chỉ ghi nhận để đo lường
  k: number;
  params: ForecastParams;
  dataRange: ForecastDataRange;
  numbers: string[]; // top-k theo thứ hạng mô hình, "00".."99"
  status: 'pending' | 'reconciled';
  reconciledAt?: string; // ISO
  metrics?: ForecastMetrics;
  note?: string;
}

/** Miền của entry — tương thích ngược: entry cũ chưa có mien thì là 'nam'. */
export function entryMien(e: ForecastEntry): Mien {
  return e.mien === 'bac' ? 'bac' : 'nam';
}

export const MODEL_VERSIONS: Record<ForecastModel, string> = {
  mlp: 'mlp-100-h-100-sigmoid-xavier-bce-sgd-v1',
  freq: 'freq-topk-v1',
  graph: 'graph-pagerank-cooccur-v1',
  all: 'ensemble-borda-mlp-freq-graph-v1',
  bag: 'ensemble-bagging-3mlp-bootstrap-v1',
  sub: 'ensemble-subspaces-3mlp-half-v1',
  soft: 'ensemble-softvote-mlp-freq-v1',
  hard: 'ensemble-hardvote-mlp-freq-v1',
  blend: 'ensemble-blending-mlp-freq-holdout-v1',
  gb: 'ensemble-gradboost-3mlp-residual-v1',
};

export const MODEL_LABELS: Record<ForecastModel, string> = {
  mlp: 'MLP (mạng nơ-ron)',
  freq: 'Tần suất (baseline)',
  graph: 'Đồ thị tri thức (PageRank)',
  all: 'Tất cả (kết hợp 3 mô hình)',
  bag: 'Bagging (3 MLP bootstrap)',
  sub: 'Random subspaces (3 MLP)',
  soft: 'Soft voting (MLP + tần suất)',
  hard: 'Hard voting (MLP + tần suất)',
  blend: 'Blending (trọng số hold-out)',
  gb: 'Gradient boosting (3 learner)',
};

/** Tập lô tô phân biệt trong một ngày (2 chữ số cuối mọi giải, 2 tỉnh đầu tiên). */
export function truthLotoSet(day: DayResult): Set<string> {
  const s = new Set<string>();
  for (const p of analysisProvinces(day)) {
    for (const n of lotoOf(p.prizes)) s.add(n);
  }
  return s;
}

/** Chấm điểm một mô phỏng trước tập truth. */
export function scoreForecast(numbers: string[], truth: Set<string>): ForecastMetrics {
  const k = numbers.length;
  const hitNumbers = numbers.filter((n) => truth.has(n));
  const hits = hitNumbers.length;
  return {
    hits,
    hitNumbers,
    precision: k > 0 ? hits / k : 0,
    recall: truth.size > 0 ? hits / truth.size : 0,
    truthSize: truth.size,
    baselinePrecision: truth.size / 100,
  };
}

/** Kỳ vọng precision@k khi đoán ngẫu nhiên k số phân biệt. */
export function randomBaselinePrecision(truthSize: number): number {
  return truthSize / 100;
}

export function fmtPct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

export function fmtNum(n: string): string {
  return n.padStart(2, '0');
}
