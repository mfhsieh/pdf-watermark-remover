/**
 * @fileoverview 核心清除與置換引擎。
 * 負責在瀏覽器端直接操作 PDF 結構，運用「無損置換」與「空串流替換」技術，安全剝離各類浮水印物件，
 * 並主動清理殘留的參照指令，防止產出的 PDF 損毀。
 */

// ==========================================
// [PDF Processor Engine] 核心清除與置換引擎
// ==========================================

let currentRebuildErrors = 0;
let currentResidualWarnings = 0;

/**
 * 安全地從 PDFDict 資源字典中移除指定鍵值
 * 若原字典已被多頁共用，會先進行 clone 以隔離修改。
 *
 * @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {PDFDict} resources - 頁面的 Resources 字典
 * @param {PDFName} dictKey - 目標字典在 Resources 中的鍵名 (如 PDFName.of('XObject'))
 * @param {PDFDict} targetDict - 目標字典
 * @param {PDFRef|null} targetRef - 目標字典的參照物件 (如果有)
 * @param {PDFName[]} keysToRemove - 準備移除的鍵名陣列
 * @returns {void}
 */
function safeRemoveFromDictionary(pdfDoc, resources, dictKey, targetDict, targetRef, keysToRemove) {
    if (keysToRemove.length === 0) return;

    // 複製以確保安全修改 (單頁隔離)，避免破壞跨頁共用資源
    const dictToModify = targetDict.clone(pdfDoc.context);

    // 如果原先已經是個參照 (ref)，我們註冊一個新的參照以維持結構；反之則直接寫入字典
    if (targetRef) {
        resources.set(dictKey, pdfDoc.context.register(dictToModify));
    } else {
        resources.set(dictKey, dictToModify);
    }
    for (const key of keysToRemove) {
        dictToModify.delete(key);
    }
}

/**
 * 合併重疊或相鄰的區間陣列並依 start 升序回傳
 * @param {Array<{start: number, end: number}>} ranges - 待合併區間
 * @returns {Array<{start: number, end: number}>} 合併後的非重疊區間
 */
function mergeDeleteRanges(ranges) {
    if (ranges.length <= 1) return ranges;
    const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
        const prev = merged[merged.length - 1];
        const curr = sorted[i];
        if (curr.start <= prev.end) {
            if (curr.end > prev.end) prev.end = curr.end;
        } else {
            merged.push({ start: curr.start, end: curr.end });
        }
    }
    return merged;
}

/**
 * 在遮罩後文字上，以深度計數找出所有 `/OC /Key BDC ... EMC` 完整區間（同時計數巢狀 BDC 與 BMC）
 * @param {string} maskedText - 經 maskContentStream 遮罩後的文字
 * @param {string} cleanKey - 不含前綴斜線的 Properties 鍵名
 * @returns {Array<{start: number, end: number}>} 需刪除的完整區間清單
 */
function findOcgMarkedContentRanges(maskedText, cleanKey) {
    const ranges = [];
    const namePat = buildPdfNameRegexFragment(cleanKey);
    const startRegex = new RegExp('/OC\\s+/' + namePat + '\\s+BDC\\b', 'g');
    const tokenRegex = /(?<!\/)\b(BDC|BMC|EMC)\b/g;

    let match;
    while ((match = startRegex.exec(maskedText)) !== null) {
        const rangeStart = match.index;
        let depth = 1;
        tokenRegex.lastIndex = match.index + match[0].length;

        let tok;
        let rangeEnd = -1;
        while ((tok = tokenRegex.exec(maskedText)) !== null) {
            if (tok[1] === 'BDC' || tok[1] === 'BMC') {
                depth++;
            } else {
                depth--;
                if (depth === 0) {
                    rangeEnd = tok.index + tok[0].length;
                    break;
                }
            }
        }

        if (rangeEnd !== -1) {
            ranges.push({ start: rangeStart, end: rangeEnd });
            startRegex.lastIndex = rangeEnd;
        }
    }
    return ranges;
}

/**
 * 共用的字串置換輔助函式，用於從 Content Stream 中移除對已刪除資源的參照 (如 Do, gs, OCG)
 * 先透過 maskContentStream 遮罩字面字串、hex、註解與 inline image，再計算刪除區間套回原文，
 * 支援 PDF #XX 編碼鍵名；改寫完成後執行殘留參照事後檢查（計入 currentResidualWarnings）。
 *
 * @param {string} text - 原始內容串流文字
 * @param {string[]} deletedXObjKeys - 被刪除的 XObject 鍵名清單
 * @param {string[]} deletedExtGStateKeys - 被刪除的 ExtGState 鍵名清單
 * @param {string[]} deletedOcgKeys - 被刪除的 OCG 鍵名清單
 * @param {boolean} [removeLargeTextBlocks=false] - 是否清除巨型文字區塊
 * @param {string[]} [deletedShadingKeys=[]] - 被刪除的 Shading 鍵名清單
 * @param {string[]} [deletedPatternKeys=[]] - 被刪除的 Pattern 鍵名清單
 * @returns {{text: string, modified: boolean, removedTextBlockCount: number}} 置換結果
 */
