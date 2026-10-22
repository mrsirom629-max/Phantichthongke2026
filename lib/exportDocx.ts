/**
 * Xuất nhật ký dự báo ra file .docx thật (package `docx`).
 * Module này được nạp ĐỘNG khi người dùng bấm "Xuất .docx" để không tăng
 * dung lượng trang lúc tải ban đầu.
 */
import {
  AlignmentType,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import { MODEL_LABELS, fmtPct, type ForecastEntry } from './forecast';
import { summarizeJournal } from './exportJournal';

function displayDate(d: string): string {
  return d.replace(/-/g, '/');
}

function cell(text: string, bold = false): TableCell {
  return new TableCell({
    children: [
      new Paragraph({
        children: [new TextRun({ text, bold, size: 20 })],
      }),
    ],
  });
}

export async function downloadDocx(
  entries: ForecastEntry[],
  mienLabel: string,
  filename: string,
): Promise<void> {
  const now = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  const rec = entries.filter((e) => e.status === 'reconciled').length;
  const sorted = entries.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const headerRow = new TableRow({
    children: ['Ngày mục tiêu', 'Mô hình', 'k', 'Số mô phỏng', 'Trạng thái', 'Kết quả đối chiếu'].map(
      (h) => cell(h, true),
    ),
  });
  const dataRows = sorted.map((e) => {
    const result = e.metrics
      ? `${e.metrics.hits}/${e.k} trúng • P=${fmtPct(e.metrics.precision)} (baseline ${fmtPct(e.metrics.baselinePrecision)})`
      : 'chờ đối chiếu';
    return new TableRow({
      children: [
        cell(displayDate(e.targetDate)),
        cell(MODEL_LABELS[e.model] ?? e.model),
        cell(String(e.k)),
        cell(e.numbers.join(' ')),
        cell(e.status === 'reconciled' ? 'đã đối chiếu' : 'chờ đối chiếu'),
        cell(result),
      ],
    });
  });

  const summaryRows = summarizeJournal(entries).map(
    (s) =>
      new TableRow({
        children: [
          cell(s.label),
          cell(String(s.n)),
          cell(String(s.hits)),
          cell(fmtPct(s.avgP)),
          cell(fmtPct(s.avgBase)),
        ],
      }),
  );

  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            text: `Nhật ký dự báo — ${mienLabel}`,
            heading: HeadingLevel.TITLE,
            alignment: AlignmentType.CENTER,
          }),
          new Paragraph({ text: `Xuất lúc: ${now} (giờ VN)` }),
          new Paragraph({
            text: `Tổng số entry: ${entries.length} (đã đối chiếu: ${rec}, chờ đối chiếu: ${entries.length - rec})`,
          }),
          new Paragraph({
            text: 'Chế độ SHADOW — thực nghiệm đo lường. Điểm số mô hình chưa hiệu chuẩn, không phải xác suất trúng.',
          }),
          new Paragraph({ text: 'Danh sách mô phỏng (mới nhất trước)', heading: HeadingLevel.HEADING_1 }),
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [headerRow, ...dataRows],
          }),
          new Paragraph({ text: 'Tổng kết theo mô hình (chỉ entry đã đối chiếu)', heading: HeadingLevel.HEADING_1 }),
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [
              new TableRow({
                children: ['Mô hình', 'Số kỳ', 'Hits', 'Precision TB', 'Baseline TB'].map((h) =>
                  cell(h, true),
                ),
              }),
              ...summaryRows,
            ],
          }),
          new Paragraph({
            text: 'Cách đọc: precision trung bình so với baseline ngẫu nhiên trên cùng các kỳ. Với xổ số ngẫu nhiên độc lập, kỳ vọng hai con số này bám sát nhau khi đủ mẫu; chênh lệch trên mẫu nhỏ chưa đủ kết luận mô hình vượt trội.',
          }),
        ],
      },
    ],
  });

  const blob = await Packer.toBlob(doc);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
