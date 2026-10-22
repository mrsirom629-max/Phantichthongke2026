/**
 * Kỹ thuật đa biến viết tay (không dependency) — nạp từ 6 slide "MULTIVARIATE
 * TECHNIQUES" (Dr. C's Data Clinic) vào Lab.
 *
 * - PCA: phân rã trị riêng của ma trận hiệp phương sai (Jacobi) → phương sai
 *   giải thích (PVE) + điểm thành phần. "Many variables. Fewer dimensions."
 * - EFA: trích nhân tố bằng thành phần chính + xoay varimax (Kaiser) → bảng
 *   loadings: số nào "nặng" ở nhân tố nào.
 * - K-means: phân cụm không nhãn (slide 6/6) — nhóm các số theo hồ sơ đồng
 *   xuất hiện, không dùng label.
 * - LDA nhị phân: δ_g(x) = xᵀΣ⁻¹μ_g − ½μ_gᵀΣ⁻¹μ_g + log π_g (slide 4/6),
 *   hiệp phương sai gộp + ridge để tránh suy biến khi p > n.
 *
 * MANOVA và CCA KHÔNG có bộ dự báo riêng ở đây — và đó là đúng bản chất:
 * - MANOVA là kiểm định giả thuyết (các nhóm có khác nhau về vector trung
 *   bình không?), không phải mô hình dự báo. Câu hỏi đó đã được trả lời
 *   bằng mục 6 Monte Carlo (null check): trên dữ liệu ngẫu nhiên, không có
 *   khác biệt nào vượt nhiễu.
 * - CCA tìm tóm tắt tương quan giữa HAI tập biến — với bài toán này, quan hệ
 *   "quá khứ → tương lai" đã được đo trực tiếp bằng precision@k và LDA
 *   (accuracy ≈ base rate trên dữ liệu ngẫu nhiên).
 *
 * TRUNG THỰC: mọi phương pháp ở đây là MÔ TẢ / KHÁM PHÁ trên dữ liệu quá khứ
 * (trừ LDA và ensemble ở lib/ensemble2.ts được chấm như bộ dự báo). Các kỳ
 * quay độc lập ngẫu nhiên — không có phương pháp nào trong số này "tìm ra"
 * tín hiệu dự báo tương lai nếu tín hiệu đó không tồn tại.
 */
import { mulberry32 } from './nn';

// ─── Ma trận cơ bản ───────────────────────────────────────────────────────────

export type Matrix = number[][];

export function transpose(A: Matrix): Matrix {
  const rows = A.length;
  const cols = rows > 0 ? A[0].length : 0;
  const out: Matrix = [];
  for (let j = 0; j < cols; j++) {
    const row: number[] = [];
    for (let i = 0; i < rows; i++) row.push(A[i][j]);
    out.push(row);
  }
  return out;
}

export function matMul(A: Matrix, B: Matrix): Matrix {
  const n = A.length;
  const m = B.length > 0 ? B[0].length : 0;
  const k = B.length;
  const out: Matrix = [];
  for (let i = 0; i < n; i++) {
    const row: number[] = [];
    for (let j = 0; j < m; j++) {
      let s = 0;
      for (let t = 0; t < k; t++) s += A[i][t] * B[t][j];
      row.push(s);
    }
    out.push(row);
  }
  return out;
}

export function matVec(A: Matrix, v: number[]): number[] {
  return A.map((row) => row.reduce((s, a, j) => s + a * v[j], 0));
}

function colMean(X: Matrix): number[] {
  const n = X.length;
  const p = X[0].length;
  const mean = new Array<number>(p).fill(0);
  for (const row of X) for (let j = 0; j < p; j++) mean[j] += row[j];
  return mean.map((s) => s / n);
}

function center(X: Matrix, mean: number[]): Matrix {
  return X.map((row) => row.map((v, j) => v - mean[j]));
}

/** Ma trận hiệp phương sai mẫu (chia n−1). */
export function covariance(X: Matrix): Matrix {
  const n = X.length;
  const mean = colMean(X);
  const Xc = center(X, mean);
  const Xt = transpose(Xc);
  const S = matMul(Xt, Xc);
  const denom = Math.max(1, n - 1);
  return S.map((row) => row.map((v) => v / denom));
}

/**
 * Nghịch đảo ma trận bằng Gauss-Jordan có pivoting từng phần.
 * Trả null nếu suy biến (pivot ~ 0).
 */
export function invert(A: Matrix): Matrix | null {
  const n = A.length;
  const M: Matrix = A.map((row, i) => [
    ...row,
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    if (piv !== col) {
      const tmp = M[piv];
      M[piv] = M[col];
      M[col] = tmp;
    }
    const d = M[col][col];
    for (let j = 0; j < 2 * n; j++) M[col][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let j = 0; j < 2 * n; j++) M[r][j] -= f * M[col][j];
    }
  }
  return M.map((row) => row.slice(n));
}