function removeDeletedReferencesFromText(
    text,
    deletedXObjKeys,
    deletedExtGStateKeys,
    deletedOcgKeys,
    removeLargeTextBlocks = false,
    deletedShadingKeys = [],
    deletedPatternKeys = []
) {
    const masked = maskContentStream(text);
    const rangesToDelete = [];
    let removedTextBlockCount = 0;

    const collectRegexRanges = (regex) => {
        regex.lastIndex = 0;
        let m;
        while ((m = regex.exec(masked)) !== null) {
            rangesToDelete.push({ start: m.index, end: m.index + m[0].length });
        }
    };

    for (const key of deletedXObjKeys || []) {
        const cleanKey = key.startsWith('/') ? key.substring(1) : key;
        collectRegexRanges(new RegExp('/' + buildPdfNameRegexFragment(cleanKey) + '\\s+Do\\b', 'g'));
    }

    for (const key of deletedExtGStateKeys || []) {
        const cleanKey = key.startsWith('/') ? key.substring(1) : key;
        collectRegexRanges(new RegExp('/' + buildPdfNameRegexFragment(cleanKey) + '\\s+gs\\b', 'g'));
    }

    for (const key of deletedOcgKeys || []) {
        const cleanKey = key.startsWith('/') ? key.substring(1) : key;
        const ocgRanges = findOcgMarkedContentRanges(masked, cleanKey);
        rangesToDelete.push(...ocgRanges);
    }

    for (const key of deletedShadingKeys || []) {
        const cleanKey = key.startsWith('/') ? key.substring(1) : key;
        collectRegexRanges(new RegExp('/' + buildPdfNameRegexFragment(cleanKey) + '\\s+sh\\b', 'g'));
    }

    for (const key of deletedPatternKeys || []) {
        const cleanKey = key.startsWith('/') ? key.substring(1) : key;
        // 同時涵蓋 Colored Pattern (/P0 scn) 與 Uncolored Pattern (c1 [c2 c3 c4] /P0 scn)，避免留下懸空操作數
        collectRegexRanges(
            new RegExp(
                '(?:(?:[-+]?(?:\\d+\\.?\\d*|\\.\\d+)\\s+){1,4})?/' +
                    buildPdfNameRegexFragment(cleanKey) +
                    '\\s+(?:scn|SCN)\\b',
                'g'
            )
        );
    }

    if (removeLargeTextBlocks) {
        const analysis = analyzeTextBlocks(text, LARGE_TEXT_SIZE_THRESHOLD, masked);
        removedTextBlockCount = analysis.hits.length;
        for (const hit of analysis.hits) {
            rangesToDelete.push({ start: hit.start, end: hit.end });
        }
    }

    let newText = text;
    let modified = false;

    if (rangesToDelete.length > 0) {
        const merged = mergeDeleteRanges(rangesToDelete);
        // 倒序刪除，避免索引偏移，且不觸碰未命中區段的原始位元組
        for (let i = merged.length - 1; i >= 0; i--) {
            newText = newText.substring(0, merged[i].start) + newText.substring(merged[i].end);
        }
        modified = newText !== text;
    }

    // 事後檢查：偵測深度計數未能完整關閉的 OCG BDC 與未處理的字典形式 /OC <<...>> BDC
    if (deletedOcgKeys && deletedOcgKeys.length > 0) {
        const postMasked = maskContentStream(newText);
        for (const key of deletedOcgKeys) {
            const cleanKey = key.startsWith('/') ? key.substring(1) : key;
            if (new RegExp('/OC\\s+/' + buildPdfNameRegexFragment(cleanKey) + '\\s+BDC\\b').test(postMasked)) {
                console.warn(`事後檢查發現未閉合的 OCG 標記參照: /${cleanKey}`);
                currentResidualWarnings++;
            }
        }
        if (/\/OC\s*<<[\s\S]*?>>\s*BDC\b/.test(postMasked)) {
            console.warn('事後檢查發現未處理的字典形式 /OC <<...>> BDC');
            currentResidualWarnings++;
        }
    }

    return { text: newText, modified, removedTextBlockCount };
}

/**
 * 共用串流重構邏輯：解碼二進位串流，抹除已刪除資源的參照指令，並重構為新的 PDFRawStream。
 * 若內容有被修改，則回傳重構後的新串流與移除的巨型文字段數，否則回傳 null。
 * @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {PDFRawStream} stream - 原始二進位串流
 * @param {string[]} deletedXObjKeys - 被刪除的 XObject 鍵名清單
 * @param {string[]} deletedExtGStateKeys - 被刪除的 ExtGState 鍵名清單
 * @param {string[]} deletedOcgKeys - 被刪除的 OCG 鍵名清單
 * @param {boolean} [removeLargeTextBlocks=false] - 是否清除巨型文字區塊
 * @param {string[]} [deletedShadingKeys=[]] - 被刪除的 Shading 鍵名清單
 * @param {string[]} [deletedPatternKeys=[]] - 被刪除的 Pattern 鍵名清單
 * @returns {{stream: PDFRawStream, removedTextBlockCount: number}|null} 重構結果
 */
function rebuildStreamWithoutReferences(
    pdfDoc,
    stream,
    deletedXObjKeys,
    deletedExtGStateKeys,
    deletedOcgKeys,
    removeLargeTextBlocks = false,
    deletedShadingKeys = [],
    deletedPatternKeys = []
) {
    try {
        const bytes = getDecodedStreamContents(stream);
        const text = decodeBinaryToText(bytes);
        const result = removeDeletedReferencesFromText(
            text,
            deletedXObjKeys,
            deletedExtGStateKeys,
            deletedOcgKeys,
            removeLargeTextBlocks,
            deletedShadingKeys,
            deletedPatternKeys
        );

        if (result.modified) {
            const arr = encodeTextToBinary(result.text);

            // 如果環境有提供 pako，則重新對資料進行 zlib deflate 壓縮
            let finalData = arr;
            const newDict = stream.dict.clone(pdfDoc.context);
            if (typeof pako !== 'undefined') {
                try {
                    finalData = pako.deflate(arr);
                    newDict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
                } catch (e) {
                    console.warn('pako compression failed, falling back to uncompressed stream', e);
                    newDict.delete(PDFName.of('Filter'));
                }
            } else {
                newDict.delete(PDFName.of('Filter'));
            }

            // 重新由 pdfDoc.context.stream 打包時，pdf-lib 會自行處理長度，或者依賴無 Length
            newDict.delete(PDFName.of('Length'));
            return {
                stream: pdfDoc.context.stream(finalData, newDict),
                removedTextBlockCount: result.removedTextBlockCount,
            };
        }
    } catch (e) {
        console.error('Failed to rebuild stream', e);
        currentRebuildErrors++;
    }
    return null;
}

