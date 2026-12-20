# PDF 浮水印清除工具 - 前端 JavaScript 架構文件

本文件詳細記錄了 `js/` 目錄下的所有 JavaScript 模組之架構、分工作用以及核心邏輯。本專案採用 Vanilla JavaScript (ES6+) 開發，具備完整的 JSDoc 型別註釋與模組說明覆蓋率，並基於本地託管於 `vendor/` 的 `pdf-lib`、`pako`、`text-encoding` 與 `qpdf-wasm` 進行 100% 離線 PDF 結構解析與操作。

## 1. 架構總覽

整個前端應用程式被劃分為十個職責單一的模組檔案，以便於維護與擴充。系統的運作流程可概分為：
1. **設定與狀態初始化：** 載入全域關鍵字、門檻值（含區間 clamp 與舊版預設溫和遷移）與暫存變數。
2. **檔案讀取與掃描：** 讀取 PDF（必要時以本地 `qpdf-wasm` 解密），並於背景掃描可能的浮水印物件（支援父層 `Pages` 樹 `Resources` 繼承與實際 `Do` 繪製追蹤）。
3. **預覽與互動：** 顯示雙欄預覽窗格，並為全部七種清除策略提供個體即時預覽。
4. **核心清除、驗證與物理回收：** 根據使用者勾選，先透過 offset-preserving 遮罩器安全改寫內容串流、清理資源與 OCG 殘留參照，最後依「徹底清除」設定以 `qpdf-wasm` 重寫輸出以物理回收孤兒物件（含完整性驗證與自動回退）。

---

## 2. 檔案分工與說明

模組之間依 `index.html` 載入順序透過全域變數與函式進行協作，主要檔案列表如下：

| 檔案名稱 | 核心職責 | 說明 |
| :--- | :--- | :--- |
| `utils.js` | 核心判定與遮罩工具 | 提供 `maskContentStream`、`analyzeTextBlocks`、`buildPdfNameRegexFragment`、七大浮水印策略判定（`isSuspect...`）、二進位編解碼與 `WeakMap` 串流解碼快取。 |
| `config.js` | 全域設定與關鍵字 | 管理預設關鍵字（已移除易誤殺的 `wm`/`copy`）、UTF-16BE / Big5 雙編碼特徵編譯、localStorage 驗證／clamp 與舊版預設溫和遷移。 |
| `state.js` | 狀態與 QPDF 管理 | 集中管理記憶體暫存（解密快取、七大策略偵測 Map 與 `STRATEGY_REGISTRY`）、本地 `vendor/qpdf.js` 動態載入、解密 (`decryptWithQpdfWasm`)、孤兒物件回收 (`rewriteWithQpdfWasm`) 與異常重置。 |
| `ui.js` | DOM 選取與無障礙 | 集中宣告介面上的 DOM 元素常數，並負責全域無障礙 (a11y) 控制（Escape 鍵監聽、Modal 焦點陷阱與行動端捲動穿透防護）。 |
| `ui-modals.js` | 彈窗管理類別 | 將七大清除策略設定視窗封裝為 `WatermarkStrategyModal` 類別，包含極端門檻值警示與全部七大策略的物件即時預覽 (`openObjectPreview`)。 |
| `pdf-scanner.js` | 掃描與預覽引擎 | 負責載入與解密驗證、支援 `Resources` 繼承與 `visited` 防護的遞迴掃描、實際 `Do` 繪製頁數追蹤 (`collectDrawnXObjectRefs`)，以及各類物件預覽 Blob URL 生成。 |
| `pdf-cleaner.js` | 核心清除引擎 | 執行單頁與巢狀 Form 隔離複製的無損清除，透過遮罩器與深度計數安全移除參照，完整清理 OCG／OCMD／Pattern／Shading 殘留並執行事後殘留檢查。 |
| `app.js` | 流程控制與事件綁定 | 程式進入點。綁定點擊與拖曳上傳、Magic Number 驗證、觸發 `processPdf` 與可選 `rewriteWithQpdfWasm` 物理回收，並輸出前後對照預覽與下載連結。 |
| `polyfill-config.js` | 相容性補丁 (前綴) | 將 `window.TextEncoder` 與 `TextDecoder` 暫時設為 `undefined`，確保本地 `vendor/encoding*.js` 正常掛載。 |
| `polyfill-config-after.js` | 相容性補丁 (後置) | 在 `text-encoding` 載入完成後還原原生 `TextEncoder` 與 `TextDecoder`，避免影響 `pdf-lib`。 |

---

## 3. 七大核心清除策略

本系統針對 PDF 底層結構實作七種無損清除策略，且**全部七種策略皆支援即時預覽**：

