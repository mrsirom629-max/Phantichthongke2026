/**
 * Giải thích dự báo — "vì sao mô hình chọn số này?"
 *
 * Mỗi số dự báo kèm theo các CĂN CỨ mà mô hình thực sự dùng để xếp hạng nó:
 * - MLP: điểm sigmoid + hạng, tần suất cửa sổ gần, và top đặc trưng đóng góp
 *   (gradient × input: tần suất quá khứ của số nào đẩy điểm này lên mạnh nhất).
 * - Tần suất: số lần xuất hiện trong toàn bộ quá khứ + hạng.
 * - Đồ thị: hạng PageRank + các số hay đi cùng nhất.
 * - Tất cả (Borda): hạng của từng mô hình thành phần.
 * - Ensemble: điểm ensemble + hạng thành phần (soft/hard/blend) hoặc ghi chú
 *   3 learner (bag/sub/gb).
 *
 * TRUNG THỰC: các căn cứ này giải thích CÁCH MÔ HÌNH XẾP HẠNG — chúng mô tả
 * quá khứ và cách mô hình học từ quá khứ. Chúng KHÔNG chứng minh số đó sẽ ra:
 * các kỳ quay độc lập ngẫu nhiên, và một số có thể đứng hạng 1 chỉ vì cửa sổ
 * train gần như không đổi giữa các ngày (trùng ~98%) + seed cố định.
 */
import type { MLP } from './nn';
import { lotoOfDay } from './nn';
import { cmpDate } from './stats';
import { featureForNext, freqCounts, type EnsembleForecastResult } from './forecastModel';
import { buildCooccurrenceGraph, pageRank, topNeighbors } from './graph';
import { fmtNum, type ForecastModel } from './forecast';
import type { DayResult } from './types';

export interface ExplainRow {
  num: string;
  rank: number;
  /** Điểm thô của mô hình (hiển thị 3 chữ số thập phân, trừ tần suất/Borda). */
  score: number;
  /** Điểm này là loại gì (để hiển thị đơn vị). */
  scoreKind: 'mlp' | 'count' | 'pagerank' | 'borda' | 'ensemble' | 'votes';
  facts: string[];
}

export interface ExplainInput {
  model: ForecastModel;
  numbers: string[];
  past: DayResult[];
  lookback: number;
  mlp?: MLP;
  ensemble?: EnsembleForecastResult;
}

/** Hạng 1-based; hòa điểm thì số nhỏ xếp trước (khớp topK). */
function rankOf(scores: number[], idx: number): number {
  const order = scores
    .map((s, i) => ({ s, i }))
    .sort((a, b) => b.s - a.s || a.i - b.i);
  return order.findIndex((x) => x.i === idx) + 1;
}

/** Tần suất mỗi số trong `lookback` ngày gần nhất của past. */
function recentCounts(past: DayResult[], lookback: number): number[] {
  const sorted = past.slice().sort((a, b) => cmpDate(a.date, b.date));
  const counts = new Array<number>(100).fill(0);
  const start = Math.max(0, sorted.length - lookback);
  for (let j = start; j < sorted.length; j++) {
    for (const n of lotoOfDay(sorted[j])) counts[n]++;
  }
  return counts;
}

