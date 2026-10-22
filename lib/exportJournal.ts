/**
 * Xuất nhật ký dự báo ra file để lưu trữ ngoài web (.txt / .md).
 * Nội dung: toàn bộ entry đang hiển thị + bảng tổng kết theo mô hình
 * (precision trung bình vs baseline ngẫu nhiên trên các entry đã đối chiếu).
 * File .docx nằm ở lib/exportDocx.ts (dùng package `docx`, nạp động khi bấm).
 */
import { MODEL_LABELS, fmtPct, type ForecastEntry } from './forecast';

export interface ModelSummary {
  model: string;
  label: string;
  n: number;
  hits: number;
  avgP: number;
  avgBase: number;
}

export function summarizeJournal(entries: ForecastEntry[]): ModelSummary[] {
  const byModel = new Map<string, { n: number; hits: number; pSum: number; bSum: number }>();
  for (const e of entries) {
    if (e.status !== 'reconciled' || !e.metrics) continue;
    const cur = byModel.get(e.model) ?? { n: 0, hits: 0, pSum: 0, bSum: 0 };
    cur.n++;
    cur.hits += e.metrics.hits;
    cur.pSum += e.metrics.precision;
    cur.bSum += e.metrics.baselinePrecision;
    byModel.set(e.model, cur);
  }
  return Array.from(byModel.entries()).map(([model, s]) => ({
    model,
    label: MODEL_LABELS[model as keyof typeof MODEL_LABELS] ?? model,
    n: s.n,
    hits: s.hits,
    avgP: s.n > 0 ? s.pSum / s.n : 0,
    avgBase: s.n > 0 ? s.bSum / s.n : 0,
  }));
}

function displayDate(d: string): string {
  return d.replace(/-/g, '/');
}

function headerLines(entries: ForecastEntry[], mienLabel: string): string[] {
  const now = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  const rec = entries.filter((e) => e.status === 'reconciled').length;
  return [
    `NHAT KY DU BAO — ${mienLabel}`,
    `Xuat luc: ${now} (gio VN)`,
    `Tong so entry: ${entries.length} (da doi chieu: ${rec}, cho doi chieu: ${entries.length - rec})`,
    `Che do SHADOW — thuc nghiem do luong. Diem so mo hinh CHUA hieu chuan, khong phai xac suat trung.`,
    ``,
  ];
}

function rowText(e: ForecastEntry): string {
  const result = e.metrics
    ? `${e.metrics.hits}/${e.k} trung • P=${fmtPct(e.metrics.precision)} (baseline ${fmtPct(e.metrics.baselinePrecision)})`
    : 'cho doi chieu';
  return `${displayDate(e.targetDate)} | ${MODEL_LABELS[e.model] ?? e.model} | k=${e.k} | ${e.numbers.join(' ')} | ${e.status === 'reconciled' ? 'da doi chieu' : 'cho doi chieu'} | ${result}`;
}

/** Nhật ký dạng text thuần (không dấu để tránh lỗi encoding khi mở bằng tool cũ). */
export function journalToTxt(entries: ForecastEntry[], mienLabel: string): string {
  const lines = [...headerLines(entries, mienLabel)];
  lines.push(`--- DANH SACH MO PHONG (moi nhat truoc) ---`);
  const sorted = entries.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const e of sorted) lines.push(rowText(e));
  lines.push(``);
  lines.push(`--- TONG KET THEO MO HINH (chi entry da doi chieu) ---`);
  for (const s of summarizeJournal(entries)) {
    lines.push(
      `${s.label}: ${s.n} ky, ${s.hits} hits, precision TB ${fmtPct(s.avgP)} (baseline ${fmtPct(s.avgBase)})`,
    );
  }
  return lines.join('\n');
}

/** Nhật ký dạng Markdown (bảng + tổng kết). */
export function journalToMd(entries: ForecastEntry[], mienLabel: string): string {
  const now = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  const rec = entries.filter((e) => e.status === 'reconciled').length;
  const out: string[] = [];
  out.push(`# Nhật ký dự báo — ${mienLabel}`);
  out.push(``);
  out.push(`- Xuất lúc: ${now} (giờ VN)`);
  out.push(`- Tổng số entry: ${entries.length} (đã đối chiếu: ${rec}, chờ đối chiếu: ${entries.length - rec})`);
  out.push(`- Chế độ SHADOW — thực nghiệm đo lường. Điểm số mô hình **chưa hiệu chuẩn**, không phải xác suất trúng.`);
  out.push(``);
  out.push(`## Danh sách mô phỏng (mới nhất trước)`);
  out.push(``);
  out.push(`| Ngày mục tiêu | Mô hình | k | Số mô phỏng | Trạng thái | Kết quả đối chiếu |`);
  out.push(`|---|---|---|---|---|---|`);
  const sorted = entries.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const e of sorted) {
    const result = e.metrics
      ? `${e.metrics.hits}/${e.k} trúng • P=${fmtPct(e.metrics.precision)} (baseline ${fmtPct(e.metrics.baselinePrecision)})`
      : 'chờ đối chiếu';
    out.push(
      `| ${displayDate(e.targetDate)} | ${MODEL_LABELS[e.model] ?? e.model} | ${e.k} | ${e.numbers.join(' ')} | ${e.status === 'reconciled' ? 'đã đối chiếu' : 'chờ đối chiếu'} | ${result} |`,
    );
  }
  out.push(``);
  out.push(`## Tổng kết theo mô hình (chỉ entry đã đối chiếu)`);
  out.push(``);
  out.push(`| Mô hình | Số kỳ | Hits | Precision TB | Baseline TB |`);
  out.push(`|---|---|---|---|---|`);
  for (const s of summarizeJournal(entries)) {
    out.push(`| ${s.label} | ${s.n} | ${s.hits} | ${fmtPct(s.avgP)} | ${fmtPct(s.avgBase)} |`);
  }
  out.push(``);
  out.push(
    `> Cách đọc: precision trung bình so với baseline ngẫu nhiên trên cùng các kỳ. ` +
      `Với xổ số ngẫu nhiên độc lập, kỳ vọng hai con số này bám sát nhau khi đủ mẫu; ` +
      `chênh lệch trên mẫu nhỏ chưa đủ kết luận mô hình vượt trội.`,
  );
  return out.join('\n');
}

/** Tải một file text xuống trình duyệt. */
export function downloadFile(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