// ─── Phân rã trị riêng Jacobi (ma trận đối xứng) ─────────────────────────────

export interface EigenResult {
  /** Trị riêng sắp giảm dần. */
  values: number[];
  /** Vector riêng tương ứng: vectors[k] là vector riêng của values[k]. */
  vectors: number[][];
}

/** Jacobi cyclic: xoay từng cặp (p,q) đến khi ngoài đường chéo ~ 0. */
export function jacobiEigen(A: Matrix): EigenResult {
  const n = A.length;
  const a: Matrix = A.map((row) => row.slice());
  const v: Matrix = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  );
  const eps = 1e-10;
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) {
      for (let q = 0; q < n; q++) {
        if (p !== q) off += a[p][q] * a[p][q];
      }
    }
    if (Math.sqrt(off) < eps) break;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = a[p][q];
        if (Math.abs(apq) < 1e-14) continue;
        const app = a[p][p];
        const aqq = a[q][q];
        const tau = (aqq - app) / (2 * apq);
        const t = Math.sign(tau === 0 ? 1 : tau) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k][p];
          const akq = a[k][q];
          a[k][p] = c * akp - s * akq;
          a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p][k];
          const aqk = a[q][k];
          a[p][k] = c * apk - s * aqk;
          a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k][p];
          const vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (i, j) => a[j][j] - a[i][i],
  );
  return {
    values: order.map((i) => a[i][i]),
    vectors: order.map((i) => {
      const vec: number[] = [];
      for (let r = 0; r < n; r++) vec.push(v[r][i]);
      return vec;
    }),
  };
}

// ─── PCA ─────────────────────────────────────────────────────────────────────

export interface PCAResult {
  /** Trị riêng (phương sai thành phần) sắp giảm dần. */
  eigenvalues: number[];
  /** Tỷ lệ phương sai giải thích (PVE) từng thành phần. */
  explained: number[];
  /** PVE tích lũy. */
  cumulative: number[];
  /** Vector riêng (thành phần chính), mỗi vector dài p. */
  components: number[][];
  /** Điểm chiếu của dữ liệu lên các thành phần (n × k). */
  scores: Matrix;
  mean: number[];
}

export function pca(X: Matrix, k: number): PCAResult {
  const n = X.length;
  const p = X[0].length;
  const mean = colMean(X);
  const Xc = center(X, mean);
  const S = covariance(X);
  const { values, vectors } = jacobiEigen(S);
  const total = values.reduce((s, v) => s + Math.max(0, v), 0) || 1;
  const kk = Math.min(k, p);
  const explained = values.slice(0, kk).map((v) => Math.max(0, v) / total);
  const cumulative: number[] = [];
  explained.reduce((s, v, i) => {
    cumulative[i] = s + v;
    return s + v;
  }, 0);
  const comps = vectors.slice(0, kk);
  const scores: Matrix = Xc.map((row) => comps.map((vec) => row.reduce((s, v, j) => s + v * vec[j], 0)));
  void n;
  return { eigenvalues: values, explained, cumulative, components: comps, scores, mean };
}

// ─── EFA: trích thành phần chính + xoay varimax ─────────────────────────────

/** Xoay varimax (Kaiser): tối đa phương sai bình phương loadings theo cột. */
export function varimax(L: Matrix, iters = 100): Matrix {
  const n = L.length;
  const k = L[0].length;
  // Chuẩn hóa Kaiser theo hàng (communality)
  const h = L.map((row) => Math.sqrt(row.reduce((s, v) => s + v * v, 0)) || 1);
  const R: Matrix = L.map((row, i) => row.map((v) => v / h[i]));
  for (let it = 0; it < iters; it++) {
    let rotated = false;
    for (let a = 0; a < k - 1; a++) {
      for (let b = a + 1; b < k; b++) {
        // Góc xoay Kaiser cho cặp (a,b): θ = atan2(2Σuv, Σu² − Σv²)/4
        // với u = x² − y², v = 2xy (đạo hàm tiêu chuẩn varimax).
        let sumU2 = 0;
        let sumV2 = 0;
        let sumUV = 0;
        for (let i = 0; i < n; i++) {
          const x = R[i][a];
          const y = R[i][b];
          const u = x * x - y * y;
          const v = 2 * x * y;
          sumU2 += u * u;
          sumV2 += v * v;
          sumUV += u * v;
        }
        const theta = Math.atan2(2 * sumUV, sumU2 - sumV2) / 4;
        const cos = Math.cos(theta);
        const sin = Math.sin(theta);
        if (Math.abs(sin) < 1e-12) continue;
        rotated = true;
        for (let i = 0; i < n; i++) {
          const x = R[i][a];
          const y = R[i][b];
          R[i][a] = cos * x + sin * y;
          R[i][b] = -sin * x + cos * y;
        }
      }
    }
    if (!rotated) break;
  }
  // Khôi phục scale theo communality
  return R.map((row, i) => row.map((v) => v * h[i]));
}