/**
 * 清理 content stream 中對已刪除資源的參考，防止 Acrobat Reader 報錯
 * @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {PDFPage} page - 頁面物件
 * @param {string[]} deletedXObjKeys - 被刪除的 XObject 鍵名清單
 * @param {string[]} deletedExtGStateKeys - 被刪除的 ExtGState 鍵名清單
 * @param {string[]} deletedOcgKeys - 被刪除的 OCG 鍵名清單
 * @param {boolean} [removeLargeTextBlocks=false] - 是否清除巨型文字區塊
 * @param {string[]} [deletedShadingKeys=[]] - 被刪除的 Shading 鍵名清單
 * @param {string[]} [deletedPatternKeys=[]] - 被刪除的 Pattern 鍵名清單
 * @returns {{removedTextBlockCount: number, streamsModified: number}} 清除統計
 */
function cleanContentStreams(
    pdfDoc,
    page,
    deletedXObjKeys,
    deletedExtGStateKeys,
    deletedOcgKeys,
    removeLargeTextBlocks = false,
    deletedShadingKeys = [],
    deletedPatternKeys = []
) {
    const contentsKey = PDFName.of('Contents');
    const contentsRef = page.node.get(contentsKey);
    if (!contentsRef) return { removedTextBlockCount: 0, streamsModified: 0 };

    let totalRemovedTextBlocks = 0;
    let streamsModified = 0;

    /**
     * 內部輔助函式：處理單一內容串流，進行參照指令抹除與重新打包
     * @param {PDFRef} streamRef - 串流參照
     * @param {number|null} idxOrKey - 在陣列中的索引，或單一參照的 null
     * @param {PDFArray|null} contentsArray - 若有多個內容串流，此為父陣列
     * @returns {void}
     */
    const processStream = (streamRef, idxOrKey, contentsArray) => {
        const stream = pdfDoc.context.lookup(streamRef);
        if (stream instanceof PDFRawStream) {
            const rebuilt = rebuildStreamWithoutReferences(
                pdfDoc,
                stream,
                deletedXObjKeys,
                deletedExtGStateKeys,
                deletedOcgKeys,
                removeLargeTextBlocks,
                deletedShadingKeys,
                deletedPatternKeys
            );
            if (rebuilt && rebuilt.stream) {
                totalRemovedTextBlocks += rebuilt.removedTextBlockCount || 0;
                streamsModified += 1;
                const newRef = pdfDoc.context.register(rebuilt.stream);
                if (contentsArray) {
                    contentsArray.set(idxOrKey, newRef);
                } else {
                    page.node.set(contentsKey, newRef);
                }
            }
        }
    };

    const contentsObj = pdfDoc.context.lookup(contentsRef);
    if (contentsObj instanceof PDFArray) {
        for (let i = 0; i < contentsObj.size(); i += 1) {
            processStream(contentsObj.get(i), i, contentsObj);
        }
    } else {
        processStream(contentsRef, null, null);
    }
    return { removedTextBlockCount: totalRemovedTextBlocks, streamsModified };
}

/**
 * 核心重構清除引擎：遍歷 PDF 物件樹並執行浮水印置換
 *
 * 為了防止直接刪除 PDF 字典物件導致內部資源樹引用斷裂（引發 PDF 檔損毀打不開），
 * 本清除引擎採用「無損清除技術」—— 將需要清除的物件從資源字典中移除，
 * 並主動清理 Content Stream 中的參照 (如 `Do`, `gs`)，確保 PDF 結構完整，防止 Acrobat Reader 報錯。
 * 同時執行單頁資源隔離複製，確保頁面間的修改不互相干擾。
 *
 * @param {PDFDocument} pdfDoc - pdf-lib 的 PDF 文件物件
 * @param {Object} options - 包含 7 大清理策略勾選狀態的布林值物件
 * @param {Object|null} [customDestroySets=null] - 可選的自訂待刪集合（供預覽模式隔離使用）
 * @returns {Promise<{modifiedObjects: number, streamsModified: number, rebuildErrors: number, residualWarnings: number}>} 處理統計結果
 */
