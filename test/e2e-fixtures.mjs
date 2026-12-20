/**
 * @fileoverview 合成測試 PDF (T01–T14) 端到端驗證腳本（file:// 本地離線模式）
 * 執行方式：npm run test:fixtures
 */
import puppeteer from 'puppeteer';
import path from 'path';
import fs from 'fs';
import os from 'os';
import assert from 'assert/strict';
import { fileURLToPath } from 'url';
import { PDFDocument, PDFName, PDFArray, PDFRawStream, decodePDFRawStream } from 'pdf-lib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const fixturesDir = path.resolve(__dirname, 'fixtures');
const indexUrl = 'file://' + path.resolve(rootDir, 'index.html');

function getAllDecodedStreamsText(doc) {
    let all = '';
    for (const page of doc.getPages()) {
        const contents = page.node.lookup(PDFName.of('Contents'));
        const streams = [];
        if (contents instanceof PDFArray) {
            for (let i = 0; i < contents.size(); i++) {
                streams.push(doc.context.lookup(contents.get(i)));
            }
        } else if (contents instanceof PDFRawStream) {
            streams.push(contents);
        }
        for (const s of streams) {
            if (s instanceof PDFRawStream) {
                try {
                    const decoded = decodePDFRawStream(s);
                    decoded.reset();
                    const bytes = decoded.getBytes();
                    all += Buffer.from(bytes).toString('latin1') + '\n';
                } catch {
                    all += Buffer.from(s.contents || []).toString('latin1') + '\n';
                }
            }
        }
    }
    return all;
}

async function uploadAndScan(page, fixtureName) {
    const filePath = path.join(fixturesDir, fixtureName);
    const fileInput = await page.$('#fileInput');
    await fileInput.uploadFile(filePath);
    await page.waitForFunction(
        (expectedName) => {
            const btn = document.getElementById('processButton');
            const status = document.getElementById('status');
            return (
                btn &&
                !btn.classList.contains('hidden') &&
                status &&
                status.textContent.includes(expectedName) &&
                status.textContent.includes('掃描完成')
            );
        },
        { timeout: 15000 },
        fixtureName
    );
    return await page.evaluate(() => ({
        forms: Array.from(detectedFormXObjects.entries()).map(([k, v]) => ({
            key: k,
            keyName: v.keyName,
            pages: v.pages,
            drawnPages: v.drawnPages,
            isHeuristic: !!v.isHeuristic,
            isHeuristicAutoSelect: !!v.isHeuristicAutoSelect,
        })),
        formsToDestroy: [...formXObjectsToDestroy],
        imagesToDestroy: [...imagesToDestroy],
        annotsToDestroy: [...annotsToDestroy],
        directContents: Array.from(detectedDirectContents.entries()).map(([k, v]) => ({
            key: k,
            page: v.page,
            streamCount: v.streamCount,
            keywordMatched: v.keywordMatched,
        })),
        directContentsToDestroy: [...directContentsToDestroy],
        textBlocksToDestroy: [...textBlocksToDestroy],
        ocgsToDestroy: [...ocgsToDestroy],
        extGStates: Array.from(detectedExtGStates.entries()).map(([k, v]) => ({
            key: k,
            keyName: v.keyName,
            pages: v.pages,
            fillOpacity: v.fillOpacity,
        })),
        extGStatesToDestroy: [...extGStatesToDestroy],
    }));
}

async function runCleanAndDownload(page) {
    await page.click('#processButton');
    await page.waitForFunction(
        () => {
            const link = document.getElementById('downloadLink');
            const area = document.getElementById('downloadArea');
            return area && !area.classList.contains('hidden') && link && link.href.startsWith('blob:');
        },
        { timeout: 30000 }
    );
    const b64 = await page.evaluate(async () => {
        const href = document.getElementById('downloadLink').href;
        const res = await fetch(href);
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin);
    });
    const statusText = await page.evaluate(() => document.getElementById('status').textContent);
    return { bytes: new Uint8Array(Buffer.from(b64, 'base64')), statusText };
}

