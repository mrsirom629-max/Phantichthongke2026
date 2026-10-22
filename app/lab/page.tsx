'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { MLP, buildDataset, lotoOfDay, mulberry32, splitChrono, topK } from '@/lib/nn';
import {
  createMonteCarloRunner,
  type MonteCarloResult,
  type SimConfig,
  type SimMode,
} from '@/lib/simulation';
import {
  efa,
  kmeans,
  pca,
  trainLDA,
  type LDAResult,
} from '@/lib/multivariate';
import {
  blendWeights,
  evalScoreFn,
  hardVote,
  softVote,
  trainBagging,
  trainGradBoost,
  trainSubspaces,
  weightedVote,
  type ScoreFn,
} from '@/lib/ensemble2';
import { PRIZE_COUNTS, PRIZE_DIGITS, MB_PRIZE_SPEC } from '@/lib/constants';
import {
  buildCooccurrenceGraph,
  dayLotoSet,
  evaluateGraph,
  gapDaysOf,
  pageRank,
  topEdges,
  topKByScore,
  topNeighbors,
  type GraphEdge,
  type GraphEval,
  type LotoGraph,
} from '@/lib/graph';
import KnowledgeGraph from '@/components/KnowledgeGraph';
import { cmpDate, todayVN } from '@/lib/stats';
import { useMasterdataLoad } from '@/lib/useMasterdataLoad';
import MasterdataPanel from '@/components/MasterdataPanel';
import type { DayResult, Mien, PrizeSet } from '@/lib/types';

const LR = 0.5; // learning rate SGD
const CHUNK_EPOCHS = 10; // số epoch mỗi nhịp setInterval -> không đơ UI
const MIN_DAYS = 20; // ngưỡng dữ liệu tối thiểu

interface Score {
  p: number; // precision@k trung bình
  r: number; // recall@k trung bình
  n: number; // số kỳ test đã đánh giá
}

interface EvalResult {
  mlp: Score;
  rand: Score;
  freq: Score;
}

type Phase = 'idle' | 'loading' | 'ready' | 'training' | 'done';

/** Chuỗi số ngẫu nhiên có độ dài digits. */
function rndStr(rng: () => number, digits: number): string {
  let s = '';
  for (let i = 0; i < digits; i++) s += Math.floor(rng() * 10);
  return s;
}

/**
 * Sinh dữ liệu demo NGẪU NHIÊN (không phải kết quả thật) để thử nghiệm lab
 * khi chưa có seed. Càng minh họa rõ: dữ liệu ngẫu nhiên thì không học được gì.
 */
function genDemoDays(n: number, m: Mien): DayResult[] {
  const rng = mulberry32(20261001);
  const spec = m === 'bac' ? MB_PRIZE_SPEC : null;
  const keys = (Object.keys(spec ?? PRIZE_COUNTS) as (keyof PrizeSet)[]).filter(
    (k) => (spec ? spec[k].count : PRIZE_COUNTS[k]) > 0,
  );
  const digitsOf = (k: keyof PrizeSet) =>
    spec ? spec[k].digits : (PRIZE_DIGITS as Record<string, number>)[k];
  const weekdays = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'];
  const d = new Date(2026, 6, 1);
  const days: DayResult[] = [];
  for (let i = 0; i < n; i++) {
    const prizes = {} as PrizeSet;
    for (const key of keys) {
      const arr: string[] = [];
      const specEntry = spec ? spec[key] : null;
      const count = specEntry ? specEntry.count : PRIZE_COUNTS[key];
      for (let c = 0; c < count; c++) arr.push(rndStr(rng, digitsOf(key)));
      (prizes as unknown as Record<string, string[]>)[key] = arr;
    }
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    days.push({
      date: `${dd}-${mm}-${d.getFullYear()}`,
      weekday: weekdays[d.getDay()],
      mien: m,
      provinces: [{ province: 'Demo', code: 'DEMO', prizes }],
    });
    d.setDate(d.getDate() + 1);
  }
  return days;
}

/** Chọn k số phân biệt ngẫu nhiên (baseline ngẫu nhiên, seed cố định). */
function randomK(rng: () => number, k: number): number[] {
  const pool: number[] = Array.from({ length: 100 }, (_, i) => i);
  const out: number[] = [];
  for (let i = 0; i < k && pool.length > 0; i++) {
    const idx = Math.floor(rng() * pool.length);
    const v = pool.splice(idx, 1)[0];
    out.push(v);
  }
  return out;
}

const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;

/** Đường cong loss vẽ bằng SVG đơn giản. */
function LossCurve({ losses }: { losses: number[] }) {
  if (losses.length < 2) return null;
  const W = 320;
  const H = 110;
  const P = 8;
  const max = Math.max(...losses);
  const min = Math.min(...losses);
  const span = max - min || 1;
  const step = (W - P * 2) / (losses.length - 1);
  const pts = losses
    .map((l, i) => {
      const x = P + i * step;
      const y = H - P - ((l - min) / span) * (H - P * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 130 }}>
      <polyline points={pts} fill="none" stroke="#fbbf24" strokeWidth={2} />
    </svg>
  );
}

