'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { MLP, buildDataset, mulberry32, splitChrono, topK } from '@/lib/nn';
import {
  createMonteCarloRunner,
  type MonteCarloResult,
  type SimConfig,
  type SimMode,
} from '@/lib/simulation';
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
    </div>
  );
}