export interface EFAResult {
  /** Loadings sau xoay varimax (100 × k): hàng = biến, cột = nhân tố. */
  loadings: Matrix;
  /** Communality mỗi biến (tổng bình phương loadings). */
  communalities: number[];
  /** Phương sai giải thích bởi mỗi nhân tố sau xoay. */
  factorVariance: number[];
}

/** EFA: trích k nhân tố bằng thành phần chính rồi xoay varimax. */
export function efa(X: Matrix, k: number): EFAResult {
  const pc = pca(X, k);
  const kk = pc.components.length;
  const raw: Matrix = [];
  for (let j = 0; j < X[0].length; j++) {
    const row: number[] = [];
    for (let f = 0; f < kk; f++) {
      row.push(pc.components[f][j] * Math.sqrt(Math.max(0, pc.eigenvalues[f])));
    }
    raw.push(row);
  }
  const loadings = varimax(raw);
  const communalities = loadings.map((row) => row.reduce((s, v) => s + v * v, 0));
  const factorVariance: number[] = [];
  for (let f = 0; f < kk; f++) {
    let s = 0;
    for (let i = 0; i < loadings.length; i++) s += loadings[i][f] * loadings[i][f];
    factorVariance.push(s / loadings.length);
  }
  return { loadings, communalities, factorVariance };
}

// ─── K-means ─────────────────────────────────────────────────────────────────

export interface KMeansResult {
  assignments: number[];
  centroids: Matrix;
  sizes: number[];
  inertia: number;
  iterations: number;
}

/** K-means với khởi tạo k-means++ (seed cố định) + Lloyd iterations. */
export function kmeans(X: Matrix, k: number, seed: number, maxIter = 100): KMeansResult {
  const n = X.length;
  const d = X[0].length;
  const rng = mulberry32(seed);
  const kk = Math.min(k, n);
  // k-means++: chọn centroid đầu ngẫu nhiên, các centroid sau ∝ khoảng cách²
  const centroids: Matrix = [];
  centroids.push(X[Math.floor(rng() * n)].slice());
  const dist2 = new Array<number>(n).fill(Infinity);
  for (let c = 1; c < kk; c++) {
    let total = 0;
    for (let i = 0; i < n; i++) {
      let best = Infinity;
      for (const cen of centroids) {
        let s = 0;
        for (let j = 0; j < d; j++) s += (X[i][j] - cen[j]) * (X[i][j] - cen[j]);
        if (s < best) best = s;
      }
      dist2[i] = best;
      total += best;
    }
    let r = rng() * total;
    let pick = 0;
    for (let i = 0; i < n; i++) {
      r -= dist2[i];
      if (r <= 0) {
        pick = i;
        break;
      }
    }
    centroids.push(X[pick].slice());
  }
  const assignments = new Array<number>(n).fill(0);
  let iterations = 0;
  for (let it = 0; it < maxIter; it++) {
    iterations = it + 1;
    let changed = false;
    for (let i = 0; i < n; i++) {
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < kk; c++) {
        let s = 0;
        for (let j = 0; j < d; j++) s += (X[i][j] - centroids[c][j]) * (X[i][j] - centroids[c][j]);
        if (s < bestD) {
          bestD = s;
          best = c;
        }
      }
      if (assignments[i] !== best) {
        assignments[i] = best;
        changed = true;
      }
    }
    // Cập nhật centroid = trung bình cụm
    const sums: Matrix = Array.from({ length: kk }, () => new Array<number>(d).fill(0));
    const counts = new Array<number>(kk).fill(0);
    for (let i = 0; i < n; i++) {
      const c = assignments[i];
      counts[c]++;
      for (let j = 0; j < d; j++) sums[c][j] += X[i][j];
    }
    for (let c = 0; c < kk; c++) {
      if (counts[c] === 0) continue; // cụm rỗng: giữ centroid cũ
      for (let j = 0; j < d; j++) centroids[c][j] = sums[c][j] / counts[c];
    }
    if (!changed) break;
  }
  const sizes = new Array<number>(kk).fill(0);
  let inertia = 0;
  for (let i = 0; i < n; i++) {
    const c = assignments[i];
    sizes[c]++;
    for (let j = 0; j < d; j++) inertia += (X[i][j] - centroids[c][j]) ** 2;
  }
  return { assignments, centroids, sizes, inertia, iterations };
}

