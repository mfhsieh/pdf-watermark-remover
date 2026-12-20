/**
 * @fileoverview 核心純函式單元測試（使用 Node 內建 node:test，零額外依賴）
 * 涵蓋：maskContentStream、詞邊界比對、analyzeTextBlocks、OCG 深度計數、設定 clamp 與驗證。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import * as PDFLib from 'pdf-lib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function createSandbox() {
    const store = new Map();
    const localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
        clear: () => store.clear(),
    };

    const sandbox = {
        console: { ...console, warn: () => {} },
        PDFLib,
        localStorage,
        window: {},
        setTimeout,
        Uint8Array,
        Array,
        Set,
        Map,
        WeakMap,
        RegExp,
        Math,
        Number,
        parseFloat,
        parseInt,
        isNaN,
        String,
        Boolean,
        JSON,
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);

    for (const rel of ['js/utils.js', 'js/config.js', 'js/pdf-cleaner.js']) {
        const code = fs.readFileSync(path.join(rootDir, rel), 'utf8');
        vm.runInContext(code, sandbox, { filename: rel });
    }

    // 暴露 let/const 全域變數存取介面供測試讀取
    vm.runInContext(
        `
        this.__getState = () => ({
            WATERMARK_KEY_KEYWORDS,
            WATERMARK_CONTENT_KEYWORDS,
            FINAL_CONTENT_KEYWORDS,
            TRANSPARENCY_THRESHOLD,
            HEURISTIC_THRESHOLD,
            LARGE_TEXT_SIZE_THRESHOLD,
            currentRebuildErrors,
            currentResidualWarnings,
            DEFAULT_KEY_KEYWORDS,
        });
        this.__resetRebuildErrors = () => {
            currentRebuildErrors = 0;
            currentResidualWarnings = 0;
        };
        `,
        sandbox
    );

    return sandbox;
}

test('maskContentStream: preserves exact length and masks literals, hex, comments, and inline images', () => {
    const ctx = createSandbox();
    const input = [
        '% /Fm0 Do comment',
        'BT /F1 12 Tf (/Fm0 Do (nested \\) Q) BT) Tj <48656C6C6F> Tj ET',
        'q /BIG Do BI /W 3 /H 1 /CS /RGB /BPC 8 ID /Fm0 Do watermark EI /Fm0 Do Q',
        '/Artifact <</Subtype /Watermark>> BDC EMC',
    ].join('\n');

    const masked = ctx.maskContentStream(input);
    assert.equal(masked.length, input.length, '遮罩後長度必須與原文完全一致');
    assert.ok(!masked.includes('comment'), '註解內容應被遮罩');
    assert.ok(!masked.includes('nested'), '字面字串內部應被遮罩');
    assert.ok(!masked.includes('48656C6C6F'), 'hex 字串內部應被遮罩');
    assert.ok(!masked.includes('watermark'), 'inline image 內容應被遮罩');
    assert.ok(masked.includes('/BIG Do'), '/BIG 不應誤觸發 BI inline image');
    assert.ok(masked.includes('<</Subtype /Watermark>>'), 'PDF 字典 <<...>> 不應被當成 hex 遮罩');
    // 應只剩下真正位於指令區的 1 個 /Fm0 Do
    const fmMatches = masked.match(/\/Fm0\s+Do\b/g) || [];
    assert.equal(fmMatches.length, 1);

    // 名稱 token (/BI, /Q, /EMC) 不得誤觸發 inline image 或算符
    const nameTokenStream = 'q /BI Do /Q gs /EMC Do Q';
    const maskedNames = ctx.maskContentStream(nameTokenStream);
    assert.equal(maskedNames, nameTokenStream, '/BI /Q /EMC 不應被當成 inline image 或算符遮罩');

    // 未閉合的 BI ... ID（找不到 EI）不應盲目遮罩到串流結尾，且多個無 EI token 不得 O(n²) 卡住
    const unclosedBi = 'BI /W 1 /H 1 ID abc '.repeat(50) + '/Fm0 Do';
    const maskedUnclosed = ctx.maskContentStream(unclosedBi);
    assert.ok(maskedUnclosed.includes('/Fm0 Do'), '未閉合的 inline image 不應把後續指令全部遮罩');

    // decodePdfNameHex 與 buildPdfNameRegexFragment：分隔符與空白僅允許 #XX 編碼，不跨 token 誤配
    assert.equal(ctx.decodePdfNameHex('Key#20Name'), 'Key Name');
    const frag = ctx.buildPdfNameRegexFragment('Key Name');
    const fragRe = new RegExp('/' + frag + '\\s+Do\\b');
    assert.equal(fragRe.test('/Key#20Name Do'), true);
    assert.equal(fragRe.test('/Key Name Do'), false, '空白在 PDF 名稱中只能以 #20 出現，不得跨 token 匹配');
});

test('isSuspectContentText & isSuspectKeyName: word boundary, inline image stripping, and default keys', () => {
    const ctx = createSandbox();
    const state = ctx.__getState();

    assert.ok(!state.DEFAULT_KEY_KEYWORDS.includes('wm'), '預設鍵名清單應移除 wm');
    assert.ok(!state.DEFAULT_KEY_KEYWORDS.includes('copy'), '預設鍵名清單應移除 copy');

    // 詞邊界：international 不應命中 internal；自訂 copy 不應命中 copyright
    assert.equal(ctx.isSuspectContentText('(international conference) Tj'), false);
    assert.equal(ctx.isSuspectContentText('(internal memo) Tj'), true);
    assert.equal(ctx.isSuspectContentText('(CONFIDENTIAL)Tj'), true);
    ctx.saveGlobalKeywords(['watermark'], ['copy'], 0.5, 0.8, 72);
    assert.equal(ctx.isSuspectContentText('(Copyright 2026) Tj'), false);
    assert.equal(ctx.isSuspectContentText('(DO NOT COPY) Tj'), true);
    ctx.saveGlobalKeywords(['watermark'], ['watermark', 'internal', 'confidential'], 0.5, 0.8, 72);

    // Inline image 內藏 watermark 不應誤判
    assert.equal(ctx.isSuspectContentText('BT (Hello) Tj ET\nBI /W 3 /H 1 /CS /RGB /BPC 8 ID watermark EI'), false);
    // 正文字面字串內出現 BI / ID / EI 單字不得被 stripInlineImages 誤切
    assert.equal(
        ctx.isSuspectContentText('BT (BI is Business Intelligence and ID is identity WATERMARK EI) Tj ET'),
        true
    );

    // 空關鍵字不得恆真
    ctx.saveGlobalKeywords([''], [''], 0.5, 0.8, 72);
    assert.equal(ctx.isSuspectKeyName('NormalForm'), false);
    assert.equal(ctx.isSuspectContentText('(Normal text) Tj'), false);
});

test('analyzeTextBlocks: handles Tm scaling, cm pre-multiply, negative Tf, hex Tj, and TJ with literal ]', () => {
    const ctx = createSandbox();

    // 1. Tf 12 + Tm 10x => effective 120 >= 72
    const r1 = ctx.analyzeTextBlocks('BT /F1 12 Tf 10 0 0 10 0 0 Tm (SCALED) Tj ET');
    assert.equal(r1.hits.length, 1);
    assert.ok(r1.maxEffectiveSize >= 119.9);

    // 2. Tf 100 + Tm 0.1x => effective 10 < 72
    const r2 = ctx.analyzeTextBlocks('BT /F1 100 Tf 0.1 0 0 0.1 0 0 Tm (SMALL) Tj ET');
    assert.equal(r2.hits.length, 0);

    // 3. 負 Tf -12 + Tm 10x + 字型名含點 /F1.0
    const r3 = ctx.analyzeTextBlocks('BT /F1.0 -12 Tf 10 0 0 10 0 0 Tm <4849> Tj ET');
    assert.equal(r3.hits.length, 1);

    // 4. 非等比 cm + 90 度旋轉驗證 pre-multiply 順序：
    // 先套用 CTM1 = scale(1, 10)，再套用 M2 = rotate(90 deg: [0, 1, -1, 0, 0, 0])
    // row-vector M2 * CTM1 = [0, 10, -1, 0, 0, 0] -> y 軸向量 (-1, 0) 長度為 1（若寫反成 CTM1*M2 會算出 10！）
    const r4 = ctx.analyzeTextBlocks('q 1 0 0 10 0 0 cm 0 1 -1 0 0 0 cm BT /F1 12 Tf (ROTATED) Tj ET Q');
    assert.equal(r4.hits.length, 0, 'cm pre-multiply 順序正確時，此例有效字級應為 12 而非 120');

    // 5. TJ 陣列內含字面 ']' 不得誤截
    const tjStream = 'BT /F1 100 Tf [(A]) -10 (B)] TJ ET';
    const r5 = ctx.analyzeTextBlocks(tjStream);
    assert.equal(r5.hits.length, 1);
    assert.equal(tjStream.slice(r5.hits[0].start, r5.hits[0].end), '[(A]) -10 (B)] TJ');

    // 6. Tf 跨 BT 保留（前一個 BT 或 BT 外設定的 Tf 應延續到下一個 BT）
    const crossBtStream = '/F1 100 Tf BT (CROSS_BT_WM) Tj ET';
    const r6 = ctx.analyzeTextBlocks(crossBtStream);
    assert.equal(r6.hits.length, 1, 'Tf 在 BT 外設定時仍應正確偵測');

    // 7. Tr 3（不可見 OCR 隱藏文字層）不得被當成巨型浮水印
    const ocrStream = 'BT /F1 120 Tf 3 Tr (INVISIBLE_OCR_TEXT) Tj 0 Tr (VISIBLE_BIG_WM) Tj ET';
    const r7 = ctx.analyzeTextBlocks(ocrStream);
    assert.equal(r7.hits.length, 1, '應跳過 Tr 3 不可見文字，僅命中 Tr 0 可見巨型文字');
    assert.ok(ocrStream.slice(r7.hits[0].start, r7.hits[0].end).includes('VISIBLE_BIG_WM'));

    // 8. /Q gs 單字母名稱不得干擾 q/Q 堆疊
    const slashQStream = 'q 10 0 0 10 0 0 cm /Q gs BT /F1 12 Tf (STILL_SCALED) Tj ET Q';
    const r8 = ctx.analyzeTextBlocks(slashQStream);
    assert.equal(r8.hits.length, 1, '/Q gs 不得誤觸發 Q 彈出 CTM 堆疊');
});

test('removeDeletedReferencesFromText: protects literals/comments, counts nested BDC/BMC/EMC, reports residuals', () => {
    const ctx = createSandbox();
    ctx.__resetRebuildErrors();

    const stream = [
        '% /Fm0 Do comment',
        'BT /F1 12 Tf (/Fm0 Do (Q) (BT)) Tj ET',
        'q /Fm0 Do Q',
        '/OC /OC0 BDC /Span BMC (WM1) Tj EMC /Artifact <</Subtype /Watermark>> BDC (WM2) Tj EMC EMC',
        'BT /F1 12 Tf (KEEP ME) Tj ET',
    ].join('\n');

    const res = ctx.removeDeletedReferencesFromText(stream, ['Fm0'], [], ['OC0'], false);
    assert.equal(res.modified, true);
    assert.ok(res.text.includes('% /Fm0 Do comment'), '註解不應被修改');
    assert.ok(res.text.includes('(/Fm0 Do (Q) (BT)) Tj'), '字面字串不應被修改');
    assert.ok(!res.text.includes('q /Fm0 Do Q'), '真實的 /Fm0 Do 應被移除');
    assert.ok(!res.text.includes('WM1') && !res.text.includes('WM2'), '巢狀 BDC/BMC OCG 內容應完整移除');
    assert.ok(res.text.includes('(KEEP ME) Tj'), 'OCG 後續正文應保留');
    assert.equal(ctx.__getState().currentRebuildErrors, 0);

    // 測試未配對的殘留 OCG BDC 與字典形式 /OC <<...>> BDC 計入 residualWarnings（而非 rebuildErrors）
    ctx.__resetRebuildErrors();
    ctx.removeDeletedReferencesFromText('/OC /OC0 BDC (UNCLOSED)', [], [], ['OC0'], false);
    assert.equal(ctx.__getState().currentRebuildErrors, 0);
    assert.equal(ctx.__getState().currentResidualWarnings, 1, '未閉合的 OCG BDC 應計入 residualWarnings');

    // 測試 #XX 編碼鍵名可被正確刪除，且 /EMC 名稱不干擾 OCG 深度計數
    ctx.__resetRebuildErrors();
    const hexKeyRes = ctx.removeDeletedReferencesFromText(
        'q /Key#20Name Do Q\n/OC /OC0 BDC /EMC Do (WM) Tj EMC (AFTER) Tj',
        ['Key Name'],
        [],
        ['OC0'],
        false
    );
    assert.ok(!hexKeyRes.text.includes('/Key#20Name Do'), '#20 編碼鍵名應被正確刪除');
    assert.ok(!hexKeyRes.text.includes('(WM) Tj'), '/EMC 名稱不應干擾 OCG BDC 深度計數');
    assert.ok(hexKeyRes.text.includes('(AFTER) Tj'), 'OCG 後續正文應保留');
    assert.equal(ctx.__getState().currentResidualWarnings, 0);
});

test('config validation: clamps thresholds, falls back on malformed localStorage, and gently migrates legacy defaults', () => {
    const ctx = createSandbox();

    // 測試 v2.5.4 舊預設清單（含 wm, copy）溫和遷移
    ctx.localStorage.setItem(
        'WATERMARK_KEY_KEYWORDS',
        JSON.stringify([
            'watermark',
            'confidential',
            'draft',
            'sample',
            'internal',
            'authorized',
            'evaluation',
            'wm',
            'copy',
            'trial',
            'demo',
        ])
    );
    ctx.loadGlobalKeywords();
    let st = ctx.__getState();
    assert.ok(!st.WATERMARK_KEY_KEYWORDS.includes('wm') && !st.WATERMARK_KEY_KEYWORDS.includes('copy'));

    // 使用者自訂清單（刻意保留 wm）不得被覆蓋
    ctx.localStorage.setItem('WATERMARK_KEY_KEYWORDS', JSON.stringify(['watermark', 'wm']));
    ctx.loadGlobalKeywords();
    st = ctx.__getState();
    assert.deepEqual(Array.from(st.WATERMARK_KEY_KEYWORDS), ['watermark', 'wm']);

    ctx.saveGlobalKeywords(['watermark', '  '], ['draft'], 5.0, -0.5, 0);
    st = ctx.__getState();
    assert.equal(st.TRANSPARENCY_THRESHOLD, 1);
    assert.equal(st.HEURISTIC_THRESHOLD, 0);
    assert.equal(st.LARGE_TEXT_SIZE_THRESHOLD, 1);
    assert.deepEqual(Array.from(st.WATERMARK_KEY_KEYWORDS), ['watermark']);

    // 模擬損壞的 localStorage（非字串陣列）
    ctx.localStorage.setItem('WATERMARK_KEY_KEYWORDS', JSON.stringify([123, null]));
    ctx.localStorage.setItem('TRANSPARENCY_THRESHOLD', '999');
    ctx.loadGlobalKeywords();
    st = ctx.__getState();
    assert.ok(st.WATERMARK_KEY_KEYWORDS.includes('watermark'), '型別不符應回退預設鍵名清單');
    assert.equal(st.TRANSPARENCY_THRESHOLD, 1, '讀取時同樣應 clamp 門檻值');
});