async function processPdf(pdfDoc, options, customDestroySets = null) {
    let modifiedObjects = 0;
    let streamsModified = 0;
    currentRebuildErrors = 0;
    currentResidualWarnings = 0;

    // 若傳入 customDestroySets（如預覽模式），未指定的集合一律預設為空集合，避免意外回退全域清單
    const destroySets = customDestroySets
        ? {
              formXObjects: customDestroySets.formXObjects || new Set(),
              images: customDestroySets.images || new Set(),
              extGStates: customDestroySets.extGStates || new Set(),
              ocgs: customDestroySets.ocgs || new Set(),
              annots: customDestroySets.annots || new Set(),
              directContents: customDestroySets.directContents || new Set(),
              textBlocks: customDestroySets.textBlocks || new Set(),
          }
        : {
              formXObjects: new Set(formXObjectsToDestroy),
              images: new Set(imagesToDestroy),
              extGStates: new Set(extGStatesToDestroy),
              ocgs: new Set(ocgsToDestroy),
              annots: new Set(annotsToDestroy),
              directContents: new Set(directContentsToDestroy),
              textBlocks: new Set(textBlocksToDestroy),
          };

    // 全域 visited：因現行刪除集合（含 ExtGState ref/inline owner key）皆為全域唯一鍵，
    // 同一 Form XObject 在單次 processPdf 中只需遞迴清理一次，即可避免環狀參照與 DAG 重複計數。
    const visitedForms = new Set();

    // 累計巢狀 Form 串流改寫次數（供 GC 觸發與狀態回報使用）
    const formStreamStats = { streamsModified: 0 };

    // 針對全域 OCG (圖層) 進行徹底刪除（從 Catalog 中移除）
    if (options.removeOCG) {
        modifiedObjects += removeOCG(pdfDoc, destroySets.ocgs);
    }

    // 循序遍歷處理每一頁，確保修改的隔離性
    for (let pageIndex = 0; pageIndex < pdfDoc.getPageCount(); pageIndex += 1) {
        // 每處理 10 頁讓出一次主執行緒 (Time Slicing)，避免大檔處理時瀏覽器畫面凍結
        if (pageIndex > 0 && pageIndex % 10 === 0) {
            await new Promise((r) => setTimeout(r, 0));
        }

        const page = pdfDoc.getPage(pageIndex);
        let allDeletedXObjectKeys = [];
        let allDeletedExtGStateKeys = [];
        let allDeletedOcgKeys = [];
        let allDeletedShadingKeys = [];
        let allDeletedPatternKeys = [];

        // 1. 複製 Contents 陣列以進行單頁隔離，確保當前頁的修改不會意外影響其他共用此內容串流的頁面
        const contentsKey = PDFName.of('Contents');
        const contents = page.node.lookup(contentsKey);
        if (contents instanceof PDFArray) {
            page.node.set(contentsKey, contents.clone(pdfDoc.context));
        }

        // 策略三：清除註解 (Annotation) —— 即使頁面無 Resources 亦照常執行
        if (options.removeAnnotations) {
            modifiedObjects += removeAnnotations(page, destroySets.annots);
        }

        // 策略六（頁面註解層級）：移除帶有 /OC 且指向已刪 OCG 的註解
        if (options.removeOCG && destroySets.ocgs.size > 0) {
            modifiedObjects += removeOCGAnnotations(pdfDoc, page, destroySets.ocgs);
        }

        // 策略四：清除頁面直接內容 (Direct Content) —— 即使頁面無 Resources 亦照常執行
        if (options.removeDirectContent) {
            modifiedObjects += removeDirectContent(pdfDoc, page, destroySets.directContents);
        }

        // 取得當前頁面的 Resources 資源字典（支援從 Parent Pages 樹繼承）
        let resources = getPageResources(page.node);
        if (resources instanceof PDFDict) {
            // 2. 複製 Resources 字典並寫回該頁以進行單頁隔離（絕不可原地修改繼承或共用字典）
            if (resources.clone) {
                resources = resources.clone(pdfDoc.context);
                page.node.set(PDFName.of('Resources'), resources);
            }

            // 遞迴清理 Resources (含 XObject, Image, ExtGState, OCG)
            modifiedObjects += cleanResourcesRecursively(
                pdfDoc,
                resources,
                `page_${pageIndex}`,
                options,
                destroySets,
                allDeletedXObjectKeys,
                allDeletedExtGStateKeys,
                allDeletedOcgKeys,
                visitedForms,
                allDeletedShadingKeys,
                allDeletedPatternKeys,
                formStreamStats
            );
        }

        // 策略五：清除巨型文字區塊 (TextBlocks)
        const shouldCleanTextBlocks =
            options.removeTextBlocks && destroySets.textBlocks && destroySets.textBlocks.has(`page_${pageIndex}`);

        // 清理 content stream 中對已刪除資源的參考，防止 Acrobat Reader 報錯
        if (
            allDeletedXObjectKeys.length > 0 ||
            allDeletedExtGStateKeys.length > 0 ||
            allDeletedOcgKeys.length > 0 ||
            allDeletedShadingKeys.length > 0 ||
            allDeletedPatternKeys.length > 0 ||
            shouldCleanTextBlocks
        ) {
            const cleanRes = cleanContentStreams(
                pdfDoc,
                page,
                allDeletedXObjectKeys,
                allDeletedExtGStateKeys,
                allDeletedOcgKeys,
                shouldCleanTextBlocks,
                allDeletedShadingKeys,
                allDeletedPatternKeys
            );
            modifiedObjects += cleanRes.removedTextBlockCount;
            streamsModified += cleanRes.streamsModified;
        }
    }

    return {
        modifiedObjects,
        streamsModified: streamsModified + formStreamStats.streamsModified,
        rebuildErrors: currentRebuildErrors,
        residualWarnings: currentResidualWarnings,
    };
}

/**
 * 遞迴清理 Resources (支援巢狀 Form XObject，具 visited 防止環狀參照與 DAG 重複處理)
 * @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {PDFDict} resources - 資源字典物件
 * @param {string} ownerId - 所屬容器識別碼（頁面或 Form ref），供 inline ExtGState 比對
 * @param {Object} options - 包含清理策略的選項物件
 * @param {Object} destroySets - 轉換為 Set 的清理目標名單
 * @param {string[]} allDeletedXObjectKeys - 收集被刪除的 XObject 鍵名
 * @param {string[]} allDeletedExtGStateKeys - 收集被刪除的 ExtGState 鍵名
 * @param {string[]} allDeletedOcgKeys - 收集被刪除的 OCG 鍵名
 * @param {Set<string>} [visitedForms=new Set()] - 已訪問的 Form XObject ref 字串集合
 * @returns {number} 實際清理的物件總數
 */