// ─── LDA nhị phân ────────────────────────────────────────────────────────────

export interface LDAModel {
  predict(x: number[]): number;
  /** Điểm phân biệt δ_1 − δ_0 (dương → lớp 1). */
  score(x: number[]): number;
}

export interface LDAResult {
  model: LDAModel;
  accuracy: number;
  baseRate: number;
  precision1: number;
  recall1: number;
  nTest: number;
}

/**
 * LDA nhị phân theo đúng công thức slide: δ_g(x) = xᵀΣ⁻¹μ_g − ½μ_gᵀΣ⁻¹μ_g + log π_g,
 * Σ = hiệp phương sai gộp, + ridge λI để tránh suy biến khi p > n.
 * Feature được chuẩn hóa bằng mean/sd của train trước khi tính Σ.
 */
export function trainLDA(
  Xtr: Matrix,
  ytr: number[],
  Xte: Matrix,
  yte: number[],
  ridge = 1.0,
): LDAResult {
  const p = Xtr[0].length;
  const mean: number[] = [];
  const sd: number[] = [];
  for (let j = 0; j < p; j++) {
    let s = 0;
    for (const row of Xtr) s += row[j];
    const m = s / Xtr.length;
    mean.push(m);
    let v = 0;
    for (const row of Xtr) v += (row[j] - m) * (row[j] - m);
    sd.push(Math.sqrt(v / Math.max(1, Xtr.length - 1)) || 1);
  }
  const z = (row: number[]) => row.map((v, j) => (v - mean[j]) / sd[j]);
  const Ztr = Xtr.map(z);
  const idx0: number[] = [];
  const idx1: number[] = [];
  ytr.forEach((y, i) => (y === 1 ? idx1 : idx0).push(i));
  const mu = (idx: number[]): number[] => {
    const m = new Array<number>(p).fill(0);
    for (const i of idx) for (let j = 0; j < p; j++) m[j] += Ztr[i][j];
    return m.map((v) => v / Math.max(1, idx.length));
  };
  const mu0 = mu(idx0);
  const mu1 = mu(idx1);
  const pi0 = idx0.length / Xtr.length;
  const pi1 = idx1.length / Xtr.length;
  // Hiệp phương sai gộp
  const pooled: Matrix = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const addScatter = (idx: number[], muVec: number[]) => {
    for (const i of idx) {
      for (let a = 0; a < p; a++) {
        for (let b = 0; b < p; b++) {
          pooled[a][b] += (Ztr[i][a] - muVec[a]) * (Ztr[i][b] - muVec[b]);
        }
      }
    }
  };
  addScatter(idx0, mu0);
  addScatter(idx1, mu1);
  const denom = Math.max(1, Xtr.length - 2);
  for (let a = 0; a < p; a++) {
    for (let b = 0; b < p; b++) pooled[a][b] /= denom;
    pooled[a][a] += ridge;
  }
  const inv = invert(pooled);
  // Nếu vẫn suy biến: fallback về phân loại theo prior (luôn đoán lớp đa số)
  const majority = pi1 >= pi0 ? 1 : 0;
  const score = (x: number[]): number => {
    if (!inv) return majority === 1 ? 1 : -1;
    const zx = z(x);
    const sInvMu0 = matVec(inv, mu0);
    const sInvMu1 = matVec(inv, mu1);
    const dot = (a: number[], b: number[]) => a.reduce((s, v, j) => s + v * b[j], 0);
    const d0 =
      dot(zx, sInvMu0) - 0.5 * dot(mu0, sInvMu0) + Math.log(Math.max(1e-9, pi0));
    const d1 =
      dot(zx, sInvMu1) - 0.5 * dot(mu1, sInvMu1) + Math.log(Math.max(1e-9, pi1));
    return d1 - d0;
  };
  const model: LDAModel = {
    score,
    predict: (x) => (score(x) > 0 ? 1 : 0),
  };
  let correct = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let pos = 0;
  for (let i = 0; i < Xte.length; i++) {
    const pred = model.predict(Xte[i]);
    const y = yte[i];
    if (pred === y) correct++;
    if (y === 1) {
      pos++;
      if (pred === 1) tp++;
      else fn++;
    } else if (pred === 1) fp++;
  }
  return {
    model,
    accuracy: Xte.length > 0 ? correct / Xte.length : 0,
    baseRate: Xte.length > 0 ? Math.max(pos, Xte.length - pos) / Xte.length : 0,
    precision1: tp + fp > 0 ? tp / (tp + fp) : 0,
    recall1: tp + fn > 0 ? tp / (tp + fn) : 0,
    nTest: Xte.length,
  };
}
