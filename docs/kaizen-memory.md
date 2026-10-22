# Bộ nhớ kaizen của dự án — học từ nhật ký thật

> **Đây là "bộ nhớ" của dự án.** Phiên làm việc sau đọc file này TRƯỚC KHI đề xuất
> thay đổi mô hình. Mọi quyết định kaizen phải dựa trên nhật ký đối chiếu thật
> bên dưới, không dựa trên lý thuyết hay cảm giác. File này được cập nhật mỗi khi
> nhật ký tích lũy thêm bằng chứng đáng kể (thêm ~10 entry đã đối chiếu, hoặc khi
> một mô hình mới đi vào vòng lặp).

## Vòng lặp kaizen (bất biến)

1. **Lab kiểm định**: mô hình mới phải qua chia train/test theo thời gian +
   null check Monte Carlo (mục 6) trước khi vào Dự báo.
2. **Dự báo shadow**: train lại trên toàn bộ quá khứ trước ngày mục tiêu, lưu
   snapshot top-k TRƯỚC giờ quay. Cấm backfill dự báo vào kỳ đã qua.
3. **Đối chiếu**: sau quay, so với kết quả thật → hits / precision / baseline.
4. **Chắt lọc**: cập nhật file này — chỉ ghi kết luận khi đủ mẫu (xem ngưỡng dưới).
5. **Lặp lại**: thay đổi tiếp theo phải trả lời câu hỏi "nhật ký vừa dạy điều gì?".

## Kỷ luật không đổi (vi phạm là dừng kaizen)

- Chế độ SHADOW: nhật ký chỉ để đo lường, không dùng để quyết định.
- Điểm số mô hình CHƯA hiệu chuẩn — chỉ dùng để xếp hạng top-k, không gọi là
  "xác suất trúng".
- Kỷ luật thời gian: mô phỏng chỉ dùng dữ liệu trước ngày mục tiêu.
- Xổ số là các kỳ quay độc lập ngẫu nhiên — không có mô hình nào "dự đoán được".

## Ảnh chụp nhật ký thật — 22/10/2026 (15 entry, 15 đã đối chiếu)

| Mô hình | Số kỳ | Hits | Precision TB | Baseline TB | Chênh lệch |
|---|---|---|---|---|---|
| MLP | 12 | 24 | 41.4% | 30.3% | +11.1pp |
| Tất cả (Borda) | 2 | 1 | 16.7% | 33.5% | −16.8pp |
| Tần suất | 1 | 7 | 46.7% | 40.0% | +6.7pp |

### Đọc đúng các con số này

- **MLP +11.1pp trên 12 kỳ CHƯA đủ kết luận vượt trội.** Mẫu nhỏ (12 kỳ, k=2–5),
  nhiều mô hình cùng được thử (multiple comparisons) — chênh lệch này nằm trong
  vùng nhiễu có thể. Cần thêm kỳ đối chiếu trước khi nói mô hình nào "tốt hơn".
- **Tần suất (n=1) và Tất cả (n=2) không có ý nghĩa thống kê** — chỉ ghi nhận,
  không so sánh.
- **Ngưỡng kaizen**: chỉ so sánh mô hình khi mỗi mô hình có ≥ 30 entry đã đối
  chiếu; dưới ngưỡng đó, mọi thay đổi mô hình đều là "thử nghiệm", không phải
  "cải tiến đã chứng minh".

## Bài học đã chắt lọc từ nhật ký thật

1. **Số 59 đứng hạng 1 gần như mọi kỳ MN tháng 10** (9/9 entry MLP Miền Nam
   đều chứa 59, nhiều kỳ ở hạng 1). Nguyên nhân đã xác minh: cửa sổ train 90
   ngày dịch chuyển 1 ngày giữa 2 kỳ liên tiếp → dữ liệu train trùng ~98% +
   seed cố định → top-k gần như không đổi. **Đây là tính ì của mô hình, không
   phải tín hiệu "59 sắp ra".** Người dùng thấy 59-42 lặp lại liên tiếp là vì vậy.
2. **Số 42 xuất hiện ở 2 kỳ gần nhất (16/10, 22/10)** sau thời gian dài vắng mặt
   trong top-k — minh họa cho tính ì ngược: khi cửa sổ trượt đủ xa, hạng có thể
   đổi, nhưng đổi chậm và không báo trước.
3. **Bộ số trùng kỳ gần là hành vi đúng, không phải treo máy** (đã ghi chú trong
   UI trang Dự báo từ 06/10).
4. **Mô hình không "nhảy số" giả tạo**: không được thêm nhiễu hay đổi seed chỉ
   để bộ số trông khác — đó là gian lận đo lường.

## Mô hình đang trong vòng lặp (22/10/2026)

- Đã nối Lab → Dự báo: mlp, freq, graph, all (Borda), bag, sub, soft, hard,
  blend, gb. Xem bảng mapping ở Lab mục 8.
- Chỉ phân tích trong Lab (không phải mô hình dự báo): PCA, K-means, EFA, LDA
  (LDA làm mô hình dự báo cần 100 bài toán nhị phân — quá nặng).
- Tính năng giải thích: trang Dự báo hiện "Vì sao mô hình chọn các số này?" bên
  nút Lưu (điểm + hạng + căn cứ từng số: tần suất gần, gradient × input cho
  MLP, PageRank + hàng xóm cho graph, hạng thành phần cho ensemble).
- Export nhật ký: .txt / .md / .docx từ mục 2 trang Dự báo.

## Mục tiêu cuối cùng (định nghĩa vận hành)

"Tiệm cận tỷ lệ dự đoán đúng cao nhất" = **precision@k cao nhất TRÊN NHẬT KÝ
ĐỐI CHIẾU THẬT, với đủ mẫu để tin được (≥ 30 kỳ/mô hình), và cao hơn baseline
ngẫu nhiên một cách có ý nghĩa thống kê** — không phải một con số hứa trước,
không phải precision trên tập train hay trên mô phỏng Monte Carlo.