async function main() {
    console.log('🚀 開始執行合成測試 Fixtures (T01–T14) 端到端驗證（file:// 離線模式）...\n');
    const browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
        const page = await browser.newPage();
        const externalRequests = [];
        await page.setRequestInterception(true);
        page.on('request', (req) => {
            const url = req.url();
            if (url.startsWith('http://') || url.startsWith('https://')) {
                externalRequests.push(url);
                req.abort();
            } else {
                req.continue();
            }
        });
        page.on('pageerror', (err) => {
            throw new Error(`Browser pageerror: ${err.message}`);
        });
        await page.goto(indexUrl, { waitUntil: 'networkidle0' });

        // T01: 繼承 Resources + Form 浮水印 + Stamp 註解
        {
            const scan = await uploadAndScan(page, 'T01-inherited-resources.pdf');
            assert.equal(scan.formsToDestroy.length, 1, 'T01 應偵測並預選繼承的 WatermarkForm');
            assert.equal(scan.annotsToDestroy.length, 1, 'T01 應偵測並預選 Stamp 註解');
            const { bytes } = await runCleanAndDownload(page);
            const doc = await PDFDocument.load(bytes);
            const p = doc.getPage(0);
            assert.equal(p.node.lookup(PDFName.of('Annots')), undefined, 'T01 Stamp 註解應已移除');
            const text = getAllDecodedStreamsText(doc);
            assert.ok(!text.includes('/WatermarkForm Do'), 'T01 /WatermarkForm Do 應已移除');
            assert.ok(text.includes('Body text on inherited resources page'), 'T01 正文應保留');
            console.log('✅ T01-inherited-resources.pdf 通過');
        }

        // T02: 單串流含 copyright / internal / 內部 -> 不自動預選
        {
            const scan = await uploadAndScan(page, 'T02-single-stream-text.pdf');
            assert.equal(scan.directContents.length, 1);
            assert.equal(scan.directContents[0].streamCount, 1);
            assert.equal(scan.directContents[0].keywordMatched, true);
            assert.equal(scan.directContentsToDestroy.length, 0, 'T02 單串流不得自動勾選');
            console.log('✅ T02-single-stream-text.pdf 通過');
        }

        // T03: 多串流獨立 CONFIDENTIAL -> 自動預選並清除，正文保留
        {
            const scan = await uploadAndScan(page, 'T03-multi-stream-confidential.pdf');
            assert.equal(scan.directContentsToDestroy.length, 1, 'T03 多串流 CONFIDENTIAL 應自動預選');
            const { bytes } = await runCleanAndDownload(page);
            const doc = await PDFDocument.load(bytes);
            const text = getAllDecodedStreamsText(doc);
            assert.ok(!text.includes('CONFIDENTIAL'), 'T03 CONFIDENTIAL 應已清除');
            assert.ok(text.includes('Normal body paragraph'), 'T03 正文串流應保留');
            console.log('✅ T03-multi-stream-confidential.pdf 通過');
        }

        // T04: inline image 內藏 watermark -> 不誤判
        {
            const scan = await uploadAndScan(page, 'T04-inline-image.pdf');
            assert.equal(scan.directContents[0].keywordMatched, false, 'T04 inline image 不應誤判關鍵字');
            assert.equal(scan.directContentsToDestroy.length, 0);
            console.log('✅ T04-inline-image.pdf 通過');
        }

        // T05: 縮放巨型文字 (Page 1 & 3 預選並清除；Page 2 不預選)
        {
            const scan = await uploadAndScan(page, 'T05-scaled-textblocks.pdf');
            assert.deepEqual(scan.textBlocksToDestroy.sort(), ['page_0', 'page_2'], 'T05 應只預選第 1、3 頁');
            const { bytes } = await runCleanAndDownload(page);
            const doc = await PDFDocument.load(bytes);
            const text = getAllDecodedStreamsText(doc);
            assert.ok(text.includes('Normal text'), 'T05 第 1 頁正文應保留');
            assert.ok(!text.includes('SCALED WATERMARK'), 'T05 第 1 頁縮放巨型文字應已清除');
            assert.ok(text.includes('Small scaled title'), 'T05 第 2 頁縮小標題應保留');
            assert.ok(!text.includes('NEG TF WATERMARK'), 'T05 第 3 頁負 Tf 巨型文字應已清除');
            console.log('✅ T05-scaled-textblocks.pdf 通過');
        }

        // T06: 正文字面字串 (/Fm0 Do), (Q), (BT) 與 % 註解不被破壞
        {
            const scan = await uploadAndScan(page, 'T06-literal-strings-and-comments.pdf');
            assert.equal(scan.formsToDestroy.length, 1);
            const { bytes } = await runCleanAndDownload(page);
            const doc = await PDFDocument.load(bytes);
            const text = getAllDecodedStreamsText(doc);
            assert.ok(text.includes('(Literal text: /Fm0 Do and (Q) and (BT)) Tj'), 'T06 正文字面字串必須逐字保留');
            assert.ok(!text.includes('q /Fm0 Do Q'), 'T06 真實 /Fm0 Do 應已移除');
            console.log('✅ T06-literal-strings-and-comments.pdf 通過');
        }

        // T07: 巢狀 OCG BDC/BMC/EMC 完整移除
        {
            const scan = await uploadAndScan(page, 'T07-nested-ocg-bdc-bmc.pdf');
            assert.equal(scan.ocgsToDestroy.length, 1);
            const { bytes } = await runCleanAndDownload(page);
            const doc = await PDFDocument.load(bytes);
            const text = getAllDecodedStreamsText(doc);
            assert.ok(text.includes('Before OCG'), 'T07 OCG 前正文應保留');
            assert.ok(text.includes('After OCG must remain'), 'T07 OCG 後正文應保留');
            assert.ok(!text.includes('NESTED OCG WATERMARK') && !text.includes('INNER BDC'), 'T07 OCG 巢狀內容應全刪');
            assert.ok(!text.includes('EMC'), 'T07 不應殘留未配對 EMC');
            console.log('✅ T07-nested-ocg-bdc-bmc.pdf 通過');
        }

        // T08a: 2 頁信紙 logo -> 給高頻徽章但不自動預選
        {
            const scan = await uploadAndScan(page, 'T08a-2page-logo.pdf');
            assert.equal(scan.forms.length, 1);
            assert.equal(scan.forms[0].isHeuristic, true, 'T08a 應標記高頻徽章');
            assert.equal(scan.formsToDestroy.length, 0, 'T08a 總頁數 < 4 不應自動預選');
            console.log('✅ T08a-2page-logo.pdf 通過');
        }

        // T08b: 10 頁浮水印 Form（實際繪製）預選；未繪製資源不預選
        {
            const scan = await uploadAndScan(page, 'T08b-10page-watermark-and-unused.pdf');
            const drawn = scan.forms.find((f) => f.keyName.replace(/^\//, '') === 'FmDrawn');
            const unused = scan.forms.find((f) => f.keyName.replace(/^\//, '') === 'FmUnused');
            assert.equal(drawn.drawnPages.length, 10);
            assert.equal(unused.drawnPages.length, 0);
            assert.ok(scan.formsToDestroy.includes(drawn.key), 'T08b 實際繪製的高頻 Form 應自動預選');
            assert.ok(!scan.formsToDestroy.includes(unused.key), 'T08b 從未繪製的資源不得自動預選');
            console.log('✅ T08b-10page-watermark-and-unused.pdf 通過');
        }

        // T09: 同名不同 ref ExtGState + 間接 ca + inline ExtGState + 預覽
        {
            const scan = await uploadAndScan(page, 'T09-extgstate-ref-inline-indirect.pdf');
            assert.equal(scan.extGStates.length, 3, 'T09 應分別辨識頁面 GS0、巢狀 GS0 與 inline GSInline');
            assert.equal(scan.extGStatesToDestroy.length, 2, 'T09 應只預選間接 ca=0.3 與 inline ca=0.2');

            // 測試 ExtGState 預覽功能正常產出 Blob URL
            const previewUrl = await page.evaluate(
                async (k) => await generateExtGStatePreviewUrl(k),
                scan.extGStatesToDestroy[0]
            );
            assert.ok(previewUrl && previewUrl.startsWith('blob:'), 'T09 ExtGState 預覽應成功產出 Blob URL');

            const { bytes } = await runCleanAndDownload(page);
            const doc = await PDFDocument.load(bytes);
            const p = doc.getPage(0);
            const pageRes = p.node.lookup(PDFName.of('Resources'));
            const pageGs = doc.context.lookup(pageRes.get(PDFName.of('ExtGState')));
            assert.ok(!pageGs || !pageGs.has(PDFName.of('GS0')), 'T09 頁面層間接 ca=0.3 的 /GS0 應已移除');
            assert.ok(!pageGs || !pageGs.has(PDFName.of('GSInline')), 'T09 頁面層 inline ca=0.2 的 /GSInline 應已移除');
            const xObjs = doc.context.lookup(pageRes.get(PDFName.of('XObject')));
            const nestedForm = doc.context.lookup(xObjs.get(PDFName.of('NestedForm')));
            const nestedGs = doc.context.lookup(
                doc.context.lookup(nestedForm.dict.get(PDFName.of('Resources'))).get(PDFName.of('ExtGState'))
            );
            assert.ok(nestedGs.has(PDFName.of('GS0')), 'T09 巢狀 Form 內同名不同 ref 的 /GS0 不應被誤刪');
            console.log('✅ T09-extgstate-ref-inline-indirect.pdf 通過');
        }

        // T10: 環狀 Form + DAG 共用巢狀 Form
        {
            const scan = await uploadAndScan(page, 'T10-cyclic-and-dag-forms.pdf');
            assert.equal(scan.formsToDestroy.length, 1, 'T10 環狀不當機且只選中 SharedWm');
            const { bytes, statusText } = await runCleanAndDownload(page);
            assert.ok(bytes.length > 0 && statusText.includes('已完成'), 'T10 清除應順利完成');
            const doc = await PDFDocument.load(bytes);
            const pageXObjs = doc.context.lookup(
                doc.getPage(0).node.lookup(PDFName.of('Resources')).get(PDFName.of('XObject'))
            );
            for (const pName of ['Parent1', 'Parent2']) {
                const parentForm = doc.context.lookup(pageXObjs.get(PDFName.of(pName)));
                const parentRes = doc.context.lookup(parentForm.dict.get(PDFName.of('Resources')));
                const innerXObjs = doc.context.lookup(parentRes.get(PDFName.of('XObject')));
                assert.ok(
                    !innerXObjs || !innerXObjs.has(PDFName.of('SharedWm')),
                    `T10 ${pName} 內的 SharedWm 應已移除`
                );
            }
            console.log('✅ T10-cyclic-and-dag-forms.pdf 通過');
        }

        // T11: 孤兒物件物理回收（透過瀏覽器本地 vendor/qpdf.js 跑 --qdf 檢查無殘留 secret）
        {
            await uploadAndScan(page, 'T11-orphan-cleanup.pdf');
            const { bytes } = await runCleanAndDownload(page);
            const qdfCheck = await page.evaluate(async (b64In) => {
                const bin = atob(b64In);
                const arr = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                const qpdf = await loadQpdfWasmModule();
                qpdf.FS.writeFile('/t11_in.pdf', arr);
                const rc = qpdf.callMain(['--qdf', '--object-streams=disable', '/t11_in.pdf', '/t11_qdf.pdf']);
                const out = qpdf.FS.readFile('/t11_qdf.pdf');
                qpdf.FS.unlink('/t11_in.pdf');
                qpdf.FS.unlink('/t11_qdf.pdf');
                let s = '';
                for (let i = 0; i < out.length; i++) s += String.fromCharCode(out[i]);
                return { rc, qdfStr: s };
            }, Buffer.from(bytes).toString('base64'));
            assert.ok(qdfCheck.rc === 0 || qdfCheck.rc === 3, `T11 qpdf --qdf 應成功 (rc=${qdfCheck.rc})`);
            assert.ok(!qdfCheck.qdfStr.includes('ORPHAN_WATERMARK_SECRET'), 'T11 孤兒物件文字應已物理清除');
            assert.ok(qdfCheck.qdfStr.includes('Keep this body'), 'T11 正文應保留');
            console.log('✅ T11-orphan-cleanup.pdf 通過');
        }

        // T12: OCG 含 Order / AS / Locked / 註解 OC / OCMD + qpdf --check 無警告
        {
            const scan = await uploadAndScan(page, 'T12-ocg-order-as-annot.pdf');
            assert.equal(scan.ocgsToDestroy.length, 1);
            const { bytes } = await runCleanAndDownload(page);
            const doc = await PDFDocument.load(bytes);
            assert.equal(doc.getPage(0).node.lookup(PDFName.of('Annots')), undefined, 'T12 綁定已刪 OCMD 的註解應移除');
            const text = getAllDecodedStreamsText(doc);
            assert.ok(!text.includes('OCMD LAYER WM'), 'T12 OCMD 圖層浮水印應清除');
            assert.ok(text.includes('Keep ContentLayer'), 'T12 ContentLayer 正文應保留');

            // 驗證 D.Order 已移除空的 WatermarkGroup，且 qpdf --check 通過
            const ocProps = doc.context.lookup(doc.catalog.get(PDFName.of('OCProperties')));
            const dDict = doc.context.lookup(ocProps.get(PDFName.of('D')));
            const orderArr = doc.context.lookup(dDict.get(PDFName.of('Order')));
            assert.equal(orderArr.size(), 1, 'T12 D.Order 應移除空的 WatermarkGroup，僅保留 ContentLayer');

            const checkRc = await page.evaluate(async (b64In) => {
                const bin = atob(b64In);
                const arr = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                const qpdf = await loadQpdfWasmModule();
                qpdf.FS.writeFile('/t12_check.pdf', arr);
                const rc = qpdf.callMain(['--check', '/t12_check.pdf']);
                qpdf.FS.unlink('/t12_check.pdf');
                return rc;
            }, Buffer.from(bytes).toString('base64'));
            assert.equal(checkRc, 0, `T12 qpdf --check 應無錯誤與警告 (rc=${checkRc})`);
            console.log('✅ T12-ocg-order-as-annot.pdf 通過');
        }

        // T13: 兩個巢狀 Form 共用同一間接 Resources 字典，兩者串流皆應清除 /WatermarkImg Do
        {
            const scan = await uploadAndScan(page, 'T13-shared-nested-resources.pdf');
            assert.equal(scan.imagesToDestroy.length, 1, 'T13 應偵測並預選 WatermarkImg');
            const { bytes } = await runCleanAndDownload(page);
            const doc = await PDFDocument.load(bytes);
            const pageXObjs = doc.context.lookup(
                doc.getPage(0).node.lookup(PDFName.of('Resources')).get(PDFName.of('XObject'))
            );
            for (const fName of ['OuterA', 'OuterB']) {
                const fStream = doc.context.lookup(pageXObjs.get(PDFName.of(fName)));
                const decoded = decodePDFRawStream(fStream);
                decoded.reset();
                const fText = Buffer.from(decoded.getBytes()).toString('latin1');
                assert.ok(!fText.includes('/WatermarkImg Do'), `T13 ${fName} 串流不應殘留 /WatermarkImg Do`);
                assert.ok(fText.includes(`(${fName}) Tj`), `T13 ${fName} 正文應保留`);
            }
            console.log('✅ T13-shared-nested-resources.pdf 通過');
        }

        // T14: 完全離線加密 PDF 解密＋清除流程驗證（動態加密 T11 後以密碼 test1234 離線解密）
        {
            const plainBytes = fs.readFileSync(path.join(fixturesDir, 'T11-orphan-cleanup.pdf'));
            const encB64 = await page.evaluate(async (b64In) => {
                const bin = atob(b64In);
                const arr = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
                const qpdf = await loadQpdfWasmModule();
                qpdf.FS.writeFile('/t14_plain.pdf', arr);
                const rc = qpdf.callMain([
                    '--encrypt',
                    'test1234',
                    'test1234',
                    '256',
                    '--',
                    '/t14_plain.pdf',
                    '/t14_enc.pdf',
                ]);
                if (rc !== 0 && rc !== 3) {
                    qpdf.FS.unlink('/t14_plain.pdf');
                    throw new Error('Failed to encrypt T14 fixture: rc=' + rc);
                }
                const out = qpdf.FS.readFile('/t14_enc.pdf');
                qpdf.FS.unlink('/t14_plain.pdf');
                qpdf.FS.unlink('/t14_enc.pdf');
                let s = '';
                for (let i = 0; i < out.length; i++) s += String.fromCharCode(out[i]);
                return btoa(s);
            }, plainBytes.toString('base64'));

            const encTmpPath = path.join(os.tmpdir(), `T14-encrypted-${Date.now()}.pdf`);
            fs.writeFileSync(encTmpPath, Buffer.from(encB64, 'base64'));
            try {
                const fileInput = await page.$('#fileInput');
                await fileInput.uploadFile(encTmpPath);
                await page.waitForSelector('#passwordModal.active', { timeout: 10000 });
                await page.type('#pdfPasswordInput', 'test1234');
                await page.click('#modalSubmitButton');
                await page.waitForFunction(
                    () => {
                        const btn = document.getElementById('processButton');
                        const status = document.getElementById('status');
                        return (
                            btn &&
                            !btn.classList.contains('hidden') &&
                            status &&
                            status.textContent.includes('密碼驗證成功') &&
                            status.textContent.includes('掃描完成')
                        );
                    },
                    { timeout: 15000 }
                );
                const { bytes } = await runCleanAndDownload(page);
                const doc = await PDFDocument.load(bytes);
                const text = getAllDecodedStreamsText(doc);
                assert.ok(text.includes('Keep this body'), 'T14 離線解密並清除後正文應保留');
                assert.ok(!text.includes('/WatermarkForm Do'), 'T14 離線解密後浮水印應已清除');
                console.log('✅ T14 離線加密 PDF 解密與清除通過');
            } finally {
                if (fs.existsSync(encTmpPath)) fs.unlinkSync(encTmpPath);
            }
        }

        // 斷言全程零外部網路請求（真正 100% 離線）
        assert.deepEqual(
            externalRequests,
            [],
            `離線模式不應發出任何外部網路請求，實際發出: ${externalRequests.join(', ')}`
        );
        console.log('✅ 離線零外部請求斷言通過');

        console.log('\n🎉 全部 15 項合成測試 Fixtures (T01–T14 + 離線斷言) 驗證通過！');
    } finally {
        await browser.close();
    }
}

main().catch((err) => {
    console.error('❌ Fixture E2E 失敗:', err);
    process.exit(1);
});
