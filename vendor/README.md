# Vendored Third-Party Libraries

為支援完全離線使用（包含解壓 zip 後以 `file://` 直接雙擊開啟 `index.html`）並收窄 CSP 移除外部 CDN 依賴，本專案將所有執行期第三方函式庫託管於此目錄。

| 檔案 | 套件與版本 | 授權 | 原始 SHA-384 (SRI) / 備註 |
|---|---|---|---|
| `pdf-lib.min.js` | `pdf-lib@1.17.1` | MIT | `sha384-weMABwrltA6jWR8DDe9Jp5blk+tZQh7ugpCsF3JwSA53WZM9/14PjS5LAJNHNjAI` |
| `pako.min.js` | `pako@2.1.0` | MIT AND Zlib | `sha384-rNlaE5fs9dGIjmxWDALQh/RBAaGRYT5ChrzHo6tRfgrZ36iRFAiquP5g41Jsv+0j` |
| `encoding-indexes.js` | `text-encoding@0.7.0` | Unlicense / Apache-2.0 | `sha384-35I7P//wj0Kh7Kr25/CARCixpda3YoU/Jwg7zyw2KDbAaq0F0HbJjTfe8ft35k8S` |
| `encoding.min.js` | `text-encoding@0.7.0` | Unlicense / Apache-2.0 | `sha384-YIBe49Arf5FbMEY8fRRGbqrc8vZBBVsCdIZChA2S98AG0Tc3ypkSPf9Je1lMYmVm` |
| `qpdf.js` | `qpdf-wasm-esm-embedded@1.1.1` | Apache-2.0 | 由上游 `qpdf.mjs`（內嵌 WASM）改裝為非 ES Module 腳本以支援 `file://` 動態 `<script>` 載入 |

## `qpdf.js` 改裝說明

為避免瀏覽器在 `file://` 協定下因 CORS 封鎖本地 `import('./vendor/qpdf.mjs')`，由上游 `qpdf-wasm-esm-embedded@1.1.1/qpdf.mjs` 僅做兩處最小轉換產出 `vendor/qpdf.js`：

1. 將開頭 `var _scriptDir = import.meta.url;` 改為 `var _scriptDir = (typeof document !== "undefined" && document.currentScript ? document.currentScript.src : "");`
2. 將結尾 `export default qpdf;` 改為註冊 `window.QPDF = qpdf` 與 `globalThis.QPDF = qpdf`。

## 第三方授權全文

上述所有內建函式庫之完整授權條款與修改聲明請參閱 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。