1. **表單外部物件 (Form XObject)：** 支援巢狀遞迴掃描（含 `visited` 環狀防護）、以實際 `Do` 繪製頁數計算高頻（`< 4` 頁僅標徽章不自動預選），預覽與清除均以 `PDFRef` 為身分。
2. **影像外部物件 (Image XObject)：** 同樣以實際 `Do` 繪製頁數計算高頻與 `PDFRef` 識別，預覽優先取實際繪製頁並以 CTM 多邊形紅框標示。
3. **註解 (Annotation)：** 偵測 `Watermark`、`Stamp` 等註解；非陣列 `Annots` 採保守不誤刪守衛，即使頁面無 `Resources` 亦照常處理。
4. **頁面直接內容 (Direct Content)：** ASCII 關鍵字改採詞邊界比對並先剔除 inline image；單串流頁面命中僅列示並加註警告徽章、不自動勾選（跨頁共用串流若任一頁為單串流亦受守衛保護）。
5. **巨型文字區塊 (TextBlocks)：** 掃描、清除、預覽三處共用 `analyzeTextBlocks`，以正確 PDF `cm` pre-multiply 順序追蹤 CTM、`Tm`、跨 `BT` 保留的 `Tf`（取絕對值）與 `Tr`（自動排除 `Tr 3` 不可見 OCR 文字層）。
6. **選擇性內容群組 (OCG / 圖層)：** 改以 `BDC`/`BMC`/`EMC` 深度計數移除巢狀標記內容；全域清理 `OCProperties` 下 `ON`/`OFF`/`Locked`/`Order`（含空子群組）/`RBGroups`/`AS`/`Configs`，並處理註解 `/OC`、OCMD（區分 `AnyOn` 不過刪）、`Pattern` 與 `Shading`。
7. **延伸圖形狀態 (ExtGState)：** 身分改為 `PDFRef`（inline `PDFDict` 採穩定 fallback key），`ca`/`CA`/`BM` 先經 `lookup` 解析間接參照，並補齊移除半透明效果的全文件即時預覽。

---

## 4. 各檔案核心設計要點

### `utils.js`
- **`maskContentStream(text)`**：offset-preserving 遮罩器，將 `%` 註解、字面字串 `(...)`（含跳脫與巢狀括號）、十六進位字串 `<...>` 與合法 inline image (`BI...ID...EI`) 內容以等長空白取代，並排除 `/` 前綴避免 `/BI`、`/Q`、`/EMC` 等名稱 token 誤觸發；找不到合法 `EI` 時回傳 `-1` 不盲目遮罩至結尾。
- **`analyzeTextBlocks(rawStr, threshold, preMasked)`**：統一巨型文字判定，接受選填 `preMasked` 避免重複遮罩，精準支援 hex 字串、`TJ` 內含字面 `]`、負 `Tf`、跨 `BT` 字型狀態與排除 `Tr 3` OCR 層。
- **`buildPdfNameRegexFragment(cleanKey)`**：同時匹配字面 PDF 名稱與 `#XX` 十六進位編碼名稱。
- **`getDecodedStreamContents(stream)`**：導入 `WeakMap` 解碼快取 (`streamDecodeCache`)，避免重複 FlateDecode 開銷。

### `config.js`
- **`clampConfigNumber` / `sanitizeKeywordArray`**：對門檻值（透明度／高頻 `0–1`、巨型文字 `>= 1`）與關鍵字陣列做讀寫雙端驗證。
- **溫和遷移**：`loadGlobalKeywords()` 僅在偵測到 `localStorage` 與 v2.5.4 舊預設鍵名完全相同時，才自動遷移移除 `wm`、`copy`，不覆蓋使用者自訂清單。

### `state.js`
- **`STRATEGY_REGISTRY`**：七大策略的單一資料來源 (SSOT)，重置時採就地清空 (`clear()` / `length = 0`) 維持參照穩定。
- **`loadQpdfWasmModule()` / `decryptWithQpdfWasm()` / `rewriteWithQpdfWasm()`**：以動態 `<script src="vendor/qpdf.js">` 載入內嵌 WASM 的非 module 腳本（支援 `file://` 完全離線無 CORS 問題）；`rewriteWithQpdfWasm` 內建輸出非空、可解析與頁數一致驗證；`callMain` 若發生 WASM `abort` 會自動呼叫 `resetQpdfWasmModule()` 重置實例。

### `pdf-scanner.js`
- **`getPageResources(node)`**：沿 `Parent` 鏈向上繼承 `Resources`（含環狀防護），掃描、清除與預覽全面共用。
- **`collectDrawnXObjectRefs(scanDoc, page)`**：在遮罩後串流中遞迴追蹤實際 `Do` 繪製的 XObject（含巢狀 Form 可達性），供高頻判定與預覽頁選擇使用。
- **`createIsolatedPreviewDoc()`**：複製單頁預覽時自動補齊父層繼承 `Resources` 並還原原文件。
- **`generateOCGPreviewUrl()` / `generateExtGStatePreviewUrl()`**：直接複用 `processPdf`（傳入 `customDestroySets`），確保預覽與實際清除 100% 一致。

### `pdf-cleaner.js`
- **`processPdf(pdfDoc, options, customDestroySets)`**：傳入 `customDestroySets` 時未指定集合一律為空 `Set`；每頁先執行註解與 Direct Content，再 clone 繼承／自有 `Resources` 遞迴清理，巢狀 Form 的 `nestedRes` 亦先 clone 再寫回，避免共用資源字典導致第二個 Form 串流未清理。
- **`removeDeletedReferencesFromText()`**：所有參照刪除區間皆在 `maskContentStream` 結果上計算後倒序套回原文；完成後執行事後殘留檢查，明確區分 `rebuildErrors`（串流重構失敗）與 `residualWarnings`（可能殘留參照警告）。

### `ui-modals.js`、`ui.js`、`app.js`
- **`ui-modals.js`**：`WatermarkStrategyModal` 統一渲染七大策略設定視窗與即時預覽按鈕（Form／Image 預覽優先取實際繪製頁）；全域設定 Modal 於極端門檻值（透明度 `1`、高頻 `0`）即時顯示警示。
- **`ui.js`**：維護 DOM 快取、Escape 鍵處理、`inert` 焦點陷阱與行動端捲動穿透防護。
- **`app.js`**：串接上傳、掃描、`processPdf` 與條件式 `rewriteWithQpdfWasm`（當 `modifiedObjects > 0 || streamsModified > 0` 且「徹底清除」勾選時執行，失敗自動回退 `pdf-lib` 輸出）。