function cleanResourcesRecursively(
    pdfDoc,
    resources,
    ownerId,
    options,
    destroySets,
    allDeletedXObjectKeys,
    allDeletedExtGStateKeys,
    allDeletedOcgKeys,
    visitedForms = new Set(),
    allDeletedShadingKeys = [],
    allDeletedPatternKeys = [],
    formStreamStats = null
) {
    let count = 0;

    if (options.removeFormXObject) {
        const res = removeXObjects(pdfDoc, resources, '/Form', destroySets.formXObjects);
        count += res.count;
        if (res.deletedKeys) allDeletedXObjectKeys.push(...res.deletedKeys);
    }
    if (options.removeImageXObject) {
        const res = removeXObjects(pdfDoc, resources, '/Image', destroySets.images);
        count += res.count;
        if (res.deletedKeys) allDeletedXObjectKeys.push(...res.deletedKeys);
    }
    if (options.removeExtGState) {
        const resExt = removeExtGState(pdfDoc, resources, ownerId, destroySets.extGStates);
        count += resExt.count;
        if (resExt.deletedKeys) allDeletedExtGStateKeys.push(...resExt.deletedKeys);
    }
    if (options.removeOCG) {
        const resOcg = removeOCGs(pdfDoc, resources, destroySets.ocgs);
        count += resOcg.count;
        if (resOcg.deletedPropertiesKeys) allDeletedOcgKeys.push(...resOcg.deletedPropertiesKeys);
        if (resOcg.deletedXObjectKeys) allDeletedXObjectKeys.push(...resOcg.deletedXObjectKeys);
        if (resOcg.deletedShadingKeys) allDeletedShadingKeys.push(...resOcg.deletedShadingKeys);
        if (resOcg.deletedPatternKeys) allDeletedPatternKeys.push(...resOcg.deletedPatternKeys);
    }

    // 遞迴進入殘留的 Form XObject 內部 Resources
    const xObjectsRef = resources.get(PDFName.of('XObject'));
    if (xObjectsRef) {
        const xObjects = pdfDoc.context.lookup(xObjectsRef);
        if (xObjects instanceof PDFDict) {
            for (const key of xObjects.keys()) {
                const xObjRef = xObjects.get(key);
                if (!xObjRef) continue;
                const xObjRefStr = xObjRef.toString();
                if (visitedForms.has(xObjRefStr)) continue;

                const xObj = pdfDoc.context.lookup(xObjRef);
                if (xObj instanceof PDFRawStream) {
                    const subtype = pdfDoc.context.lookup(xObj.dict.get(PDFName.of('Subtype')));
                    if (subtype instanceof PDFName && subtype.toString() === '/Form') {
                        visitedForms.add(xObjRefStr);
                        const nestedResNode = xObj.dict.get(PDFName.of('Resources'));
                        if (nestedResNode) {
                            const rawNestedRes = pdfDoc.context.lookup(nestedResNode);
                            if (rawNestedRes instanceof PDFDict) {
                                // 先 clone 並寫回該 Form，避免兩個 Form 共用同一 Resources 字典時，
                                // 第一個原地刪完導致第二個看不到 deletedKeys 而跳過串流清理
                                const nestedRes = rawNestedRes.clone
                                    ? rawNestedRes.clone(pdfDoc.context)
                                    : rawNestedRes;
                                if (nestedRes !== rawNestedRes) {
                                    xObj.dict.set(PDFName.of('Resources'), nestedRes);
                                }

                                // 準備獨立的刪除清單，給這個 Form 的串流使用
                                const nestedDeletedXObj = [];
                                const nestedDeletedExtGState = [];
                                const nestedDeletedOcg = [];
                                const nestedDeletedShading = [];
                                const nestedDeletedPattern = [];

                                count += cleanResourcesRecursively(
                                    pdfDoc,
                                    nestedRes,
                                    xObjRefStr,
                                    options,
                                    destroySets,
                                    nestedDeletedXObj,
                                    nestedDeletedExtGState,
                                    nestedDeletedOcg,
                                    visitedForms,
                                    nestedDeletedShading,
                                    nestedDeletedPattern,
                                    formStreamStats
                                );

                                // 若內部有刪除，必須清理這個 Form XObject 的 Content Stream
                                if (
                                    nestedDeletedXObj.length > 0 ||
                                    nestedDeletedExtGState.length > 0 ||
                                    nestedDeletedOcg.length > 0 ||
                                    nestedDeletedShading.length > 0 ||
                                    nestedDeletedPattern.length > 0
                                ) {
                                    const formModified = cleanFormXObjectStream(
                                        pdfDoc,
                                        xObjRef,
                                        nestedDeletedXObj,
                                        nestedDeletedExtGState,
                                        nestedDeletedOcg,
                                        nestedDeletedShading,
                                        nestedDeletedPattern
                                    );
                                    if (formModified && formStreamStats) {
                                        formStreamStats.streamsModified += 1;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    return count;
}

/**
 * 專門用於清理 Form XObject 內部 Content Stream 的函式
 * @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {PDFRef} xObjRef - Form XObject 的參照物件
 * @param {string[]} deletedXObjKeys - 被刪除的 XObject 鍵名清單
 * @param {string[]} deletedExtGStateKeys - 被刪除的 ExtGState 鍵名清單
 * @param {string[]} deletedOcgKeys - 被刪除的 OCG 鍵名清單
 * @param {string[]} [deletedShadingKeys=[]] - 被刪除的 Shading 鍵名清單
 * @param {string[]} [deletedPatternKeys=[]] - 被刪除的 Pattern 鍵名清單
 * @returns {boolean} 是否實際改寫了該 Form 串流
 */
function cleanFormXObjectStream(
    pdfDoc,
    xObjRef,
    deletedXObjKeys,
    deletedExtGStateKeys,
    deletedOcgKeys,
    deletedShadingKeys = [],
    deletedPatternKeys = []
) {
    const stream = pdfDoc.context.lookup(xObjRef);
    if (!(stream instanceof PDFRawStream)) return false;

    const rebuilt = rebuildStreamWithoutReferences(
        pdfDoc,
        stream,
        deletedXObjKeys,
        deletedExtGStateKeys,
        deletedOcgKeys,
        false,
        deletedShadingKeys,
        deletedPatternKeys
    );
    if (rebuilt && rebuilt.stream) {
        pdfDoc.context.assign(xObjRef, rebuilt.stream); // 替換原始參照
        return true;
    }
    return false;
}

/**
 * 共用清除邏輯：依據條件動態移除 Resources 字典下的特定項目
 * 適用於 XObject, ExtGState, Properties 等資源字典。
 *
 * @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {PDFDict} resources - 頁面資源字典
 * @param {string} dictKeyName - 目標字典的鍵名 (如 'XObject')
 * @param {Function} shouldDeleteFn - 判斷是否應刪除的回呼函式 (key: PDFName, objRef: PDFRef) => boolean
 * @returns {{count: number, deletedKeys: string[]}} 清除統計與被刪除的鍵名清單
 */
function removeDictEntries(pdfDoc, resources, dictKeyName, shouldDeleteFn) {
    const dictKey = PDFName.of(dictKeyName);
    const dictRef = resources.get(dictKey);
    const dict = pdfDoc.context.lookup(dictRef);
    if (!(dict instanceof PDFDict)) return { count: 0, deletedKeys: [] };

    const deletedKeys = [];
    for (const key of dict.keys()) {
        const objRef = dict.get(key);
        if (shouldDeleteFn(key, objRef)) {
            deletedKeys.push(key);
        }
    }

    if (deletedKeys.length > 0) {
        safeRemoveFromDictionary(pdfDoc, resources, dictKey, dict, dictRef, deletedKeys);
    }
    return { count: deletedKeys.length, deletedKeys: deletedKeys.map((k) => k.value()) };
}

/**
 * 共用清除邏輯：依據條件動態移除 PDF 陣列中的特定項目
 * 採用反向迴圈確保安全移除元素而不影響未處理的索引。
 *
 * @param {PDFArray} pdfArray - 目標 PDF 陣列物件
 * @param {Function} shouldDeleteFn - 判斷是否應刪除的回呼函式 (item: any) => boolean
 * @returns {number} 實際刪除的數量
 */
function removeArrayItems(pdfArray, shouldDeleteFn) {
    let count = 0;
    for (let i = pdfArray.size() - 1; i >= 0; i -= 1) {
        if (shouldDeleteFn(pdfArray.get(i))) {
            pdfArray.remove(i);
            count += 1;
        }
    }
    return count;
}

/**
 *  共用清除邏輯：清除指定的 XObject (支援 Form 與 Image)
 *  根據提供的 Subtype 與欲刪除的參照清單，逐一檢視 Resources 下的 XObject，
 *  若符合條件則將其從資源字典中無損移除。
 *
 *  @param {PDFDocument} pdfDoc - PDF 文件物件
 *  @param {PDFDict} resources - 頁面資源字典
 *  @param {string} targetSubtype - 目標 XObject 的子類型 (如 '/Form' 或 '/Image')
 *  @param {Set<string>} targetDestroySet - 待刪除的目標物件參照字串 Set
 *  @returns {{count: number, deletedKeys: string[]}} 清除統計與被刪除的鍵名清單
 */
function removeXObjects(pdfDoc, resources, targetSubtype, targetDestroySet) {
    return removeDictEntries(pdfDoc, resources, 'XObject', (key, objRef) => {
        if (!objRef) return false;
        const xObject = pdfDoc.context.lookup(objRef);
        const subtype =
            xObject instanceof PDFRawStream ? pdfDoc.context.lookup(xObject.dict.get(PDFName.of('Subtype'))) : null;
        return (
            subtype instanceof PDFName &&
            subtype.toString() === targetSubtype &&
            targetDestroySet.has(objRef.toString())
        );
    });
}

/**
 * 策略三：清除註解 (Annotation)
 * Annots 是蓋在 PDF 正文上方的附加元件（包括電子簽章、印章、批註等）。
 * 直接在 page.node 中將 /Annots 字典鍵值物理刪除即可，此操作不會損害 PDF 頁面結構。
 *
 * @param {PDFPage} page - 目標頁面物件
 * @param {Set<string>} annotsSet - 待刪除的註解參照 Set
 * @returns {number} 實際清除的註解數量
 */
function removeAnnotations(page, annotsSet) {
    const annotsKey = PDFName.of('Annots');
    const annots = page.node.lookup(annotsKey);
    if (!(annots instanceof PDFArray)) {
        // 掃描端僅列舉 PDFArray 內的註解；非陣列 Annots 不應因勾選其他頁註解而被整包誤刪
        return 0;
    }

    const removedCount = removeArrayItems(annots, (ref) => annotsSet.has(ref.toString()));

    // 更新頁面的註解欄位
    if (annots.size() === 0) {
        page.node.delete(annotsKey);
    }

    return removedCount;
}

/**
 * 策略四：檢查並清空可疑內容串流 (頁面直接內容)
 * 某些 PDF 會直接在 Contents 內容串流中寫出浮水印文字（例如：(CONFIDENTIAL) Tj）。
 * 由於 PDF 串流通常已被壓縮（FlateDecode），掃描階段已透過 getDecodedStreamContents()
 * 解碼為 Latin1 二進位字串並完成關鍵字比對，此處依待刪除清單安全移除目標串流。
 *
 * @param {PDFDocument} pdfDoc - 文件物件
 * @param {PDFPage} page - 頁面物件
 * @param {Set<string>} directContentsSet - 待刪除的直接內容參照 Set
 * @returns {number} 處理掉的頁面直接內容 (Direct Content) 數量
 */
function removeDirectContent(pdfDoc, page, directContentsSet) {
    const contentsKey = PDFName.of('Contents');
    const contents = pdfDoc.context.lookup(page.node.get(contentsKey));
    if (!contents) return 0;

    let count = 0;
    if (contents instanceof PDFArray) {
        count = removeArrayItems(contents, (ref) => directContentsSet.has(ref.toString()));

        // 若陣列清空，可以考慮移除整個 Contents 鍵，但保留空陣列也符合規範
        if (contents.size() === 0) {
            page.node.delete(contentsKey);
        }
    } else {
        const streamRef = page.node.get(contentsKey);
        if (streamRef) {
            const streamRefStr = streamRef.toString();
            if (directContentsSet.has(streamRefStr)) {
                page.node.delete(contentsKey);
                count += 1;
            }
        }
    }
    return count;
}

/**
 *  策略七：清理 ExtGState 半透明狀態（依 PDFRef 或 inline owner key 精準比對）
 *
 *  @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {PDFDict} resources - 資源字典
 * @param {string} ownerId - 所屬容器識別碼（頁面或 Form ref）
 * @param {Set<string>} extGStatesSet - 待刪除的 ExtGState 識別鍵 Set
 * @returns {{count: number, deletedKeys: string[]}} 清除統計與被刪除的鍵名清單
 */
function removeExtGState(pdfDoc, resources, ownerId, extGStatesSet) {
    return removeDictEntries(pdfDoc, resources, 'ExtGState', (key, objRef) => {
        if (!objRef) return false;
        const uniqueKey = objRef instanceof PDFRef ? objRef.toString() : `inline:${ownerId}:${key.value()}`;
        return extGStatesSet.has(uniqueKey);
    });
}

/**
 * 判斷指定的 /OC 參照是否應整體移除（支援直接 OCG 與 OCMD）。
 * 針對 OCMD（預設或明確政策為 AnyOn）：若 OCGs 陣列同時包含待刪與保留的 OCG，
 * 僅從 OCMD 的 OCGs 陣列剃除待刪 OCG 並回傳 false（保留物件／正文）；
 * 僅當所有 OCG 皆被移除（或 AllOn 政策下有任一必備 OCG 被刪）時才回傳 true。
 *
 * @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {*} ocRef - /OC 欄位值（PDFRef 或 PDFDict）
 * @param {Set<string>} ocgsSet - 待刪除的 OCG 參照字串 Set
 * @returns {boolean} 是否應移除綁定此 /OC 的物件
 */
function referencesDeletedOCG(pdfDoc, ocRef, ocgsSet) {
    if (!ocRef || ocgsSet.size === 0) return false;
    if (ocRef instanceof PDFRef && ocgsSet.has(ocRef.toString())) return true;

    const ocObj = pdfDoc.context.lookup(ocRef);
    if (ocObj instanceof PDFDict) {
        // 含 /VE 可見性表達式的 OCMD 邏輯複雜，保守保留以避免誤刪正文
        if (ocObj.has(PDFName.of('VE'))) return false;

        if (ocObj.has(PDFName.of('OCGs'))) {
            const policyObj = pdfDoc.context.lookup(ocObj.get(PDFName.of('P')));
            const policy = policyObj instanceof PDFName ? policyObj.toString() : '/AnyOn';

            // AllOff / AnyOff 政策下，剃除已關閉的 OCG 會翻轉原本可見性，保守保留不修改
            if (policy === '/AllOff' || policy === '/AnyOff') {
                return false;
            }

            const ocgsInMD = pdfDoc.context.lookup(ocObj.get(PDFName.of('OCGs')));
            if (ocgsInMD instanceof PDFArray) {
                let matchedCount = 0;
                const totalCount = ocgsInMD.size();
                for (let i = 0; i < totalCount; i++) {
                    const item = ocgsInMD.get(i);
                    if (item && ocgsSet.has(item.toString())) matchedCount++;
                }
                if (matchedCount === 0) return false;

                // AllOn 政策下，任一必備 OCG 被刪除即無法顯示，整體移除；
                // AnyOn（預設）下，若全數命中才移除；若尚有保留 OCG，僅自 OCMD 剃除待刪 ref 並保留物件
                if (policy === '/AllOn' || matchedCount === totalCount) {
                    return true;
                }
                removeArrayItems(ocgsInMD, (item) => item && ocgsSet.has(item.toString()));
                return false;
            } else {
                const rawOcgs = ocObj.get(PDFName.of('OCGs'));
                if (rawOcgs && ocgsSet.has(rawOcgs.toString())) return true;
            }
        }
    }
    return false;
}

/**
 * 策略六（頁面註解層級）：移除帶有 /OC 且指向待刪除 OCG（含 OCMD）的註解
 * @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {PDFPage} page - 目標頁面物件
 * @param {Set<string>} ocgsSet - 待刪除的 OCG 參照 Set
 * @returns {number} 實際清除的註解數量
 */
function removeOCGAnnotations(pdfDoc, page, ocgsSet) {
    const annotsKey = PDFName.of('Annots');
    const annots = page.node.lookup(annotsKey);
    if (!(annots instanceof PDFArray)) return 0;

    const removedCount = removeArrayItems(annots, (ref) => {
        const annot = pdfDoc.context.lookup(ref);
        if (annot instanceof PDFDict && annot.has(PDFName.of('OC'))) {
            return referencesDeletedOCG(pdfDoc, annot.get(PDFName.of('OC')), ocgsSet);
        }
        return false;
    });

    if (annots.size() === 0) {
        page.node.delete(annotsKey);
    }
    return removedCount;
}

/**
 *  策略六（頁面層級）：清理 OCG 圖層浮水印相關的 Properties、XObject、Pattern 與 Shading 資源
 *
 *  @param {PDFDocument} pdfDoc - PDF 文件物件
 *  @param {PDFDict} resources - 頁面資源字典
 *  @param {Set<string>} ocgsSet - 待刪除的 OCG 參照 Set
 *  @returns {{count: number, deletedPropertiesKeys: string[], deletedXObjectKeys: string[]}} 清除統計
 */
function removeOCGs(pdfDoc, resources, ocgsSet) {
    // 1. 清理 Properties 字典中的 OCG / OCMD 參照
    const propRes = removeDictEntries(pdfDoc, resources, 'Properties', (key, objRef) => {
        return referencesDeletedOCG(pdfDoc, objRef, ocgsSet);
    });

    // 2. 清理 XObject 中帶有 /OC 且關聯到待刪除 OCG 的物件
    const xobjRes = removeDictEntries(pdfDoc, resources, 'XObject', (key, objRef) => {
        if (!objRef) return false;
        const xobj = pdfDoc.context.lookup(objRef);
        if (xobj instanceof PDFRawStream && xobj.dict.has(PDFName.of('OC'))) {
            return referencesDeletedOCG(pdfDoc, xobj.dict.get(PDFName.of('OC')), ocgsSet);
        }
        return false;
    });

    // 3. 清理 Pattern 與 Shading 資源中帶有 /OC 的項目
    const cleanDictWithOC = (dictName) =>
        removeDictEntries(pdfDoc, resources, dictName, (key, objRef) => {
            if (!objRef) return false;
            const obj = pdfDoc.context.lookup(objRef);
            const targetDict = obj instanceof PDFRawStream ? obj.dict : obj instanceof PDFDict ? obj : null;
            if (targetDict && targetDict.has(PDFName.of('OC'))) {
                return referencesDeletedOCG(pdfDoc, targetDict.get(PDFName.of('OC')), ocgsSet);
            }
            return false;
        });

    const patternRes = cleanDictWithOC('Pattern');
    const shadingRes = cleanDictWithOC('Shading');

    return {
        count: propRes.count + xobjRes.count + patternRes.count + shadingRes.count,
        deletedPropertiesKeys: propRes.deletedKeys,
        deletedXObjectKeys: xobjRes.deletedKeys,
        deletedShadingKeys: shadingRes.deletedKeys,
        deletedPatternKeys: patternRes.deletedKeys,
    };
}

/**
 * 遞迴清理 OCProperties 中的巢狀陣列（如 D.Order、RBGroups），移除目標 OCG 參照與清空的子群組
 * @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {PDFArray} arr - 目標陣列
 * @param {Set<string>} ocgsSet - 待刪除的 OCG 參照 Set
 * @returns {void}
 */
function pruneOcgOrderArray(pdfDoc, arr, ocgsSet) {
    for (let i = arr.size() - 1; i >= 0; i--) {
        const item = arr.get(i);
        if (item instanceof PDFRef && ocgsSet.has(item.toString())) {
            arr.remove(i);
            continue;
        }
        const resolved = pdfDoc.context.lookup(item);
        if (resolved instanceof PDFArray) {
            pruneOcgOrderArray(pdfDoc, resolved, ocgsSet);
            // 若子群組已清空，或僅剩開頭的群組名稱字串（含間接參照）而無任何圖層項目，則一併移除該空子群組
            const firstItem = resolved.size() === 1 ? pdfDoc.context.lookup(resolved.get(0)) : null;
            const onlyLabel = firstItem instanceof PDFString || firstItem instanceof PDFHexString;
            if (resolved.size() === 0 || onlyLabel) {
                arr.remove(i);
            }
        }
    }
}

/**
 * 清理單一 OCG 檢視組態字典 (D 或 Configs 內的項目) 中的所有殘留參照
 * @param {PDFDocument} pdfDoc - PDF 文件物件
 * @param {PDFDict} configDict - OCG 組態字典
 * @param {Set<string>} ocgsSet - 待刪除的 OCG 參照 Set
 * @returns {void}
 */
function cleanOcgConfigDict(pdfDoc, configDict, ocgsSet) {
    for (const keyName of ['OFF', 'ON', 'Locked']) {
        const arr = pdfDoc.context.lookup(configDict.get(PDFName.of(keyName)));
        if (arr instanceof PDFArray) {
            removeArrayItems(arr, (ref) => ocgsSet.has(ref.toString()));
        }
    }

    for (const nestedKey of ['Order', 'RBGroups']) {
        const arr = pdfDoc.context.lookup(configDict.get(PDFName.of(nestedKey)));
        if (arr instanceof PDFArray) {
            pruneOcgOrderArray(pdfDoc, arr, ocgsSet);
        }
    }

    const asArray = pdfDoc.context.lookup(configDict.get(PDFName.of('AS')));
    if (asArray instanceof PDFArray) {
        for (let i = asArray.size() - 1; i >= 0; i--) {
            const asEntry = pdfDoc.context.lookup(asArray.get(i));
            if (asEntry instanceof PDFDict) {
                const asOcgs = pdfDoc.context.lookup(asEntry.get(PDFName.of('OCGs')));
                if (asOcgs instanceof PDFArray) {
                    removeArrayItems(asOcgs, (ref) => ocgsSet.has(ref.toString()));
                    if (asOcgs.size() === 0) {
                        asArray.remove(i);
                    }
                }
            }
        }
    }
}

/**
 *  策略六（全域層級）：針對全域 OCG (圖層) 進行徹底刪除（從 Catalog 中移除所有殘留參照）
 *  @param {PDFDocument} pdfDoc - PDF 文件物件
 *  @param {Set<string>} ocgsSet - 待刪除的 OCG 參照 Set
 *  @returns {number} 清除的 OCG 圖層數量
 */
function removeOCG(pdfDoc, ocgsSet) {
    const catalogDict = pdfDoc.catalog;
    const ocPropertiesRef = catalogDict.get(PDFName.of('OCProperties'));
    if (!ocPropertiesRef) return 0;

    const ocProperties = pdfDoc.context.lookup(ocPropertiesRef);
    if (!(ocProperties instanceof PDFDict)) return 0;

    const ocgsRef = ocProperties.get(PDFName.of('OCGs'));
    if (!ocgsRef) return 0;

    const ocgs = pdfDoc.context.lookup(ocgsRef);
    if (!(ocgs instanceof PDFArray)) return 0;

    // 1. 從 OCGs 陣列中徹底移除
    let count = removeArrayItems(ocgs, (ref) => ocgsSet.has(ref.toString()));

    // 2. 清理 D (Default View) 字典中的 ON / OFF / Locked / Order / RBGroups / AS
    const dDict = pdfDoc.context.lookup(ocProperties.get(PDFName.of('D')));
    if (dDict instanceof PDFDict) {
        cleanOcgConfigDict(pdfDoc, dDict, ocgsSet);
    }

    // 3. 清理 Configs 陣列（若存在多重檢視組態）
    const configsArray = pdfDoc.context.lookup(ocProperties.get(PDFName.of('Configs')));
    if (configsArray instanceof PDFArray) {
        for (let i = 0; i < configsArray.size(); i++) {
            const cfg = pdfDoc.context.lookup(configsArray.get(i));
            if (cfg instanceof PDFDict) {
                cleanOcgConfigDict(pdfDoc, cfg, ocgsSet);
            }
        }
    }

    // 如果 OCGs 空了，移除整個 OCProperties
    if (ocgs.size() === 0) {
        catalogDict.delete(PDFName.of('OCProperties'));
    }
    return count;
}