export function buildExplanation(inp: ExplainInput): ExplainRow[] {
  const { model, numbers, past, lookback } = inp;
  const feature = featureForNext(past, lookback);
  const freq = freqCounts(past);
  const recent = recentCounts(past, lookback);
  const rows: ExplainRow[] = [];

  // Tính trước điểm các mô hình thành phần khi cần
  const mlpScores = inp.mlp ? inp.mlp.forward(feature) : null;
  let graphScores: number[] | null = null;
  if (model === 'graph' || model === 'all') {
    graphScores = pageRank(buildCooccurrenceGraph(past));
  }

  numbers.forEach((numStr, ri) => {
    const num = parseInt(numStr, 10);
    const rank = ri + 1;
    const facts: string[] = [];
    let score = 0;
    let scoreKind: ExplainRow['scoreKind'] = 'ensemble';

    if (model === 'mlp' && inp.mlp && mlpScores) {
      score = mlpScores[num];
      scoreKind = 'mlp';
      const grad = inp.mlp.inputGrad(feature, num);
      const topPos = grad
        .map((g, i) => ({ i, c: g * feature[i] }))
        .filter((x) => x.c > 0)
        .sort((a, b) => b.c - a.c)
        .slice(0, 3);
      facts.push(`Điểm MLP ${score.toFixed(3)} (hạng #${rankOf(mlpScores, num)}).`);
      facts.push(
        `Xuất hiện ${recent[num]} lần trong ${lookback} ngày gần nhất (hạng #${rankOf(recent, num)} về tần suất gần).`,
      );
      if (topPos.length > 0) {
        facts.push(
          `Đẩy điểm này lên mạnh nhất: các số ${topPos
            .map((t) => fmtNum(String(t.i)))
            .join(', ')} — tần suất quá khứ của chúng làm MLP chấm số này cao (gradient × input).`,
        );
      }
    } else if (model === 'freq') {
      score = freq[num];
      scoreKind = 'count';
      facts.push(
        `Xuất hiện ${freq[num]} lần trong ${past.length} ngày quá khứ (hạng #${rankOf(freq, num)}).`,
      );
    } else if (model === 'graph' && graphScores) {
      score = graphScores[num];
      scoreKind = 'pagerank';
      const nb = topNeighbors(buildCooccurrenceGraph(past), num, 3)
        .map((n) => `${fmtNum(String(n.num))} (${n.weight} ngày)`)
        .join(', ');
      facts.push(`PageRank hạng #${rankOf(graphScores, num)} — số trung tâm trong đồ thị đồng xuất hiện.`);
      if (nb) facts.push(`Hay đi cùng nhất: ${nb}.`);
    } else if (model === 'all' && mlpScores && graphScores) {
      const rMlp = rankOf(mlpScores, num);
      const rFreq = rankOf(freq, num);
      const rGraph = rankOf(graphScores, num);
      score = 100 - rMlp + (100 - rFreq) + (100 - rGraph);
      scoreKind = 'borda';
      facts.push(
        `Hạng MLP #${rMlp}, hạng tần suất #${rFreq}, hạng PageRank #${rGraph} → cộng điểm Borda theo thứ hạng (tổng ${score.toFixed(0)}).`,
      );
    } else if (inp.ensemble) {
      const ens = inp.ensemble;
      score = ens.scores[num];
      scoreKind = model === 'hard' ? 'votes' : 'ensemble';
      if (model === 'bag' || model === 'sub' || model === 'gb') {
        const label =
          model === 'bag' ? 'Bagging' : model === 'sub' ? 'Random subspaces' : 'Gradient boosting';
        facts.push(`${label}: điểm ensemble ${score.toFixed(3)} (tổng hợp 3 learner).`);
        facts.push(
          `Tần suất ${lookback} ngày gần nhất hạng #${rankOf(recent, num)} (bối cảnh thêm, không phải căn cứ chính).`,
        );
      } else if (ens.components && ens.components.length >= 2) {
        const [c0, c1] = ens.components;
        const r0 = rankOf(c0.scores, num);
        const r1 = rankOf(c1.scores, num);
        if (model === 'soft') {
          facts.push(
            `Soft voting: hạng MLP #${r0}, hạng tần suất #${r1} → trung bình điểm đã chuẩn hóa min-max.`,
          );
        } else if (model === 'hard') {
          const k = numbers.length;
          facts.push(
            `Hard voting: ${r0 <= k ? 'MLP chọn' : 'MLP không chọn'} (hạng #${r0}), ${
              r1 <= k ? 'tần suất chọn' : 'tần suất không chọn'
            } (hạng #${r1}) → tổng ${score.toFixed(0)} phiếu.`,
          );
        } else if (model === 'blend' && ens.weights) {
          facts.push(
            `Blending: hạng MLP #${r0}, hạng tần suất #${r1}, trọng số học trên hold-out ${ens.weights
              .map((w) => w.toFixed(2))
              .join(' / ')} → điểm tổ hợp ${score.toFixed(3)}.`,
          );
        }
      }
    }

    rows.push({ num: numStr, rank, score, scoreKind, facts });
  });
  return rows;
}

/** Nhãn hiển thị cho cột điểm theo loại điểm. */
export function scoreLabel(kind: ExplainRow['scoreKind']): string {
  switch (kind) {
    case 'mlp':
      return 'Điểm MLP';
    case 'count':
      return 'Số lần xuất hiện';
    case 'pagerank':
      return 'PageRank';
    case 'borda':
      return 'Điểm Borda';
    case 'votes':
      return 'Số phiếu';
    case 'ensemble':
      return 'Điểm ensemble';
  }
}