export default function LabPage() {
  const [lookback, setLookback] = useState(5);
  const [hidden, setHidden] = useState(32);
  const [epochs, setEpochs] = useState(200);
  const [k, setK] = useState(10);
  const LAB_MIEN_KEY = 'lab-mien-v1';
  const [mien, setMien] = useState<Mien>(() => {
    try {
      return localStorage.getItem(LAB_MIEN_KEY) === 'bac' ? 'bac' : 'nam';
    } catch {
      return 'nam';
    }
  });
  const [days, setDays] = useState<DayResult[] | null>(null);
  const [isDemo, setIsDemo] = useState(false);
  const [liveCount, setLiveCount] = useState(0);
  const [seedCount, setSeedCount] = useState(0);
  const {
    loading: masterLoading,
    progress: masterProg,
    error: masterError,
    data: master,
    load: loadMaster,
  } = useMasterdataLoad();
  const [phase, setPhase] = useState<Phase>('idle');
  const [prog, setProg] = useState({ epoch: 0, total: 0, loss: 0 });
  const [losses, setLosses] = useState<number[]>([]);
  const [results, setResults] = useState<EvalResult | null>(null);
  const [counts, setCounts] = useState({ train: 0, test: 0 });
  const [err, setErr] = useState('');
  // Đồ thị tri thức
  const [graphView, setGraphView] = useState<{
    graph: LotoGraph;
    scores: number[];
    edges: GraphEdge[];
  } | null>(null);
  const [selNode, setSelNode] = useState<number | null>(null);
  const [graphEval, setGraphEval] = useState<GraphEval | null>(null);
  const [graphBusy, setGraphBusy] = useState(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Mô phỏng Monte Carlo (mục 6)
  const [simMode, setSimMode] = useState<SimMode>('null');
  const [simTrials, setSimTrials] = useState(100);
  const [simDays, setSimDays] = useState(90);
  const [simPerDay, setSimPerDay] = useState(30);
  const [simK, setSimK] = useState(10);
  const [simLookback, setSimLookback] = useState(5);
  const [simHot, setSimHot] = useState('7, 42');
  const [simBoost, setSimBoost] = useState(3);
  const [simMlpTrials, setSimMlpTrials] = useState(3);
  const [simMlpEpochs, setSimMlpEpochs] = useState(100);
  const [simPhase, setSimPhase] = useState<'idle' | 'running' | 'done'>('idle');
  const [simProg, setSimProg] = useState({ done: 0, total: 0 });
  const [simResult, setSimResult] = useState<MonteCarloResult | null>(null);
  const [simErr, setSimErr] = useState('');
  const simTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Đa biến & Ensemble (mục 7)
  const [multiBusy, setMultiBusy] = useState(false);
  const [multiErr, setMultiErr] = useState('');
  const [pcaView, setPcaView] = useState<{
    explained: number[];
    cumulative: number[];
    pts: { x: number; y: number }[];
  } | null>(null);
  const [kmView, setKmView] = useState<{
    assignments: number[];
    sizes: number[];
  } | null>(null);
  const [efaView, setEfaView] = useState<{ loadings: number[][] } | null>(null);
  const [ldaNum, setLdaNum] = useState('42');
  const [ldaBusy, setLdaBusy] = useState(false);
  const [ldaErr, setLdaErr] = useState('');
  const [ldaResult, setLdaResult] = useState<LDAResult | null>(null);
  const [ensBusy, setEnsBusy] = useState(false);
  const [ensProg, setEnsProg] = useState('');
  const [ensErr, setEnsErr] = useState('');
  const [ensResult, setEnsResult] = useState<{
    single: number;
    bag: number;
    sub: number;
    soft: number;
    hard: number;
    blend: number;
    gb: number;
    freq: number;
    rand: number;
    n: number;
    weights: number[];
  } | null>(null);

  // Dọn interval khi unmount -> không rò rỉ timer
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      if (simTimerRef.current) clearInterval(simTimerRef.current);
    };
  }, []);

  /** Tải 90 ngày gần nhất QUA MASTERDATA (đúng miền): chỉ tải ngày thiếu, ghi bổ sung không trùng. */
  const loadDaysFor = async (m: Mien) => {
    setPhase('loading');
    setErr('');
    setResults(null);
    setIsDemo(false);
    setGraphView(null);
    setGraphEval(null);
    setSelNode(null);
    const st = await loadMaster(90, todayVN(), m);
    if (!st) {
      setErr(masterError || 'Không tải được dữ liệu. Hãy kiểm tra lại rồi thử lại.');
      setPhase('idle');
      return;
    }
    setDays(st.days);
    setLiveCount(st.live);
    setSeedCount(st.seed);
    setPhase('ready');
  };

  const loadDays = () => loadDaysFor(mien);

  /** Đổi miền: reset lab rồi tải dữ liệu miền mới. */
  const switchMien = (m: Mien) => {
    if (m === mien || masterLoading || phase === 'training') return;
    setMien(m);
    try {
      localStorage.setItem(LAB_MIEN_KEY, m);
    } catch {
      /* bỏ qua */
    }
    setDays(null);
    setPhase('idle');
    setResults(null);
    setGraphView(null);
    setGraphEval(null);
    setSelNode(null);
    setLosses([]);
    setErr('');
    loadDaysFor(m);
  };

  const useDemo = () => {
    setDays(genDemoDays(90, mien));
    setIsDemo(true);
    setErr('');
    setResults(null);
    setGraphView(null);
    setGraphEval(null);
    setSelNode(null);
    setPhase('ready');
  };

  const notEnoughData = days !== null && days.length < MIN_DAYS;
  const canTrain = phase === 'ready' && !notEnoughData;

  const train = () => {
    if (!days || days.length < MIN_DAYS) return;
    const ds = buildDataset(days, lookback);
    if (ds.X.length < 10) {
      setErr(`Không đủ mẫu huấn luyện (chỉ tạo được ${ds.X.length} mẫu). Hãy giảm lookback hoặc thêm dữ liệu.`);
      return;
    }
    const { Xtr, Ytr, Xte, Yte } = splitChrono(ds.X, ds.Y, 0.3);
    setCounts({ train: Xtr.length, test: Xte.length });
    setErr('');
    setResults(null);

    const mlp = new MLP([100, hidden, 100], 42);
    const lossHist: number[] = [];
    let epoch = 0;
    setPhase('training');
    setProg({ epoch: 0, total: epochs, loss: 0 });

    // Huấn luyện theo từng chunk nhỏ -> UI không bị đơ
    timerRef.current = setInterval(() => {
      const step = Math.min(CHUNK_EPOCHS, epochs - epoch);
      mlp.fit(Xtr, Ytr, step, LR, (_e, loss) => {
        lossHist.push(loss);
      });
      epoch += step;
      setProg({ epoch, total: epochs, loss: lossHist[lossHist.length - 1] ?? 0 });
      setLosses(lossHist.slice());
      if (epoch >= epochs) {
        if (timerRef.current) clearInterval(timerRef.current);
        timerRef.current = null;
        evaluate(mlp, Xtr, Xte, Yte);
      }
    }, 0);
  };

  /** Đánh giá trên tập test: MLP vs baseline ngẫu nhiên vs baseline tần suất. */
  const evaluate = (mlp: MLP, Xtr: number[][], Xte: number[][], Yte: number[][]) => {
    // Baseline tần suất: k số hay về nhất trong phần train
    const colSum = new Array(100).fill(0);
    for (const row of Xtr) for (let j = 0; j < 100; j++) colSum[j] += row[j];
    const freqTop = topK(colSum, k);
    const rng = mulberry32(7); // seed cố định -> baseline ngẫu nhiên tái lập được

    const score = (predFn: (x: number[]) => number[]): Score => {
      let pSum = 0;
      let rSum = 0;
      let n = 0;
      for (let i = 0; i < Xte.length; i++) {
        const pred = new Set(predFn(Xte[i]));
        const truth: number[] = [];
        for (let j = 0; j < 100; j++) if (Yte[i][j] === 1) truth.push(j);
        if (truth.length === 0) continue;
        let hit = 0;
        for (const t of truth) if (pred.has(t)) hit++;
        pSum += hit / k;
        rSum += hit / truth.length;
        n++;
      }
      return { p: n > 0 ? pSum / n : 0, r: n > 0 ? rSum / n : 0, n };
    };

    setResults({
      mlp: score((x) => topK(mlp.forward(x), k)),
      rand: score(() => randomK(rng, k)),
      freq: score(() => freqTop),
    });
    setPhase('done');
  };

  /**
   * Xây dựng đồ thị tri thức từ toàn bộ ngày đã tải (mô tả, không dự báo)
   * và đánh giá mô hình PageRank đúng kỷ luật thời gian (đồ thị chỉ thấy
   * ngày train). Chạy nhanh, không cần chunk như MLP.
   */
  const buildGraph = () => {
    if (!days || days.length < MIN_DAYS) return;
    setGraphBusy(true);
    // setTimeout để UI kịp hiện trạng thái busy trước khi tính toán nặng
    setTimeout(() => {
      try {
        const sorted = days.slice().sort((a, b) => cmpDate(a.date, b.date));
        const graph = buildCooccurrenceGraph(sorted);
        const scores = pageRank(graph);
        setGraphView({ graph, scores, edges: topEdges(graph, 220) });
        setSelNode(null);
        setGraphEval(evaluateGraph(sorted, lookback, k));
        setErr('');
      } catch (e) {
        setErr(e instanceof Error ? e.message : 'Không xây được đồ thị.');
      } finally {
        setGraphBusy(false);
      }
    }, 30);
  };

  /**
   * Chạy mô phỏng Monte Carlo theo từng nhịp (không đơ UI): mỗi nhịp chạy
   * 5 trial; các trial MLP đầu tiên chậm hơn (huấn luyện mạng) nên nhịp đó
   * sẽ lâu hơn một chút nhưng trình duyệt vẫn phản hồi giữa các nhịp.
   */
  const runSim = () => {
    const hot = simHot
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !Number.isNaN(n) && n >= 0 && n < 100);
    if (simMode === 'planted' && hot.length === 0) {
      setSimErr('Chế độ tín hiệu cấy cần ít nhất một số hot, ví dụ "7, 42".');
      return;
    }
    const cfg: SimConfig = {
      days: simDays,
      perDay: simPerDay,
      k: simK,
      lookback: simLookback,
      trials: simTrials,
      seed: 20261022,
      mlpTrials: simMlpTrials,
      mlpEpochs: simMlpEpochs,
      mlpHidden: 32,
      hot,
      boost: simBoost,
    };
    const runner = createMonteCarloRunner(cfg, simMode);
    setSimErr('');
    setSimResult(null);
    setSimPhase('running');
    setSimProg({ done: 0, total: runner.total });
    if (simTimerRef.current) clearInterval(simTimerRef.current);
    simTimerRef.current = setInterval(() => {
      for (let i = 0; i < 5 && !runner.finished(); i++) runner.step();
      setSimProg({ done: runner.done, total: runner.total });
      if (runner.finished()) {
        if (simTimerRef.current) clearInterval(simTimerRef.current);
        simTimerRef.current = null;
        setSimResult(runner.result());
        setSimPhase('done');
      }
    }, 0);
  };

  const stopSim = () => {
    if (simTimerRef.current) clearInterval(simTimerRef.current);
    simTimerRef.current = null;
    setSimPhase('idle');
  };

  /**
   * Chạy phân tích đa biến (mục 7a–7c) trên dữ liệu đã tải: PCA trên feature
   * tần suất, k-means trên hồ sơ đồng xuất hiện của 100 số, EFA 2 nhân tố.
   * Toàn bộ là mô tả/khám phá — không dùng để dự báo.
   */
  const runMulti = () => {
    if (!days || days.length < MIN_DAYS) {
      setMultiErr('Cần tải dữ liệu trước (mục 1, ít nhất 20 ngày).');
      return;
    }
    setMultiBusy(true);
    setMultiErr('');
    setTimeout(() => {
      try {
        const ds = buildDataset(days, lookback);
        if (ds.X.length < 10) throw new Error(`Không đủ mẫu (chỉ tạo được ${ds.X.length} mẫu).`);
        const pc = pca(ds.X, 5);
        setPcaView({
          explained: pc.explained,
          cumulative: pc.cumulative,
          pts: pc.scores.map((row) => ({ x: row[0], y: row[1] ?? 0 })),
        });
        // Hồ sơ đồng xuất hiện của mỗi số: hàng ma trận kề, chuẩn hóa theo tổng
        const sorted = days.slice().sort((a, b) => cmpDate(a.date, b.date));
        const g = buildCooccurrenceGraph(sorted);
        const profiles: number[][] = [];
        for (let i = 0; i < 100; i++) {
          const row = new Array<number>(100).fill(0);
          g.adj.get(i)?.forEach((w, j) => {
            row[j] = w;
          });
          const s = row.reduce((a, b) => a + b, 0) || 1;
          profiles.push(row.map((v) => v / s));
        }
        const km = kmeans(profiles, 5, 42);
        setKmView({ assignments: km.assignments, sizes: km.sizes });
        const ef = efa(ds.X, 2);
        setEfaView({ loadings: ef.loadings });
      } catch (e) {
        setMultiErr(e instanceof Error ? e.message : 'Lỗi phân tích đa biến.');
      } finally {
        setMultiBusy(false);
      }
    }, 30);
  };

  /** LDA nhị phân: số đã chọn có xuất hiện vào kỳ tiếp theo không? */
  const runLda = () => {
    if (!days || days.length < MIN_DAYS) {
      setLdaErr('Cần tải dữ liệu trước (mục 1, ít nhất 20 ngày).');
      return;
    }
    const num = parseInt(ldaNum, 10);
    if (Number.isNaN(num) || num < 0 || num > 99) {
      setLdaErr('Nhập một số từ 00 đến 99.');
      return;
    }
    setLdaBusy(true);
    setLdaErr('');
    setTimeout(() => {
      try {
        const sorted = days.slice().sort((a, b) => cmpDate(a.date, b.date));
        const lotos = sorted.map(lotoOfDay);
        const ds = buildDataset(days, lookback);
        const y = ds.X.map((_, i) => (lotos[lookback + i].includes(num) ? 1 : 0));
        const nTest = Math.max(1, Math.floor(ds.X.length * 0.3));
        const nTrain = ds.X.length - nTest;
        setLdaResult(
          trainLDA(
            ds.X.slice(0, nTrain),
            y.slice(0, nTrain),
            ds.X.slice(nTrain),
            y.slice(nTrain),
          ),
        );
      } catch (e) {
        setLdaErr(e instanceof Error ? e.message : 'Lỗi chạy LDA.');
      } finally {
        setLdaBusy(false);
      }
    }, 30);
  };

  /**
   * Chạy ensemble (mục 7e) theo từng bước (mỗi bước một learner, UI cập nhật
   * tiến độ giữa các bước): MLP đơn → Bagging → Subspaces → Gradient boosting
   * → Blending (học trọng số trên hold-out trong train). Soft/Hard vote tính
   * ngay từ MLP đơn + tần suất. Epoch cố định 100 để giới hạn thời gian chạy.
   */
  const runEnsemble = () => {
    if (!days || days.length < MIN_DAYS) {
      setEnsErr('Cần tải dữ liệu trước (mục 1, ít nhất 20 ngày).');
      return;
    }
    const ds = buildDataset(days, lookback);
    if (ds.X.length < 10) {
      setEnsErr(`Không đủ mẫu huấn luyện (chỉ tạo được ${ds.X.length} mẫu).`);
      return;
    }
    const { Xtr, Ytr, Xte, Yte } = splitChrono(ds.X, ds.Y, 0.3);
    setEnsBusy(true);
    setEnsErr('');
    setEnsResult(null);
    const EPOCHS = 100;
    const LEARNERS = 3;
    const colSum = new Array<number>(100).fill(0);
    for (const row of Xtr) for (let j = 0; j < 100; j++) colSum[j] += row[j];
    const freqFn: ScoreFn = () => colSum;
    const freqP = evalScoreFn(freqFn, Xte, Yte, k);
    const rng = mulberry32(7);
    const randP = evalScoreFn(() => randomK(rng, k), Xte, Yte, k);
    let singleFn: ScoreFn | null = null;
    let bagFn: ScoreFn | null = null;
    let subFn: ScoreFn | null = null;
    let gbFn: ScoreFn | null = null;
    let blendFn: ScoreFn | null = null;
    let blendW: number[] = [];
    const steps: { label: string; run: () => void }[] = [
      {
        label: 'MLP đơn',
        run: () => {
          const m = new MLP([100, hidden, 100], 42);
          m.fit(Xtr, Ytr, EPOCHS, LR);
          singleFn = (x: number[]) => m.forward(x);
        },
      },
      {
        label: 'Bagging',
        run: () => {
          bagFn = trainBagging(Xtr, Ytr, { learners: LEARNERS, hidden, epochs: EPOCHS, lr: LR, seed: 101 });
        },
      },
      {
        label: 'Random subspaces',
        run: () => {
          subFn = trainSubspaces(Xtr, Ytr, { learners: LEARNERS, hidden, epochs: EPOCHS, lr: LR, seed: 102, frac: 0.5 });
        },
      },
      {
        label: 'Gradient boosting',
        run: () => {
          gbFn = trainGradBoost(Xtr, Ytr, { learners: LEARNERS, hidden, epochs: EPOCHS, lr: LR, seed: 103, learnRate: 0.3 });
        },
      },
      {
        label: 'Blending',
        run: () => {
          const nBl = Math.max(1, Math.floor(Xtr.length * 0.3));
          const Xsub = Xtr.slice(0, Xtr.length - nBl);
          const Ysub = Ytr.slice(0, Ytr.length - nBl);
          const Xbl = Xtr.slice(Xtr.length - nBl);
          const Ybl = Ytr.slice(Ytr.length - nBl);
          const m2 = new MLP([100, hidden, 100], 43);
          m2.fit(Xsub, Ysub, EPOCHS, LR);
          const colSub = new Array<number>(100).fill(0);
          for (const row of Xsub) for (let j = 0; j < 100; j++) colSub[j] += row[j];
          const freqSubFn: ScoreFn = () => colSub;
          const mlpSubFn: ScoreFn = (x: number[]) => m2.forward(x);
          blendW = blendWeights([mlpSubFn, freqSubFn], Xbl, Ybl, k);
          blendFn = weightedVote([mlpSubFn, freqSubFn], blendW);
        },
      },
    ];
    let si = 0;
    const next = () => {
      if (si >= steps.length) {
        const soft = softVote([singleFn as ScoreFn, freqFn]);
        const hard = hardVote([singleFn as ScoreFn, freqFn], k);
        setEnsResult({
          single: evalScoreFn(singleFn as ScoreFn, Xte, Yte, k),
          bag: evalScoreFn(bagFn as ScoreFn, Xte, Yte, k),
          sub: evalScoreFn(subFn as ScoreFn, Xte, Yte, k),
          soft: evalScoreFn(soft, Xte, Yte, k),
          hard: evalScoreFn(hard, Xte, Yte, k),
          blend: evalScoreFn(blendFn as ScoreFn, Xte, Yte, k),
          gb: evalScoreFn(gbFn as ScoreFn, Xte, Yte, k),
          freq: freqP,
          rand: randP,
          n: Yte.length,
          weights: blendW,
        });
        setEnsBusy(false);
        setEnsProg('');
        return;
      }
      setEnsProg(`Đang huấn luyện: ${steps[si].label} (${si + 1}/${steps.length})...`);
      setTimeout(() => {
        steps[si].run();
        si++;
        next();
      }, 30);
    };
    setTimeout(next, 30);
  };

  /** Chi tiết node đang chọn: hạng PageRank, tần suất, gan, số hay về cùng. */
  const nodeDetail = useMemo(() => {
    if (selNode === null || !graphView || !days) return null;
    const { graph, scores } = graphView;
    const sorted = days.slice().sort((a, b) => cmpDate(a.date, b.date));
    const rank = topKByScore(scores, 100).indexOf(selNode) + 1;
    return {
      label: String(selNode).padStart(2, '0'),
      rank,
      score: scores[selNode],
      freq: graph.freq[selNode],
      gap: gapDaysOf(sorted, selNode),
      neighbors: topNeighbors(graph, selNode, 6),
    };
  }, [selNode, graphView, days]);

  const showHonestNote =
    results !== null && results.mlp.p <= results.freq.p + 1e-9;

  const graphBeatsFreq =
    graphEval !== null && graphEval.graph.p > graphEval.freq.p + 1e-9;

  /** Chênh lệch trung bình tần suất − ngẫu nhiên trong mô phỏng (điểm phần trăm). */
  const simGapPct = simResult ? (simResult.freq.mean - simResult.rand.mean) * 100 : 0;
  const simGapSdPct = simResult ? simResult.freq.sd * 100 : 0;

  /** Màu gradient theo thứ tự thời gian cho scatter PCA (sớm = teal, muộn = tím). */
  const scatterColor = (t: number): string => {
    const c1 = [45, 212, 191];
    const c2 = [167, 139, 250];
    const c = c1.map((v, i) => Math.round(v + (c2[i] - v) * t));
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  };

  return (
    <div>
      <h1>Lab thực hành mạng nơ-ron</h1>

      <div className="note">
        <b>Lab thực hành kỹ thuật mạng nơ-ron.</b> Xổ số là các kỳ quay ngẫu nhiên
        độc lập — <b>KHÔNG có mô hình nào dự đoán được kết quả</b>. Lab này để học
        cách xây MLP từ đầu, chia train/test theo thời gian và <b>SO SÁNH VỚI
        BASELINE</b>, đúng nguyên tắc đánh giá trong học máy.
      </div>

      <div className="card">
        <h3>1. Dữ liệu</h3>
        <div className="row">
          <div className="field">
            <label>Miền</label>
            <div style={{ display: 'flex', gap: 8 }}>
              {(['nam', 'bac'] as Mien[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  className={mien === m ? '' : 'ghost'}
                  onClick={() => switchMien(m)}
                  disabled={masterLoading || phase === 'training'}
                >
                  {m === 'nam' ? 'Miền Nam' : 'Miền Bắc'}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <button className="ghost" onClick={loadDays} disabled={masterLoading || phase === 'training'}>
            {masterLoading
              ? `${masterProg.phase || 'Đang tải'}${masterProg.total > 0 ? ` ${masterProg.done}/${masterProg.total}` : ''}...`
              : 'Tải dữ liệu thật'}
          </button>
          {days && !isDemo && (
            <span className="muted">
              Đã có <b>{days.length}</b> ngày ({mien === 'nam' ? 'Miền Nam' : 'Miền Bắc'}){' '}
              <span className={seedCount === 0 ? 'pill good' : 'pill warn'}>
                {seedCount === 0
                  ? `${liveCount} ngày trực tiếp Minh Ngọc`
                  : `${liveCount} trực tiếp • ${seedCount} mẫu`}
              </span>
            </span>
          )}
          {days && isDemo && (
            <span className="muted">
              Đã có <b>{days.length}</b> ngày <span className="pill warn">dữ liệu demo ngẫu nhiên</span>
            </span>
          )}
        </div>
        {masterLoading && (
          <div className="progress" style={{ marginTop: 8 }}>
            <div
              style={{
                width: `${masterProg.total > 0 ? (masterProg.done / masterProg.total) * 100 : 0}%`,
              }}
            />
          </div>
        )}
        {notEnoughData && (
          <div className="note" style={{ marginTop: 12 }}>
            Dữ liệu chưa đủ để thực hành (cần ít nhất {MIN_DAYS} ngày, hiện có{' '}
            {days!.length} ngày). Hãy chạy seed thêm dữ liệu, hoặc dùng dữ liệu
            demo ngẫu nhiên để thử nghiệm kỹ thuật:
            <div style={{ marginTop: 8 }}>
              <button className="ghost" onClick={useDemo}>
                Dùng dữ liệu demo (ngẫu nhiên)
              </button>
            </div>
          </div>
        )}
        {err && <p style={{ color: '#f87171' }}>{err}</p>}
      </div>

      {master && !isDemo && (
        <MasterdataPanel rows={master.rows} summary={master.summary} />
      )}

      <div className="card">
        <h3>2. Cấu hình mô hình</h3>
        <div className="row">
          <div className="field">
            <label>Lookback (số kỳ quá khứ)</label>
            <select value={lookback} onChange={(e) => setLookback(Number(e.target.value))} disabled={phase === 'training'}>
              <option value={3}>3</option>
              <option value={5}>5</option>
              <option value={10}>10</option>
            </select>
          </div>
          <div className="field">
            <label>Số nơ-ron tầng ẩn</label>
            <select value={hidden} onChange={(e) => setHidden(Number(e.target.value))} disabled={phase === 'training'}>
              <option value={16}>16</option>
              <option value={32}>32</option>
              <option value={64}>64</option>
            </select>
          </div>
          <div className="field">
            <label>Số epoch</label>
            <select value={epochs} onChange={(e) => setEpochs(Number(e.target.value))} disabled={phase === 'training'}>
              <option value={50}>50</option>
              <option value={200}>200</option>
              <option value={500}>500</option>
            </select>
          </div>
          <div className="field">
            <label>k (số dự đoán mỗi kỳ)</label>
            <select value={k} onChange={(e) => setK(Number(e.target.value))} disabled={phase === 'training'}>
              <option value={5}>5</option>
              <option value={10}>10</option>
              <option value={15}>15</option>
            </select>
          </div>
        </div>
        <p className="muted" style={{ fontSize: 13 }}>
          Kiến trúc: MLP 100 → {hidden} → 100 (sigmoid, khởi tạo Xavier, BCE loss, SGD).
          Chia train/test theo thời gian: 70% quá khứ / 30% tương lai.
        </p>
        <button onClick={train} disabled={!canTrain}>
          {phase === 'training' ? 'Đang huấn luyện...' : 'Huấn luyện'}
        </button>
      </div>

      {phase === 'training' && (
        <div className="card">
          <h3>3. Huấn luyện</h3>
          <p className="muted">
            Epoch {prog.epoch}/{prog.total} — loss: {prog.loss.toFixed(4)}
          </p>
          <div className="progress">
            <div style={{ width: `${prog.total > 0 ? (prog.epoch / prog.total) * 100 : 0}%` }} />
          </div>
          <h3>Đường cong loss</h3>
          <LossCurve losses={losses} />
        </div>
      )}

      {phase === 'done' && results && (
        <div className="card">
          <h3>4. Đánh giá trên tập test ({counts.test} kỳ, train {counts.train} kỳ)</h3>
          <table className="grid">
            <thead>
              <tr>
                <th>Mô hình</th>
                <th>Precision@{k}</th>
                <th>Recall@{k}</th>
                <th>Số kỳ test</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><b>MLP (mạng nơ-ron)</b></td>
                <td className="num">{pct(results.mlp.p)}</td>
                <td className="num">{pct(results.mlp.r)}</td>
                <td className="num">{results.mlp.n}</td>
              </tr>
              <tr>
                <td>Baseline tần suất (k số hay về nhất ở train)</td>
                <td className="num">{pct(results.freq.p)}</td>
                <td className="num">{pct(results.freq.r)}</td>
                <td className="num">{results.freq.n}</td>
              </tr>
              <tr>
                <td>Baseline ngẫu nhiên</td>
                <td className="num">{pct(results.rand.p)}</td>
                <td className="num">{pct(results.rand.r)}</td>
                <td className="num">{results.rand.n}</td>
              </tr>
            </tbody>
          </table>
          <p className="muted" style={{ fontSize: 13 }}>
            precision@{k} = số trúng / {k}; recall@{k} = số trúng / số lô tô thật của kỳ.
            Mô hình tốt phải vượt <b>cả hai</b> baseline trên tập test.
          </p>
          {showHonestNote && (
            <div className="note">
              <b>Kết luận:</b> mô hình MLP không vượt được baseline tần suất —{' '}
              <b>đúng như kỳ vọng lý thuyết</b>. Các kỳ quay là độc lập ngẫu nhiên,
              quá khứ không chứa tín hiệu nào để dự đoán tương lai. Giá trị của lab
              này là thực hành kỹ thuật (xây MLP, chia train/test, so sánh baseline),
              không phải để tìm cách dự đoán xổ số.
            </div>
          )}
          {!showHonestNote && (
            <div className="note">
              MLP lần này vượt baseline tần suất trên tập test — hãy thận trọng: với
              dữ liệu ngẫu nhiên độc lập, chênh lệch nhỏ thường chỉ là dao động ngẫu
              nhiên của mẫu test nhỏ. Thử tăng dữ liệu hoặc chạy lại nhiều lần để
              kiểm chứng.
            </div>
          )}
        </div>
      )}

      {phase === 'ready' || phase === 'done' ? (
        <div className="card">
          <h3>5. Đồ thị tri thức số lô tô (Knowledge Graph)</h3>
          <p className="muted" style={{ fontSize: 13 }}>
            Mỗi số 00–99 là một <b>node</b>; hai số cùng xuất hiện trong một ngày
            tạo một <b>cạnh</b> (càng nhiều ngày cùng về, cạnh càng đậm). Thuật toán{' '}
            <b>PageRank viết tay</b> xếp hạng độ "trung tâm" của từng số trong mạng
            quan hệ này — một cách xếp hạng bằng đồ thị, khác với MLP và tần suất thô.
            Đánh giá đúng kỷ luật thời gian: đồ thị chỉ được xây trên ngày train,
            chấm trên cùng tập ngày test với các baseline.
          </p>
          <div className="row">
            <button onClick={buildGraph} disabled={graphBusy || !days || days.length < MIN_DAYS}>
              {graphBusy ? 'Đang xây đồ thị...' : graphView ? 'Xây lại đồ thị' : 'Xây dựng đồ thị & đánh giá'}
            </button>
            {graphView && (
              <span className="muted">
                Đồ thị: <b>100</b> node • <b>{graphView.edges.length}</b> cạnh tiêu biểu •{' '}
                <b>{graphView.graph.days}</b> ngày
              </span>
            )}
          </div>

          {graphView && (
            <div style={{ marginTop: 12 }}>
              <div className="grid2">
                <KnowledgeGraph
                  scores={graphView.scores}
                  edges={graphView.edges}
                  selected={selNode}
                  onSelect={(n) => setSelNode((cur) => (cur === n ? null : n))}
                />
                <div>
                  {nodeDetail ? (
                    <div>
                      <h4 style={{ marginTop: 0 }}>
                        Phân tích số <span className="num" style={{ fontSize: 20 }}>{nodeDetail.label}</span>
                      </h4>
                      <table className="grid">
                        <tbody>
                          <tr><td>Hạng PageRank</td><td className="num"><b>{nodeDetail.rank}/100</b></td></tr>
                          <tr><td>Điểm PageRank</td><td className="num">{nodeDetail.score.toFixed(5)}</td></tr>
                          <tr><td>Số ngày xuất hiện</td><td className="num">{nodeDetail.freq}</td></tr>
                          <tr><td>Số ngày vắng mặt (gan)</td><td className="num">{nodeDetail.gap ?? '—'}</td></tr>
                        </tbody>
                      </table>
                      <h4>Hay về cùng với</h4>
                      {nodeDetail.neighbors.length === 0 ? (
                        <p className="muted">Số này chưa từng xuất hiện trong dữ liệu.</p>
                      ) : (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                          {nodeDetail.neighbors.map(({ num, weight }) => (
                            <span
                              key={num}
                              className="num"
                              title={`${weight} ngày về cùng`}
                              onClick={() => setSelNode(num)}
                              style={{
                                border: '1px solid var(--border)',
                                borderRadius: 8,
                                padding: '6px 10px',
                                cursor: 'pointer',
                                fontWeight: 700,
                              }}
                            >
                              {String(num).padStart(2, '0')}
                              <span className="muted" style={{ fontWeight: 400 }}> ×{weight}</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="muted">Nhấp vào một node trên đồ thị để xem phân tích chi tiết số đó.</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {graphEval && (
            <div style={{ marginTop: 16 }}>
              <h4>
                Đánh giá mô hình đồ thị ({graphEval.testDays} kỳ test, train {graphEval.trainDays} ngày)
              </h4>
              <table className="grid">
                <thead>
                  <tr>
                    <th>Mô hình</th>
                    <th>Precision@{k}</th>
                    <th>Recall@{k}</th>
                    <th>Số kỳ test</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td><b>Đồ thị tri thức (PageRank)</b></td>
                    <td className="num">{pct(graphEval.graph.p)}</td>
                    <td className="num">{pct(graphEval.graph.r)}</td>
                    <td className="num">{graphEval.graph.n}</td>
                  </tr>
                  <tr>
                    <td>Baseline tần suất (k số hay về nhất ở train)</td>
                    <td className="num">{pct(graphEval.freq.p)}</td>
                    <td className="num">{pct(graphEval.freq.r)}</td>
                    <td className="num">{graphEval.freq.n}</td>
                  </tr>
                  <tr>
                    <td>Baseline ngẫu nhiên (kỳ vọng lý thuyết)</td>
                    <td className="num">{pct(graphEval.randPrecision)}</td>
                    <td className="num">—</td>
                    <td className="num">{graphEval.graph.n}</td>
                  </tr>
                </tbody>
              </table>
              {graphBeatsFreq ? (
                <div className="note">
                  PageRank lần này vượt baseline tần suất trên tập test — hãy thận trọng:
                  với dữ liệu ngẫu nhiên độc lập, chênh lệch nhỏ thường chỉ là dao động
                  ngẫu nhiên của mẫu test nhỏ. Đồ thị vẫn <b>không dự đoán được</b> các
                  kỳ quay tương lai.
                </div>
              ) : (
                <div className="note">
                  <b>Kết luận:</b> mô hình đồ thị không vượt được baseline tần suất —{' '}
                  <b>đúng như kỳ vọng lý thuyết</b>. Quan hệ "hay về cùng nhau" trong quá
                  khứ không chứa tín hiệu dự báo tương lai vì các kỳ quay độc lập ngẫu
                  nhiên. Giá trị của mô hình này là <b>khám phá &amp; trực quan hóa</b>{' '}
                  cấu trúc đồng xuất hiện (node trung tâm, cụm số hay đi cùng nhau),
                  không phải để dự đoán.
                </div>
              )}
            </div>
          )}
        </div>
      ) : null}

      <div className="card">
        <h3>6. Mô phỏng Monte Carlo — kiểm định pipeline đánh giá</h3>
        <p className="muted" style={{ fontSize: 13 }}>
          Đấu nối kỷ luật eval từ tri thức LLM (kim chỉ nam 16/10): trước khi
          tin điểm số trên dữ liệu thật, hãy kiểm định pipeline trên dữ liệu
          mô phỏng có <b>ground truth đã biết</b> — ngẫu nhiên thuần (không tín
          hiệu) và tín hiệu cấy (tín hiệu đã biết). Mọi trial tái lập được từ
          seed cố định, đánh giá đúng kỷ luật thời gian (train quá khứ / test
          tương lai). Lưu ý: phần chuyển sang được là kỷ luật eval, không phải
          decoding — MLP không có temperature/top_p.
        </p>
        <div className="row">
          <div className="field">
            <label>Chế độ mô phỏng</label>
            <select value={simMode} onChange={(e) => setSimMode(e.target.value as SimMode)} disabled={simPhase === 'running'}>
              <option value="null">Ngẫu nhiên thuần (không tín hiệu)</option>
              <option value="planted">Tín hiệu cấy (hot numbers)</option>
            </select>
          </div>
          <div className="field">
            <label>Số trial</label>
            <select value={simTrials} onChange={(e) => setSimTrials(Number(e.target.value))} disabled={simPhase === 'running'}>
              <option value={20}>20</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
              <option value={200}>200</option>
            </select>
          </div>
          <div className="field">
            <label>Số ngày / lịch sử</label>
            <select value={simDays} onChange={(e) => setSimDays(Number(e.target.value))} disabled={simPhase === 'running'}>
              <option value={60}>60</option>
              <option value={90}>90</option>
            </select>
          </div>
          <div className="field">
            <label>Số lô tô / ngày</label>
            <select value={simPerDay} onChange={(e) => setSimPerDay(Number(e.target.value))} disabled={simPhase === 'running'}>
              <option value={25}>25</option>
              <option value={30}>30</option>
              <option value={35}>35</option>
            </select>
          </div>
          <div className="field">
            <label>k (số dự đoán mỗi kỳ)</label>
            <select value={simK} onChange={(e) => setSimK(Number(e.target.value))} disabled={simPhase === 'running'}>
              <option value={5}>5</option>
              <option value={10}>10</option>
              <option value={15}>15</option>
            </select>
          </div>
          <div className="field">
            <label>Lookback</label>
            <select value={simLookback} onChange={(e) => setSimLookback(Number(e.target.value))} disabled={simPhase === 'running'}>
              <option value={3}>3</option>
              <option value={5}>5</option>
              <option value={10}>10</option>
            </select>
          </div>
        </div>
        {simMode === 'planted' && (
          <div className="row" style={{ marginTop: 8 }}>
            <div className="field">
              <label>Số hot cấy (cách nhau bằng dấu phẩy)</label>
              <input value={simHot} onChange={(e) => setSimHot(e.target.value)} disabled={simPhase === 'running'} placeholder="7, 42" />
            </div>
            <div className="field">
              <label>Độ tăng trọng số (boost)</label>
              <select value={simBoost} onChange={(e) => setSimBoost(Number(e.target.value))} disabled={simPhase === 'running'}>
                <option value={2}>2×</option>
                <option value={3}>3×</option>
                <option value={5}>5×</option>
              </select>
            </div>
          </div>
        )}
        <div className="row" style={{ marginTop: 8 }}>
          <div className="field">
            <label>Số trial chạy MLP (đắt, nên ít)</label>
            <select value={simMlpTrials} onChange={(e) => setSimMlpTrials(Number(e.target.value))} disabled={simPhase === 'running'}>
              <option value={0}>0 (chỉ freq/random)</option>
              <option value={1}>1</option>
              <option value={3}>3</option>
              <option value={5}>5</option>
            </select>
          </div>
          <div className="field">
            <label>Epoch MLP / trial</label>
            <select value={simMlpEpochs} onChange={(e) => setSimMlpEpochs(Number(e.target.value))} disabled={simPhase === 'running'}>
              <option value={50}>50</option>
              <option value={100}>100</option>
              <option value={200}>200</option>
            </select>
          </div>
        </div>
        <div className="row" style={{ marginTop: 12 }}>
          <button onClick={runSim} disabled={simPhase === 'running'}>
            {simPhase === 'running' ? 'Đang mô phỏng...' : 'Chạy mô phỏng'}
          </button>
          {simPhase === 'running' && (
            <button className="ghost" onClick={stopSim}>Dừng</button>
          )}
        </div>
        {simPhase === 'running' && (
          <div style={{ marginTop: 8 }}>
            <p className="muted">Trial {simProg.done}/{simProg.total}...</p>
            <div className="progress">
              <div style={{ width: `${simProg.total > 0 ? (simProg.done / simProg.total) * 100 : 0}%` }} />
            </div>
          </div>
        )}
        {simErr && <p style={{ color: '#f87171' }}>{simErr}</p>}

        {simPhase === 'done' && simResult && (
          <div style={{ marginTop: 16 }}>
            <h4>
              Kết quả mô phỏng ({simResult.mode === 'null' ? 'ngẫu nhiên thuần' : 'tín hiệu cấy'}
              {simResult.mode === 'planted' && ` — hot: ${simResult.cfg.hot.map((n) => String(n).padStart(2, '0')).join(', ')} ×${simResult.cfg.boost}`},
              {simResult.cfg.trials} trial, {simResult.cfg.days} ngày/lịch sử)
            </h4>
            <table className="grid">
              <thead>
                <tr>
                  <th>Mô hình</th>
                  <th>Precision@{simResult.cfg.k} TB</th>
                  <th>Độ lệch chuẩn</th>
                  <th>Min–Max</th>
                  <th>% trial vượt random</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><b>Tần suất</b></td>
                  <td className="num">{pct(simResult.freq.mean)}</td>
                  <td className="num">{pct(simResult.freq.sd)}</td>
                  <td className="num">{pct(simResult.freq.min)} – {pct(simResult.freq.max)}</td>
                  <td className="num">{pct(simResult.freq.beatRandom)}</td>
                </tr>
                {simResult.mlp && (
                  <tr>
                    <td><b>MLP</b> ({simResult.mlp.n} trial)</td>
                    <td className="num">{pct(simResult.mlp.mean)}</td>
                    <td className="num">{pct(simResult.mlp.sd)}</td>
                    <td className="num">{pct(simResult.mlp.min)} – {pct(simResult.mlp.max)}</td>
                    <td className="num">{pct(simResult.mlp.beatRandom)}</td>
                  </tr>
                )}
                <tr>
                  <td>Ngẫu nhiên (baseline)</td>
                  <td className="num">{pct(simResult.rand.mean)}</td>
                  <td className="num">{pct(simResult.rand.sd)}</td>
                  <td className="num">{pct(simResult.rand.min)} – {pct(simResult.rand.max)}</td>
                  <td className="num">—</td>
                </tr>
              </tbody>
            </table>
            <p className="muted" style={{ fontSize: 13 }}>
              Kỳ vọng lý thuyết khi đoán ngẫu nhiên: {pct(simResult.theory)}.
              Chênh lệch tần suất − ngẫu nhiên: {simGapPct >= 0 ? '+' : ''}{simGapPct.toFixed(1)} điểm %,
              độ lệch chuẩn {simGapSdPct.toFixed(1)} điểm %.
            </p>
            {simResult.mode === 'null' && Math.abs(simGapPct) < simGapSdPct && (
              <div className="note">
                <b>Kết luận:</b> trên dữ liệu ngẫu nhiên thuần, tần suất ≈ ngẫu nhiên
                (chênh lệch nhỏ hơn một độ lệch chuẩn) — pipeline <b>không tự sinh
                tín hiệu giả</b>. Đây là điều kiện cần để tin điểm số trên dữ liệu
                thật: nếu pipeline "thấy" tín hiệu ở đây thì đó là lỗi, không phải
                phát hiện.
              </div>
            )}
            {simResult.mode === 'null' && Math.abs(simGapPct) >= 2 * simGapSdPct && (
              <div className="note" style={{ borderColor: '#f87171' }}>
                <b>CẢNH BÁO:</b> trên dữ liệu ngẫu nhiên thuần mà tần suất vẫn lệch
                khỏi ngẫu nhiên hơn 2 độ lệch chuẩn — pipeline có thể đang rò rỉ
                tín hiệu giả (leakage hoặc lỗi đánh giá). Cần kiểm tra lại trước
                khi tin bất kỳ điểm số nào trên dữ liệu thật.
              </div>
            )}
            {simResult.mode === 'planted' && (
              <div className="note">
                <b>Kết luận:</b> với tín hiệu cấy (hot {simResult.cfg.hot.map((n) => String(n).padStart(2, '0')).join(', ')} ×
                {simResult.cfg.boost}), tần suất vượt ngẫu nhiên {pct(simResult.freq.beatRandom)} trial,
                chênh lệch {simGapPct >= 0 ? '+' : ''}{simGapPct.toFixed(1)} điểm % — đây là{' '}
                <b>ngưỡng nhạy của pipeline</b>: tín hiệu thật yếu hơn ngưỡng này sẽ
                chìm trong nhiễu và không thể phân biệt với ngẫu nhiên.
              </div>
            )}
            <p className="muted" style={{ fontSize: 13 }}>
              Mô phỏng <b>không làm dự đoán chính xác hơn</b> — các kỳ quay thật là
              độc lập ngẫu nhiên. Giá trị của nó là hiệu chuẩn độ tin cậy: biết
              pipeline im lặng khi không có tín hiệu, và nhạy đến đâu khi có tín hiệu.
            </p>
          </div>
        )}
      </div>

      <div className="card">
        <h3>7. Đa biến &amp; Ensemble — nạp từ 16 slide kỹ thuật</h3>
        <p className="muted" style={{ fontSize: 13 }}>
          Nạp từ bộ slide "6 Multivariate Techniques" và "Ensemble" vào Lab.
          Điểm số ở đây — như mọi mô hình khác — <b>chưa hiệu chuẩn, chỉ dùng
          để xếp hạng top-k</b>, không diễn giải thành "xác suất trúng".
          PCA / K-means / EFA là <b>mô tả &amp; khám phá</b> trên dữ liệu quá
          khứ; LDA và các ensemble được <b>chấm như bộ dự báo</b> (chia
          train/test theo thời gian, so với baseline tần suất và ngẫu nhiên).
          MANOVA và CCA không có bộ dự báo riêng — đúng bản chất, chúng là
          kiểm định giả thuyết, và câu hỏi của chúng đã được trả lời bằng mục 6
          (null check) và LDA bên dưới. Random forests = bagging + subspaces
          trên cây quyết định; ở đây gốc học là MLP nên hai kỹ thuật đó đã có
          mặt, không có cây riêng.
        </p>

        <h4>7a. PCA — Many variables. Fewer dimensions.</h4>
        <p className="muted" style={{ fontSize: 13 }}>
          Nén 100 chiều tần suất thành vài thành phần chính. PC1 + PC2 giải
          thích bao nhiêu phương sai? Các ngày có tạo thành cụm theo thời gian
          không? (Chấm màu từ sớm → muộn.)
        </p>
        <div className="row">
          <button onClick={runMulti} disabled={multiBusy || !days || days.length < MIN_DAYS}>
            {multiBusy ? 'Đang phân tích...' : 'Chạy PCA + K-means + EFA'}
          </button>
          {(!days || days.length < MIN_DAYS) && (
            <span className="muted">Cần tải dữ liệu ở mục 1 trước.</span>
          )}
        </div>
        {multiErr && <p style={{ color: '#f87171' }}>{multiErr}</p>}
        {pcaView && (
          <div style={{ marginTop: 12 }}>
            <table className="grid">
              <thead>
                <tr>
                  <th>Thành phần</th>
                  <th>Phương sai giải thích (PVE)</th>
                  <th>Tích lũy</th>
                </tr>
              </thead>
              <tbody>
                {pcaView.explained.map((v, i) => (
                  <tr key={i}>
                    <td>PC{i + 1}</td>
                    <td className="num">{pct(v)}</td>
                    <td className="num">{pct(pcaView.cumulative[i])}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {(() => {
              const xs = pcaView.pts.map((p) => p.x);
              const ys = pcaView.pts.map((p) => p.y);
              const minX = Math.min(...xs);
              const maxX = Math.max(...xs);
              const minY = Math.min(...ys);
              const maxY = Math.max(...ys);
              const W = 320;
              const H = 200;
              const px = (v: number) => 10 + ((v - minX) / (maxX - minX || 1)) * (W - 20);
              const py = (v: number) => H - 10 - ((v - minY) / (maxY - minY || 1)) * (H - 20);
              return (
                <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 220, marginTop: 12 }}>
                  {pcaView.pts.map((p, i) => (
                    <circle
                      key={i}
                      cx={px(p.x)}
                      cy={py(p.y)}
                      r={3.5}
                      fill={scatterColor(pcaView.pts.length > 1 ? i / (pcaView.pts.length - 1) : 0)}
                    />
                  ))}
                </svg>
              );
            })()}
            <p className="muted" style={{ fontSize: 13 }}>
              Mỗi chấm là một ngày (trục ngang PC1, trục dọc PC2). PCA chỉ tóm
              tắt phương sai — <b>không phát hiện nguyên nhân</b>, không dự báo.
            </p>
          </div>
        )}

        <h4 style={{ marginTop: 20 }}>7b. K-means — Discover groups without using labels.</h4>
        <p className="muted" style={{ fontSize: 13 }}>
          Nhóm 100 số thành 5 cụm theo hồ sơ đồng xuất hiện (không dùng nhãn).
          Cụm nào "hay đi cùng nhau" trong quá khứ? Đây là khám phá cấu trúc,
          không phải tín hiệu dự báo.
        </p>
        {kmView && (
          <div style={{ marginTop: 8 }}>
            {kmView.sizes.map((size, c) => (
              <div key={c} style={{ marginBottom: 10 }}>
                <b>Cụm {c + 1}</b> <span className="muted">({size} số)</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                  {kmView.assignments.map((a, num) =>
                    a === c ? (
                      <span
                        key={num}
                        className="num"
                        style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '4px 8px' }}
                      >
                        {String(num).padStart(2, '0')}
                      </span>
                    ) : null,
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <h4 style={{ marginTop: 20 }}>7c. EFA — What shared factors explain the correlations?</h4>
        <p className="muted" style={{ fontSize: 13 }}>
          Trích 2 nhân tố ẩn bằng thành phần chính + xoay varimax. Số nào
          "nặng" ở nhân tố nào? (Hệ số loading càng lớn, số đó càng gắn với
          nhân tố đó.)
        </p>
        {efaView && (
          <div style={{ marginTop: 8 }}>
            {[0, 1].map((f) => {
              const ranked = efaView.loadings
                .map((row, num) => ({ num, v: row[f] }))
                .sort((a, b) => Math.abs(b.v) - Math.abs(a.v))
                .slice(0, 8);
              return (
                <div key={f} style={{ marginBottom: 8 }}>
                  <b>Nhân tố {f + 1}</b>
                  <span className="muted"> — top số theo |loading|:</span>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                    {ranked.map(({ num, v }) => (
                      <span
                        key={num}
                        className="num"
                        style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '4px 8px' }}
                      >
                        {String(num).padStart(2, '0')}
                        <span className="muted"> {v.toFixed(2)}</span>
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <h4 style={{ marginTop: 20 }}>7d. LDA — Separate groups whose labels are known.</h4>
        <p className="muted" style={{ fontSize: 13 }}>
          Phân biệt hai nhóm ngày: "số đã chọn xuất hiện vào kỳ tiếp theo" và
          "không xuất hiện", bằng hàm phân biệt δ<sub>g</sub>(x) với hiệp
          phương sai gộp (+ ridge). LDA chỉ tốt hơn base rate khi hai nhóm thật
          sự khác nhau về vector trung bình.
        </p>
        <div className="row">
          <div className="field">
            <label>Số cần kiểm tra (00–99)</label>
            <input value={ldaNum} onChange={(e) => setLdaNum(e.target.value)} disabled={ldaBusy} placeholder="42" />
          </div>
          <div className="field" style={{ alignSelf: 'flex-end' }}>
            <button onClick={runLda} disabled={ldaBusy || !days || days.length < MIN_DAYS}>
              {ldaBusy ? 'Đang chạy...' : 'Chạy LDA'}
            </button>
          </div>
        </div>
        {ldaErr && <p style={{ color: '#f87171' }}>{ldaErr}</p>}
        {ldaResult && (
          <table className="grid" style={{ marginTop: 8 }}>
            <tbody>
              <tr><td>Độ chính xác trên test</td><td className="num">{pct(ldaResult.accuracy)}</td></tr>
              <tr><td>Base rate (luôn đoán lớp đa số)</td><td className="num">{pct(ldaResult.baseRate)}</td></tr>
              <tr><td>Precision (lớp "xuất hiện")</td><td className="num">{pct(ldaResult.precision1)}</td></tr>
              <tr><td>Recall (lớp "xuất hiện")</td><td className="num">{pct(ldaResult.recall1)}</td></tr>
              <tr><td>Số kỳ test</td><td className="num">{ldaResult.nTest}</td></tr>
            </tbody>
          </table>
        )}
        {ldaResult && Math.abs(ldaResult.accuracy - ldaResult.baseRate) < 0.1 && (
          <div className="note" style={{ marginTop: 8 }}>
            LDA ≈ base rate — hai nhóm ngày không khác nhau đáng kể về vector
            trung bình, đúng kỳ vọng với dữ liệu ngẫu nhiên độc lập.
          </div>
        )}

        <h4 style={{ marginTop: 20 }}>7e. Ensemble — Bagging, Subspaces, Voting, Blending, Gradient boosting.</h4>
        <p className="muted" style={{ fontSize: 13 }}>
          Tất cả chấm trên cùng tập test với mục 4 (chia theo thời gian, k và
          lookback lấy từ mục 2). Ensemble giảm phương sai / thiên lệch của mô
          hình, không tạo tín hiệu từ dữ liệu ngẫu nhiên — nếu không vượt
          baseline thì đó vẫn là kết quả đúng, không phải lỗi.
        </p>
        <div className="row">
          <button onClick={runEnsemble} disabled={ensBusy || !days || days.length < MIN_DAYS}>
            {ensBusy ? 'Đang chạy ensemble...' : 'Chạy ensemble'}
          </button>
          {(!days || days.length < MIN_DAYS) && (
            <span className="muted">Cần tải dữ liệu ở mục 1 trước.</span>
          )}
        </div>
        {ensBusy && <p className="muted">{ensProg}</p>}
        {ensErr && <p style={{ color: '#f87171' }}>{ensErr}</p>}
        {ensResult && (
          <div style={{ marginTop: 12 }}>
            <table className="grid">
              <thead>
                <tr>
                  <th>Mô hình</th>
                  <th>Precision@{k}</th>
                  <th>Số kỳ test</th>
                </tr>
              </thead>
              <tbody>
                <tr><td><b>MLP đơn</b></td><td className="num">{pct(ensResult.single)}</td><td className="num">{ensResult.n}</td></tr>
                <tr><td><b>Bagging</b> (3 MLP, bootstrap)</td><td className="num">{pct(ensResult.bag)}</td><td className="num">{ensResult.n}</td></tr>
                <tr><td><b>Random subspaces</b> (3 MLP, 50% đặc trưng)</td><td className="num">{pct(ensResult.sub)}</td><td className="num">{ensResult.n}</td></tr>
                <tr><td><b>Gradient boosting</b> (3 learner, học phần dư)</td><td className="num">{pct(ensResult.gb)}</td><td className="num">{ensResult.n}</td></tr>
                <tr><td><b>Soft voting</b> (MLP + tần suất)</td><td className="num">{pct(ensResult.soft)}</td><td className="num">{ensResult.n}</td></tr>
                <tr><td><b>Hard voting</b> (MLP + tần suất)</td><td className="num">{pct(ensResult.hard)}</td><td className="num">{ensResult.n}</td></tr>
                <tr><td><b>Blending</b> (trọng số học trên hold-out)</td><td className="num">{pct(ensResult.blend)}</td><td className="num">{ensResult.n}</td></tr>
                <tr><td>Baseline tần suất</td><td className="num">{pct(ensResult.freq)}</td><td className="num">{ensResult.n}</td></tr>
                <tr><td>Baseline ngẫu nhiên</td><td className="num">{pct(ensResult.rand)}</td><td className="num">{ensResult.n}</td></tr>
              </tbody>
            </table>
            <p className="muted" style={{ fontSize: 13 }}>
              Trọng số blending (MLP / tần suất):{' '}
              {ensResult.weights.map((w) => w.toFixed(2)).join(' / ')} — học trên
              hold-out trong train, không nhìn test.
            </p>
          </div>
        )}
      </div>

      <div className="card">
        <h3>8. Đấu nối sang trang Dự báo — điểm chốt của vòng lặp</h3>
        <p className="muted" style={{ fontSize: 13 }}>
          Lab là bàn thí nghiệm, <b>Dự báo là điểm chốt</b>: chỉ những mô hình đã
          kiểm định ở Lab mới được đưa vào dropdown mô hình của trang Dự báo,
          và cùng một hàm train được dùng ở cả hai nơi — Lab chấm trên tập test
          quá khứ, Dự báo train lại trên toàn bộ quá khứ trước ngày mục tiêu.
        </p>
        <p style={{ fontSize: 14 }}>
          <b>Cách vận hành Lab → Dự báo:</b>
          <br />1. <b>Lab kiểm định</b> (mục 4, 7e): precision@k trên test quá khứ + null check mục 6.
          <br />2. <b>Dự báo train lại</b>: cùng hàm train, nhưng trên toàn bộ quá khứ trước ngày mục tiêu (không tách test — "test" chính là tương lai).
          <br />3. <b>Nhật ký</b>: lưu snapshot top-k <b>trước</b> giờ quay (chế độ shadow).
          <br />4. <b>Đối chiếu</b>: sau quay, cron 18:35 hoặc nút "Đối chiếu ngay" so với kết quả thật.
          <br />5. <b>Mức độ tiến hóa</b>: precision trung bình theo mô hình, so với baseline ngẫu nhiên.
        </p>
        <table className="grid">
          <thead>
            <tr>
              <th>Lab</th>
              <th>Mô hình ở trang Dự báo</th>
              <th>Trạng thái đấu nối</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>Mục 3 — MLP</td><td>MLP (mạng nơ-ron)</td><td>✅ Đã nối</td></tr>
            <tr><td>Mục 5 — PageRank</td><td>Đồ thị tri thức (PageRank)</td><td>✅ Đã nối</td></tr>
            <tr><td>Mục 4 — Borda 3 mô hình</td><td>Tất cả (kết hợp 3 mô hình)</td><td>✅ Đã nối</td></tr>
            <tr><td>Mục 7e — Bagging</td><td>Bagging (3 MLP bootstrap)</td><td>✅ Đã nối</td></tr>
            <tr><td>Mục 7e — Random subspaces</td><td>Random subspaces (3 MLP)</td><td>✅ Đã nối</td></tr>
            <tr><td>Mục 7e — Soft voting</td><td>Soft voting (MLP + tần suất)</td><td>✅ Đã nối</td></tr>
            <tr><td>Mục 7e — Hard voting</td><td>Hard voting (MLP + tần suất)</td><td>✅ Đã nối</td></tr>
            <tr><td>Mục 7e — Blending</td><td>Blending (trọng số hold-out)</td><td>✅ Đã nối</td></tr>
            <tr><td>Mục 7e — Gradient boosting</td><td>Gradient boosting (3 learner)</td><td>✅ Đã nối</td></tr>
            <tr><td>Mục 7a — PCA</td><td>—</td><td>Chỉ phân tích trong Lab (mô tả phương sai)</td></tr>
            <tr><td>Mục 7b — K-means</td><td>—</td><td>Chỉ phân tích trong Lab (khám phá cụm)</td></tr>
            <tr><td>Mục 7c — EFA</td><td>—</td><td>Chỉ phân tích trong Lab (mô tả nhân tố ẩn)</td></tr>
            <tr><td>Mục 7d — LDA</td><td>—</td><td>Chỉ kiểm định trong Lab (một số; làm mô hình dự báo cần 100 bài toán nhị phân — quá nặng, không đưa vào)</td></tr>
          </tbody>
        </table>
        <p className="muted" style={{ fontSize: 13 }}>
          Điểm đấu nối trong code: <code>lib/ensemble2.ts</code> (trainBagging,
          trainSubspaces, trainGradBoost, softVote, hardVote, blendWeights) được
          gọi từ cả Lab mục 7e (đánh giá) và{' '}
          <code>lib/forecastModel.ts → predictEnsembleTopK</code> (dự báo thật).
          Tần suất dùng chung là <code>freqCounts</code> trên toàn bộ quá khứ —
          đúng chuẩn của mô hình tần suất, không rò rỉ tương lai.
        </p>
      </div>
    </div>
  );
}
