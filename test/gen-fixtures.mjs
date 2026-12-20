/**
 * @fileoverview 產生合成測試 PDF Fixtures (T01–T12) 至 test/fixtures/
 * 執行方式：node test/gen-fixtures.mjs
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFString, PDFNumber, StandardFonts } from 'pdf-lib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const fixturesDir = path.resolve(__dirname, 'fixtures');

fs.mkdirSync(fixturesDir, { recursive: true });

async function saveFixture(name, pdfDoc) {
    // 固定時間戳，避免重跑產生器造成無意義的二進位 diff
    const fixedDate = new Date(0);
    pdfDoc.setCreationDate(fixedDate);
    pdfDoc.setModificationDate(fixedDate);
    const bytes = await pdfDoc.save();
    const outPath = path.join(fixturesDir, name);
    fs.writeFileSync(outPath, bytes);
    console.log(`✅ Generated ${name} (${bytes.length} bytes)`);
}

function makeFormStream(pdfDoc, contentStr, resourcesObj = null, bbox = [0, 0, 200, 100]) {
    const dict = {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: bbox,
    };
    if (resourcesObj) {
        dict.Resources = resourcesObj;
    }
    const stream = pdfDoc.context.stream(contentStr, dict);
    return pdfDoc.context.register(stream);
}

function makeTinyImageStream(pdfDoc, extraBytes = []) {
    // 1x1 RGB raw image (3 bytes)
    const data = new Uint8Array([255, 0, 0, ...extraBytes]);
    const stream = pdfDoc.context.stream(data, {
        Type: 'XObject',
        Subtype: 'Image',
        Width: 1,
        Height: 1,
        ColorSpace: 'DeviceRGB',
        BitsPerComponent: 8,
    });
    return pdfDoc.context.register(stream);
}

// T01: Resources 繼承自 Pages 樹＋Form 浮水印＋Stamp 註解
async function genT01() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);
    const fontRef = font.ref;
    const wmFormRef = makeFormStream(
        doc,
        'BT /F1 48 Tf 50 400 Td (WATERMARK) Tj ET',
        doc.context.obj({ Font: { F1: fontRef } })
    );

    // 建立包含 Font 與 WatermarkForm 的 Resources，只放在 Parent Pages 節點、不在 Page 上
    const inheritedRes = doc.context.obj({
        Font: { F1: fontRef },
        XObject: { WatermarkForm: wmFormRef },
    });
    const parentRef = page.node.get(PDFName.of('Parent'));
    const parentPages = doc.context.lookup(parentRef);
    parentPages.set(PDFName.of('Resources'), inheritedRes);
    page.node.delete(PDFName.of('Resources'));

    // 在頁面內容寫入正文與 /WatermarkForm Do
    const bodyStream = doc.context.register(
        doc.context.stream('BT /F1 12 Tf 50 700 Td (Body text on inherited resources page.) Tj ET')
    );
    const drawWmStream = doc.context.register(doc.context.stream('\nq /WatermarkForm Do Q\n'));
    page.node.set(PDFName.of('Contents'), doc.context.obj([bodyStream, drawWmStream]));

    // 加入 Stamp 註解
    const stampAnnot = doc.context.register(
        doc.context.obj({
            Type: 'Annot',
            Subtype: 'Stamp',
            Rect: [100, 100, 250, 150],
            Contents: PDFString.of('Draft Stamp'),
        })
    );
    page.node.set(PDFName.of('Annots'), doc.context.obj([stampAnnot]));

    await saveFixture('T01-inherited-resources.pdf', doc);
}

// T02: 單串流正文含 internal / 內部（驗證單串流守衛不自動預選）
async function genT02() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);

    const content = [
        'BT',
        '/F1 12 Tf',
        '50 700 Td',
        '(Company internal document and \xA4\xBA\xB3\xA1 note) Tj',
        'ET',
    ].join('\n');
    const contentRef = doc.context.register(doc.context.stream(content));
    page.node.set(PDFName.of('Contents'), contentRef);
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }));

    await saveFixture('T02-single-stream-text.pdf', doc);
}

// T03: 多串流，串流 0 正文，串流 1 獨立 CONFIDENTIAL 浮水印
async function genT03() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);

    const bodyStream = doc.context.register(doc.context.stream('BT /F1 12 Tf 50 700 Td (Normal body paragraph) Tj ET'));
    const wmStream = doc.context.register(doc.context.stream('BT /F1 48 Tf 100 400 Td (CONFIDENTIAL) Tj ET'));
    page.node.set(PDFName.of('Contents'), doc.context.obj([bodyStream, wmStream]));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }));

    await saveFixture('T03-multi-stream-confidential.pdf', doc);
}

// T04: 含 inline image，影像位元組內藏 watermark 字樣
async function genT04() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);

    const content = [
        'BT /F1 12 Tf 50 700 Td (Clean page with inline image) Tj ET',
        'q 10 0 0 10 50 600 cm',
        'BI /W 3 /H 1 /CS /RGB /BPC 8 ID watermark EI',
        'Q',
    ].join('\n');
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(content)));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }));

    await saveFixture('T04-inline-image.pdf', doc);
}

// T05: 巨型文字縮放測試（Tf 12 * Tm 10x / Tf 100 * Tm 0.1x / 旋轉 cm + 負 Tf）
async function genT05() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);

    // Page 1: Tf 12 + Tm 10x => effective 120 (應偵測並刪除)
    const p1 = doc.addPage([600, 800]);
    p1.node.set(
        PDFName.of('Contents'),
        doc.context.register(
            doc.context.stream(
                'BT /F1 12 Tf 1 0 0 1 50 700 Tm (Normal text) Tj ET\n' +
                    'BT /F1 12 Tf 10 0 0 10 100 400 Tm (SCALED WATERMARK) Tj ET'
            )
        )
    );
    p1.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }));

    // Page 2: Tf 100 + Tm 0.1x => effective 10 (不應預選)
    const p2 = doc.addPage([600, 800]);
    p2.node.set(
        PDFName.of('Contents'),
        doc.context.register(doc.context.stream('BT /F1 100 Tf 0.1 0 0 0.1 50 700 Tm (Small scaled title) Tj ET'))
    );
    p2.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref } }));

    // Page 3: 非等比 cm + 負 Tf -12 + Tm 10x => effective 120 (應偵測並刪除)
    const p3 = doc.addPage([600, 800]);
    p3.node.set(
        PDFName.of('Contents'),
        doc.context.register(
            doc.context.stream('q 1 0 0 1 0 0 cm BT /F1.0 -12 Tf 10 0 0 10 100 400 Tm (NEG TF WATERMARK) Tj ET Q')
        )
    );
    p3.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { 'F1.0': font.ref } }));

    await saveFixture('T05-scaled-textblocks.pdf', doc);
}

// T06: 正文含字面字串 (/Fm0 Do), (Q), (BT) 與 % 註解
async function genT06() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);

    const wmRef = makeFormStream(
        doc,
        'BT /F1 36 Tf 100 300 Td (WATERMARK) Tj ET',
        doc.context.obj({ Font: { F1: font.ref } })
    );

    const content = [
        '% /Fm0 Do comment should stay intact',
        'BT /F1 12 Tf 50 700 Td (Literal text: /Fm0 Do and (Q) and (BT)) Tj ET',
        'q /Fm0 Do Q',
    ].join('\n');
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(content)));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref }, XObject: { Fm0: wmRef } }));

    await saveFixture('T06-literal-strings-and-comments.pdf', doc);
}

// T07: 巢狀 BDC / BMC / EMC 的 OCG 浮水印
async function genT07() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);

    const ocgRef = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('WatermarkLayer') }));
    doc.catalog.set(
        PDFName.of('OCProperties'),
        doc.context.obj({
            OCGs: [ocgRef],
            D: { ON: [ocgRef], OFF: [], Order: [ocgRef] },
        })
    );

    const content = [
        'BT /F1 12 Tf 50 750 Td (Before OCG) Tj ET',
        '/OC /OC0 BDC',
        '  /Span BMC',
        '    BT /F1 36 Tf 100 400 Td (NESTED OCG WATERMARK) Tj ET',
        '  EMC',
        '  /Artifact <</Subtype /Watermark>> BDC',
        '    BT /F1 24 Tf 100 350 Td (INNER BDC) Tj ET',
        '  EMC',
        'EMC',
        'BT /F1 12 Tf 50 650 Td (After OCG must remain) Tj ET',
    ].join('\n');
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(content)));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font.ref }, Properties: { OC0: ocgRef } }));

    await saveFixture('T07-nested-ocg-bdc-bmc.pdf', doc);
}

// T08a: 2 頁信紙 logo（總頁數 < 4，高頻只給徽章不自動預選）
async function genT08a() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const logoRef = makeFormStream(
        doc,
        'BT /F1 14 Tf 10 10 Td (ACME Corp) Tj ET',
        doc.context.obj({ Font: { F1: font.ref } })
    );

    for (let i = 0; i < 2; i++) {
        const page = doc.addPage([600, 800]);
        page.node.set(
            PDFName.of('Contents'),
            doc.context.register(doc.context.stream(`q /Logo0 Do Q\nBT /F1 12 Tf 50 700 Td (Page ${i + 1}) Tj ET`))
        );
        page.node.set(
            PDFName.of('Resources'),
            doc.context.obj({ Font: { F1: font.ref }, XObject: { Logo0: logoRef } })
        );
    }

    await saveFixture('T08a-2page-logo.pdf', doc);
}

// T08b: 10 頁浮水印 Form（實際繪製 10/10）＋未繪製共用資源（0/10）
async function genT08b() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const drawnRef = makeFormStream(
        doc,
        'BT /F1 24 Tf 10 10 Td (REPEATED STAMP) Tj ET',
        doc.context.obj({ Font: { F1: font.ref } })
    );
    const unusedRef = makeFormStream(
        doc,
        'BT /F1 12 Tf 10 10 Td (NEVER DRAWN) Tj ET',
        doc.context.obj({ Font: { F1: font.ref } })
    );

    for (let i = 0; i < 10; i++) {
        const page = doc.addPage([600, 800]);
        page.node.set(
            PDFName.of('Contents'),
            doc.context.register(doc.context.stream(`q /FmDrawn Do Q\nBT /F1 12 Tf 50 700 Td (Page ${i + 1}) Tj ET`))
        );
        page.node.set(
            PDFName.of('Resources'),
            doc.context.obj({
                Font: { F1: font.ref },
                XObject: { FmDrawn: drawnRef, FmUnused: unusedRef },
            })
        );
    }

    await saveFixture('T08b-10page-watermark-and-unused.pdf', doc);
}

// T09: 同名不同 ref ExtGState + 間接 ca + inline ExtGState
async function genT09() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);

    const indirectCaRef = doc.context.register(PDFNumber.of(0.3));
    const pageGsRef = doc.context.register(doc.context.obj({ Type: 'ExtGState', ca: indirectCaRef, CA: 0.3 }));
    const nestedGsRef = doc.context.register(doc.context.obj({ Type: 'ExtGState', ca: 1.0, CA: 1.0 }));
    const inlineGsDict = doc.context.obj({ Type: 'ExtGState', ca: 0.2, CA: 0.2 });

    const nestedFormRef = makeFormStream(
        doc,
        'q /GS0 gs BT /F1 12 Tf 50 600 Td (Opaque nested text) Tj ET Q',
        doc.context.obj({ Font: { F1: font.ref }, ExtGState: { GS0: nestedGsRef } })
    );

    const content = [
        'q /GS0 gs BT /F1 36 Tf 100 400 Td (Semi-transparent text) Tj ET Q',
        'q /GSInline gs BT /F1 24 Tf 100 300 Td (Inline GS text) Tj ET Q',
        'q /NestedForm Do Q',
    ].join('\n');
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(content)));
    page.node.set(
        PDFName.of('Resources'),
        doc.context.obj({
            Font: { F1: font.ref },
            XObject: { NestedForm: nestedFormRef },
            ExtGState: { GS0: pageGsRef, GSInline: inlineGsDict },
        })
    );

    await saveFixture('T09-extgstate-ref-inline-indirect.pdf', doc);
}

// T10: 環狀 Form + DAG 共用巢狀 Form
async function genT10() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);

    // 環狀 Form: FormA <-> FormB
    const resA = doc.context.obj({ XObject: {} });
    const resB = doc.context.obj({ XObject: {} });
    const formARef = makeFormStream(doc, 'q /FormB Do Q', resA);
    const formBRef = makeFormStream(doc, 'q /FormA Do Q', resB);
    resA.lookup(PDFName.of('XObject')).set(PDFName.of('FormB'), formBRef);
    resB.lookup(PDFName.of('XObject')).set(PDFName.of('FormA'), formARef);

    // DAG 共用巢狀 Form
    const sharedWmRef = makeFormStream(
        doc,
        'BT /F1 24 Tf 10 10 Td (WATERMARK) Tj ET',
        doc.context.obj({ Font: { F1: font.ref } })
    );
    const parent1Ref = makeFormStream(doc, 'q /SharedWm Do Q', doc.context.obj({ XObject: { SharedWm: sharedWmRef } }));
    const parent2Ref = makeFormStream(doc, 'q /SharedWm Do Q', doc.context.obj({ XObject: { SharedWm: sharedWmRef } }));

    page.node.set(
        PDFName.of('Contents'),
        doc.context.register(
            doc.context.stream('q /Parent1 Do Q\nq /Parent2 Do Q\nBT /F1 12 Tf 50 700 Td (Body) Tj ET')
        )
    );
    page.node.set(
        PDFName.of('Resources'),
        doc.context.obj({
            Font: { F1: font.ref },
            XObject: { FormA: formARef, Parent1: parent1Ref, Parent2: parent2Ref },
        })
    );

    await saveFixture('T10-cyclic-and-dag-forms.pdf', doc);
}

// T11: 孤兒物件回收驗證（Form 含明確 secret 文字 + Image 浮水印）
async function genT11() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);

    const wmFormRef = makeFormStream(
        doc,
        'BT /F1 36 Tf 100 400 Td (ORPHAN_WATERMARK_SECRET) Tj ET',
        doc.context.obj({ Font: { F1: font.ref } })
    );
    const wmImgRef = makeTinyImageStream(doc);

    page.node.set(
        PDFName.of('Contents'),
        doc.context.register(
            doc.context.stream(
                'BT /F1 12 Tf 50 700 Td (Keep this body) Tj ET\nq /WatermarkForm Do Q\nq 100 0 0 100 50 50 cm /WatermarkImg Do Q'
            )
        )
    );
    page.node.set(
        PDFName.of('Resources'),
        doc.context.obj({
            Font: { F1: font.ref },
            XObject: { WatermarkForm: wmFormRef, WatermarkImg: wmImgRef },
        })
    );

    await saveFixture('T11-orphan-cleanup.pdf', doc);
}

// T12: OCG 含 Order（巢狀群組）/ AS / Locked / 註解 OC / OCMD
async function genT12() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);

    const wmOcgRef = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('WatermarkOCG') }));
    const bodyOcgRef = doc.context.register(doc.context.obj({ Type: 'OCG', Name: PDFString.of('ContentLayer') }));
    const ocmdRef = doc.context.register(doc.context.obj({ Type: 'OCMD', OCGs: [wmOcgRef] }));

    doc.catalog.set(
        PDFName.of('OCProperties'),
        doc.context.obj({
            OCGs: [wmOcgRef, bodyOcgRef],
            D: {
                ON: [wmOcgRef, bodyOcgRef],
                OFF: [],
                Locked: [wmOcgRef],
                Order: [[PDFString.of('WatermarkGroup'), wmOcgRef], bodyOcgRef],
                AS: [
                    {
                        Event: 'Print',
                        OCGs: [wmOcgRef],
                        Category: ['Print'],
                    },
                ],
            },
        })
    );

    const ocAnnotRef = doc.context.register(
        doc.context.obj({
            Type: 'Annot',
            Subtype: 'Text',
            Rect: [50, 50, 100, 100],
            Contents: PDFString.of('OCG bound annotation'),
            OC: ocmdRef,
        })
    );
    page.node.set(PDFName.of('Annots'), doc.context.obj([ocAnnotRef]));

    const content = [
        '/OC /MC0 BDC BT /F1 36 Tf 100 400 Td (OCMD LAYER WM) Tj ET EMC',
        '/OC /MC1 BDC BT /F1 12 Tf 50 700 Td (Keep ContentLayer) Tj ET EMC',
    ].join('\n');
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(content)));
    page.node.set(
        PDFName.of('Resources'),
        doc.context.obj({
            Font: { F1: font.ref },
            Properties: { MC0: ocmdRef, MC1: bodyOcgRef },
        })
    );

    await saveFixture('T12-ocg-order-as-annot.pdf', doc);
}

// T13: 兩個巢狀 Form 共用同一個間接 Resources 字典，皆繪製待刪 Image 浮水印
async function genT13() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([600, 800]);

    const wmImgRef = makeTinyImageStream(doc);
    const sharedResRef = doc.context.register(
        doc.context.obj({
            Font: { F1: font.ref },
            XObject: { WatermarkImg: wmImgRef },
        })
    );

    const outerARef = makeFormStream(doc, 'q /WatermarkImg Do Q\nBT /F1 12 Tf 10 10 Td (OuterA) Tj ET', sharedResRef);
    const outerBRef = makeFormStream(doc, 'q /WatermarkImg Do Q\nBT /F1 12 Tf 10 30 Td (OuterB) Tj ET', sharedResRef);

    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('q /OuterA Do Q\nq /OuterB Do Q\n')));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { OuterA: outerARef, OuterB: outerBRef } }));

    await saveFixture('T13-shared-nested-resources.pdf', doc);
}

async function main() {
    await genT01();
    await genT02();
    await genT03();
    await genT04();
    await genT05();
    await genT06();
    await genT07();
    await genT08a();
    await genT08b();
    await genT09();
    await genT10();
    await genT11();
    await genT12();
    await genT13();
    console.log('\n🎉 All fixtures generated in test/fixtures/');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
