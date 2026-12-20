/**
 * @fileoverview 核心工具與特徵判定輔助模組。
 * 實作 PDFLib 資源解構、二進位字串編解碼、十六進制處理、以及七大浮水印策略的純函式判定邏輯 (Heuristics & Matching)。
 */

// ==========================================
// [Core Utilities] 核心工具與輔助函式
// ==========================================

// 從全域載入的 PDFLib 程式庫解構出所需的低階/高階 PDF 資料型態
const {
    PDFDocument, // 代表整個 PDF 文件物件
    PDFName, // 代表 PDF 中的命名實體（以 / 開頭，如 /Type, /Form）
    PDFDict, // 代表 PDF 的字典結構（Dictionary）
    PDFArray, // 代表 PDF 的陣列結構（Array）
    PDFRawStream, // 代表 PDF 的二進位原始串流（Raw Stream，如內容串流、圖片資料）
    PDFString, // 代表 PDF 的常規字串實體
    PDFHexString, // 代表 PDF 的十六進制編碼字串
    PDFRef, // 代表 PDF 的間接參照物件
} = PDFLib;

/**
 * 判斷字元是否為 PDF 空白字元 (ISO 32000-1 Table 1)
 * @param {string} ch - 單一字元
 * @returns {boolean}
 */
function isPdfWhitespace(ch) {
    return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\0';
}

/**
 * 判斷字元是否為 PDF 分隔符或空白字元
 * @param {string|undefined} ch - 單一字元（或字串邊界 undefined）
 * @returns {boolean}
 */
function isPdfDelimiterOrSpace(ch) {
    if (ch === undefined) return true;
    return (
        isPdfWhitespace(ch) ||
        ch === '(' ||
        ch === ')' ||
        ch === '<' ||
        ch === '>' ||
        ch === '[' ||
        ch === ']' ||
        ch === '{' ||
        ch === '}' ||
        ch === '/' ||
        ch === '%'
    );
}

/**
 * 判斷字元是否可作為 PDF operator 的合法前置邊界（排除 '/'，避免 /BI、/Q、/EMC 等名稱 token 被誤認成 operator）
 * @param {string|undefined} ch - 前一個字元
 * @returns {boolean}
 */
function isOperatorLeadingBoundary(ch) {
    if (ch === undefined) return true;
    if (ch === '/') return false;
    return isPdfDelimiterOrSpace(ch);
}

/**
 * 檢查 text[biStart] 是否為獨立的 inline image 起始算符 BI，若是則找出對應 EI 的結束偏移。
 * 回傳值：
 * - >= 0：合法 inline image 區段的結束索引（不含）
 * - -1：當前位置不是合法 BI...ID
 * - -2：找到 BI...ID 但串流剩餘區段完全沒有合法 EI（呼叫端可設旗標避免多個無 EI 的 BI 造成 O(n²)）
 *
 * @param {string} text - 內容串流文字
 * @param {number} biStart - 起始索引
 * @returns {number} 結束索引、-1 或 -2
 */
function findInlineImageEnd(text, biStart) {
    const len = text.length;
    if (
        text[biStart] !== 'B' ||
        biStart + 1 >= len ||
        text[biStart + 1] !== 'I' ||
        !isOperatorLeadingBoundary(text[biStart - 1]) ||
        !isPdfDelimiterOrSpace(text[biStart + 2])
    ) {
        return -1;
    }

    let j = biStart + 2;
    let idEnd = -1;
    while (j < len) {
        if (text[j] === '%') {
            while (j < len && text[j] !== '\n' && text[j] !== '\r') j++;
            continue;
        }
        if (
            text[j] === 'I' &&
            j + 1 < len &&
            text[j + 1] === 'D' &&
            isOperatorLeadingBoundary(text[j - 1]) &&
            isPdfDelimiterOrSpace(text[j + 2])
        ) {
            idEnd = j + 2;
            break;
        }
        j++;
    }
    if (idEnd === -1) return -1;

    // ID 後跳過一個空白（若為 \r\n 視為單一換行）
    let k = idEnd;
    if (k < len && text[k] === '\r' && text[k + 1] === '\n') {
        k += 2;
    } else if (k < len && isPdfWhitespace(text[k])) {
        k += 1;
    }

    // 尋找前面為空白、後面為分隔符/空白的 EI token
    while (k < len) {
        if (
            text[k] === 'E' &&
            k + 1 < len &&
            text[k + 1] === 'I' &&
            isPdfWhitespace(text[k - 1]) &&
            isPdfDelimiterOrSpace(text[k + 2])
        ) {
            return k + 2;
        }
        k++;
    }
    return -2;
}

/**
 * Offset-preserving PDF Content Stream 遮罩器。
 * 將字面字串 (...) 內部、十六進位字串 <...> 內部、% 註解與 Inline Image (BI ... ID ... EI)
 * 以等長空白取代，確保回傳字串與原文長度與索引偏移完全一致。
 *
 * 保留外層 (...) 與 <...> 界定符，讓文字繪製指令 (Tj/TJ/'/") 在遮罩後仍可準確定位區間，
 * 同時完全隔絕字串內部的 (/Fm0 Do)、(Q)、(BT)、跳脫括號、字面 ] 等干擾。
 *
 * @param {string} text - 原始 PDF 內容串流文字
 * @returns {string} 與原文等長的遮罩後文字
 */
function maskContentStream(text) {
    if (!text) return '';
    const len = text.length;
    const out = new Array(len);
    let i = 0;
    let noMoreEI = false;

    while (i < len) {
        const ch = text[i];

        // 1. PDF 註解：% 到換行（保留換行字元）
        if (ch === '%') {
            while (i < len && text[i] !== '\n' && text[i] !== '\r') {
                out[i] = ' ';
                i++;
            }
            continue;
        }

        // 2. 字面字串 (...)：保留最外層括號，內部（含跳脫與巢狀括號）全遮罩為空白
        if (ch === '(') {
            out[i] = '(';
            i++;
            let depth = 1;
            while (i < len && depth > 0) {
                const c = text[i];
                if (c === '\\') {
                    out[i] = ' ';
                    i++;
                    if (i < len) {
                        out[i] = ' ';
                        i++;
                    }
                    continue;
                }
                if (c === '(') {
                    depth++;
                    out[i] = ' ';
                    i++;
                } else if (c === ')') {
                    depth--;
                    out[i] = depth === 0 ? ')' : ' ';
                    i++;
                } else {
                    out[i] = ' ';
                    i++;
                }
            }
            continue;
        }

        // 3. 十六進位字串 <...>（排除字典 <<...>>）
        if (ch === '<') {
            if (i + 1 < len && text[i + 1] === '<') {
                out[i] = '<';
                out[i + 1] = '<';
                i += 2;
                continue;
            }
            out[i] = '<';
            i++;
            while (i < len && text[i] !== '>') {
                out[i] = ' ';
                i++;
            }
            if (i < len && text[i] === '>') {
                out[i] = '>';
                i++;
            }
            continue;
        }

        // 4. Inline Image: BI ... ID <binary> EI（共用邊界解析，noMoreEI 防護 O(n²)）
        if (!noMoreEI) {
            const inlineEnd = findInlineImageEnd(text, i);
            if (inlineEnd >= 0) {
                for (let p = i; p < inlineEnd; p++) {
                    out[p] = ' ';
                }
                i = inlineEnd;
                continue;
            } else if (inlineEnd === -2) {
                noMoreEI = true;
            }
        }

        out[i] = ch;
        i++;
    }

    return out.join('');
}

/**
 * 從原始串流文字中剔除 Inline Image (BI ... ID ... EI) 區段，供關鍵字比對前呼叫。
 * 會正確跳過字面字串 (...) 與 % 註解，避免正文內的 BI / ID / EI 單字誤觸發切除。
 * @param {string} text - 原始串流文字
 * @returns {string} 移除 inline image 後的文字
 */
function stripInlineImages(text) {
    if (!text || !text.includes('BI')) return text;
    const len = text.length;
    const chunks = [];
    let segStart = 0;
    let i = 0;
    let noMoreEI = false;

    while (i < len) {
        const ch = text[i];

        // 跳過 PDF 註解
        if (ch === '%') {
            while (i < len && text[i] !== '\n' && text[i] !== '\r') i++;
            continue;
        }

        // 跳過字面字串 (...)，保留完整內容不誤切
        if (ch === '(') {
            i++;
            let depth = 1;
            while (i < len && depth > 0) {
                if (text[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (text[i] === '(') depth++;
                else if (text[i] === ')') depth--;
                i++;
            }
            continue;
        }

        // 跳過十六進位字串 <...>（排除字典 <<...>>）
        if (ch === '<') {
            if (i + 1 < len && text[i + 1] === '<') {
                i += 2;
                continue;
            }
            i++;
            while (i < len && text[i] !== '>') i++;
            if (i < len && text[i] === '>') i++;
            continue;
        }

        // 偵測真實的 Inline Image 區段並切除（noMoreEI 防護 O(n²)）
        if (!noMoreEI) {
            const inlineEnd = findInlineImageEnd(text, i);
            if (inlineEnd >= 0) {
                chunks.push(text.substring(segStart, i), ' ');
                i = inlineEnd;
                segStart = i;
                continue;
            } else if (inlineEnd === -2) {
                noMoreEI = true;
            }
        }

        i++;
    }

    if (segStart === 0) return text;
    chunks.push(text.substring(segStart));
    return chunks.join('');
}

/**
 * 將使用者輸入字串進行 HTML 跳脫，防止 XSS (Cross-Site Scripting) 攻擊
 * @param {string} str - 原始字串
 * @returns {string} 跳脫後的字串
 */
function escapeHTML(str) {
    return str.replace(
        /[&<>'"]/g,
        (tag) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[tag]
    );
}

/**
 * 將字串中的正則表達式特殊字元進行跳脫，以安全地嵌入 RegExp 建構式
 * @param {string} str - 需要跳脫的原始字串
 * @returns {string} 跳脫後的字串
 */
function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 判定資源鍵名或圖層名稱是否含有疑似浮水印的特徵
 * @param {string} text - 鍵名或圖層名稱
 * @returns {boolean} 若包含浮水印特徵則回傳 true，否則回傳 false
 */
function isSuspectKeyName(text) {
    if (!text) return false;
    const lower = text.toLowerCase();
    return WATERMARK_KEY_KEYWORDS.some((kw) => {
        if (!kw) return false;
        return lower.includes(kw.toLowerCase());
    });
}

/**
 * 判定實際內容文字流中是否含有疑似浮水印的特徵
 *
 * 注意：FINAL_CONTENT_KEYWORDS 同時包含：
 *   1. 可讀的英文/中文字串（純 ASCII 使用詞邊界不區分大小寫比對，避免誤殺子字串）
 *   2. UTF-16BE Latin1 / Big5 的二進位特徵碼（不可 toLowerCase，否則會破壞位元組值）
 * 因此必須對兩類分別比對：英文詞邊界比對，非 ASCII／二進位直接對原始 text 精確比對。
 *
 * 比對前會先剔除 Inline Image (BI...ID...EI) 與 Tagged PDF 的 BDC 屬性字典。
 *
 * @param {string} text - 內容串流文字（以 Latin1 解碼的二進位字串）
 * @returns {boolean} 若包含浮水印特徵則回傳 true，否則回傳 false
 */
function isSuspectContentText(text) {
    if (!text) return false;
    const withoutInlineImages = stripInlineImages(text);
    const expandedText = decodeHexStringsInText(withoutInlineImages);
    // 剝除 BDC 算符前的屬性字典（Tagged PDF 結構標記，如 /Artifact <</Subtype /Watermark>>BDC）
    const strippedText = expandedText.replace(/<<[^<>]*>>\s*(?=BDC)/g, '');
    const lower = strippedText.toLowerCase();
    return FINAL_CONTENT_KEYWORDS.some((kw) => {
        if (!kw) return false;
        // 若為純 ASCII（如英文關鍵字），轉小寫並以非英文字母邊界比對，避免 internal 誤殺 international
        if (/^[\x00-\x7F]*$/.test(kw)) {
            const kwLower = kw.toLowerCase();
            const boundaryRegex = new RegExp('(?<![a-z])' + escapeRegex(kwLower) + '(?![a-z])');
            return boundaryRegex.test(lower);
        }
        // 非 ASCII（包含中文原字串、或二進位特徵位元組），進行嚴格精確比對
        // 避免 toLowerCase() 破壞二進位特徵值
        return strippedText.includes(kw);
    });
}

/**
 * 策略 1: 表單外部物件 (Form XObject) 判定
 * @param {Object} entry - 表單外部物件偵測 Entry
 * @param {string} [rawStr=''] - 原始內容串流文字 (可選)
 * @returns {boolean} 是否為疑似浮水印
 */
function isSuspectFormXObject(entry, rawStr = '') {
    if (!entry) return false;
    if (entry.isHeuristicAutoSelect) return true;
    if (isSuspectKeyName(entry.keyName)) return true;
    if (rawStr && isSuspectContentText(rawStr)) return true;
    return false;
}

/**
 * 策略 2: 影像外部物件 (Image XObject) 判定
 * @param {Object} entry - 影像外部物件偵測 Entry
 * @returns {boolean} 是否為疑似浮水印
 */
function isSuspectImageXObject(entry) {
    if (!entry) return false;
    if (entry.isHeuristicAutoSelect) return true;
    return isSuspectKeyName(entry.keyName);
}

/**
 * 策略 3: 註解 (Annotation) 判定
 * @param {Object} entry - 註解偵測 Entry
 * @returns {boolean} 是否為疑似浮水印
 */
function isSuspectAnnotation(entry) {
    if (!entry) return false;
    return entry.subtype === 'Watermark' || entry.subtype === 'Stamp';
}

/**
 * 策略 4: 頁面直接內容 (Direct Content) 判定
 * 單串流頁面刪除整個 Contents 會清空整頁正文，因此僅在多串流頁面自動預選；
 * 單串流命中時仍會記錄於 entry.keywordMatched 並在 UI 顯示警告徽章。
 * @param {Object} entry - 頁面直接內容偵測 Entry
 * @returns {boolean} 是否應自動預選為疑似浮水印
 */
function isSuspectDirectContent(entry) {
    if (!entry) return false;
    const matched = entry.keywordMatched !== undefined ? entry.keywordMatched : isSuspectContentText(entry.rawText);
    if (!matched) return false;
    const streamCount = entry.streamCount !== undefined ? entry.streamCount : 2;
    return streamCount > 1;
}

/**
 * 將 PDF 名稱中的 #XX 十六進位編碼還原為對應字元（例如 "Key#20Name" -> "Key Name"）
 * @param {string} rawName - 原始 PDF 名稱（不含前綴斜線）
 * @returns {string} 解碼後的名稱
 */
function decodePdfNameHex(rawName) {
    if (!rawName || !rawName.includes('#')) return rawName;
    return rawName.replace(/#([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * 建構可同時匹配字面 PDF 名稱與 #XX 十六進位編碼名稱的正則片段。
 * 空白、分隔符與 '#' 在 PDF 名稱語法中只能以 #XX 形式出現，不允許字面匹配以避免跨 token 誤配。
 * @param {string} cleanKey - 不含前綴斜線的資源鍵名
 * @returns {string} 正則表達式片段
 */
function buildPdfNameRegexFragment(cleanKey) {
    let out = '';
    for (let i = 0; i < cleanKey.length; i++) {
        const ch = cleanKey[i];
        const code = ch.charCodeAt(0);
        if (code <= 0xff) {
            const hex = code.toString(16).padStart(2, '0');
            const hexPat = `#(?:${hex.toLowerCase()}|${hex.toUpperCase()})`;
            if (isPdfDelimiterOrSpace(ch) || ch === '#') {
                out += hexPat;
            } else {
                out += `(?:${escapeRegex(ch)}|${hexPat})`;
            }
        } else {
            out += escapeRegex(ch);
        }
    }
    return out;
}

/**
 * 共用巨型文字區塊分析函式（掃描、清除、預覽三處共用同一判定邏輯）。
 * 先透過 maskContentStream 遮罩字面字串／hex／註解／inline image，再追蹤 q/Q/cm、Tr、Tf 與 BT/ET/Tm，
 * 精確計算每段可見文字繪製指令的實際顯示大小 (|Tf| × Trm 垂直縮放)。
 *
 * 注意：
 * - Tf 與 Tr 屬於 PDF text state，跨 BT...ET 保留（且隨 q/Q 堆疊保存與還原）。
 * - Tr = 3 代表不可見文字（常見於掃描檔 OCR 隱藏文字層），自動排除避免誤刪。
 * - 所有 operator 均排除前綴 '/'，避免 /Q、/BT 等名稱 token 干擾狀態機。
 *
 * @param {string} rawStr - 原始 PDF 內容串流文字
 * @param {number} [threshold=LARGE_TEXT_SIZE_THRESHOLD] - 巨型文字門檻值
 * @param {string|null} [preMasked=null] - 可選的已遮罩字串（避免同一串流重複執行 maskContentStream）
 * @returns {{maxEffectiveSize: number, hits: Array<{start: number, end: number, effectiveSize: number}>}}
 */
function analyzeTextBlocks(rawStr, threshold = LARGE_TEXT_SIZE_THRESHOLD, preMasked = null) {
    const result = { maxEffectiveSize: 0, hits: [] };
    if (!rawStr) return result;

    const masked = preMasked !== null ? preMasked : maskContentStream(rawStr);
    let currentCm = [1, 0, 0, 1, 0, 0];
    let currentTf = 0;
    let currentTr = 0;
    let currentTm = [1, 0, 0, 1, 0, 0];
    let inBT = false;
    const gsStack = [];

    const numPat = '[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?';
    const opRegex = new RegExp(
        `(${numPat})\\s+(${numPat})\\s+(${numPat})\\s+(${numPat})\\s+(${numPat})\\s+(${numPat})\\s+cm\\b` +
            `|(?<!\\/)\\bq\\b` +
            `|(?<!\\/)\\bQ\\b` +
            `|(?<!\\/)\\bBT\\b` +
            `|(?<!\\/)\\bET\\b` +
            `|(${numPat})\\s+(${numPat})\\s+(${numPat})\\s+(${numPat})\\s+(${numPat})\\s+(${numPat})\\s+Tm\\b` +
            `|\\/([^\\s/<>\\[\\]()]+)\\s+(${numPat})\\s+Tf\\b` +
            `|(\\d+)\\s+Tr\\b` +
            `|\\([^)]*\\)\\s*(?:Tj\\b|')` +
            `|<[^>]*>\\s*(?:Tj\\b|')` +
            `|\\[[^\\]]*\\]\\s*TJ\\b` +
            `|${numPat}\\s+${numPat}\\s+(?:\\([^)]*\\)|<[^>]*>)\\s*"`,
        'g'
    );

    let match;
    while ((match = opRegex.exec(masked)) !== null) {
        const m = match[0];
        if (m === 'q') {
            gsStack.push({ cm: [...currentCm], tf: currentTf, tr: currentTr });
        } else if (m === 'Q') {
            if (gsStack.length > 0) {
                const prev = gsStack.pop();
                currentCm = prev.cm;
                currentTf = prev.tf;
                currentTr = prev.tr;
            }
        } else if (m.endsWith('cm')) {
            const a1 = currentCm[0],
                b1 = currentCm[1],
                c1 = currentCm[2],
                d1 = currentCm[3],
                e1 = currentCm[4],
                f1 = currentCm[5];
            const a2 = parseFloat(match[1]),
                b2 = parseFloat(match[2]),
                c2 = parseFloat(match[3]),
                d2 = parseFloat(match[4]),
                e2 = parseFloat(match[5]),
                f2 = parseFloat(match[6]);
            // PDF 規範 (ISO 32000-1 §8.3.3)：CTM_new = M_operand * CTM_current (row-vector)
            currentCm = [
                a2 * a1 + b2 * c1,
                a2 * b1 + b2 * d1,
                c2 * a1 + d2 * c1,
                c2 * b1 + d2 * d1,
                e2 * a1 + f2 * c1 + e1,
                e2 * b1 + f2 * d1 + f1,
            ];
        } else if (m === 'BT') {
            inBT = true;
            currentTm = [1, 0, 0, 1, 0, 0];
        } else if (m === 'ET') {
            inBT = false;
        } else if (m.endsWith('Tm')) {
            if (inBT) {
                currentTm = [
                    parseFloat(match[7]),
                    parseFloat(match[8]),
                    parseFloat(match[9]),
                    parseFloat(match[10]),
                    parseFloat(match[11]),
                    parseFloat(match[12]),
                ];
            }
        } else if (m.endsWith('Tf')) {
            currentTf = parseFloat(match[14]);
        } else if (m.endsWith('Tr')) {
            currentTr = parseInt(match[15], 10);
        } else if (inBT && currentTr !== 3) {
            // 計算 Trm = Tm * cm 的垂直縮放比例（跳過 Tr = 3 不可見 OCR 文字層）
            const a1 = currentCm[0],
                b1 = currentCm[1],
                c1 = currentCm[2],
                d1 = currentCm[3];
            const c2 = currentTm[2],
                d2 = currentTm[3];

            const trmC = c2 * a1 + d2 * c1;
            const trmD = c2 * b1 + d2 * d1;
            const verticalScale = Math.hypot(trmC, trmD);
            const effectiveSize = Math.abs(currentTf) * verticalScale;

            if (effectiveSize > result.maxEffectiveSize) {
                result.maxEffectiveSize = effectiveSize;
            }
            if (effectiveSize >= threshold) {
                result.hits.push({
                    start: match.index,
                    end: match.index + m.length,
                    effectiveSize,
                });
            }
        }
    }

    return result;
}

/**
 * 策略 5: 巨型文字區塊 (TextBlocks) 判定
 * 與清除端共用 analyzeTextBlocks，確保掃描、清除、預覽三處判定完全一致。
 * @param {string} rawStr - 原始內容字串
 * @returns {boolean} 是否包含巨型文字區塊
 */
function isSuspectTextBlock(rawStr) {
    return analyzeTextBlocks(rawStr).hits.length > 0;
}

/**
 * 策略 6: 選擇性內容群組 (OCG) 判定
 * @param {Object} entry - 選擇性內容群組偵測 Entry
 * @returns {boolean} 是否為疑似浮水印
 */
function isSuspectOCG(entry) {
    if (!entry) return false;
    return isSuspectKeyName(entry.name);
}

/**
 * 策略 7: 延伸圖形狀態 (ExtGState) 判定
 * @param {Object} entry - 延伸圖形狀態偵測 Entry
 * @returns {boolean} 是否為疑似浮水印
 */
function isSuspectExtGState(entry) {
    if (!entry) return false;
    if (isSuspectKeyName(entry.keyName)) return true;
    const fillOpacity = entry.fillOpacity !== undefined ? entry.fillOpacity : 1.0;
    const strokeOpacity = entry.strokeOpacity !== undefined ? entry.strokeOpacity : 1.0;
    // 使用 config.js 中全域定義的透明度門檻（預設 0.5）
    return fillOpacity <= TRANSPARENCY_THRESHOLD || strokeOpacity <= TRANSPARENCY_THRESHOLD;
}

/**
 * 將 Uint8Array 以二進位字串的方式精確轉換（避免 TextDecoder 將非 UTF-8 字元變成亂碼）
 * @param {Uint8Array} data - 二進位資料陣列
 * @returns {string} 轉換後的字串
 */
function decodeBinaryToText(data) {
    let str = '';
    const chunkSize = 16384;
    for (let i = 0; i < data.length; i += chunkSize) {
        str += String.fromCharCode.apply(null, data.subarray(i, i + chunkSize));
    }
    return str;
}

/**
 * 將二進位 Latin1 字串安全地轉換回 Uint8Array 位元組陣列
 * @param {string} text - Latin1 格式的二進位字串
 * @returns {Uint8Array} 轉換後的位元組陣列
 */
function encodeTextToBinary(text) {
    const arr = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
        arr[i] = text.charCodeAt(i) & 0xff;
    }
    return arr;
}

// ==========================================
// [Binary & String Utils] 二進位與編碼輔助函式
// ==========================================
/**
 * 將字串動態編譯為 Big5 格式的 Latin1 字串
 * 依賴 text-encoding polyfill (NONSTANDARD_allowLegacyEncoding)
 * @param {string} str - 輸入字串
 * @returns {string} Big5 編碼的 Latin1 字串，若失敗則回傳空字串
 */
function compileToBig5Latin1(str) {
    try {
        const EncoderClass = window.PolyfillTextEncoder || window.TextEncoder;
        const encoder = new EncoderClass('big5', { NONSTANDARD_allowLegacyEncoding: true });
        const bytes = encoder.encode(str);
        let result = '';
        for (let i = 0; i < bytes.length; i++) {
            result += String.fromCharCode(bytes[i]);
        }
        return result;
    } catch (e) {
        console.warn('Big5 動態編譯失敗，請確認已載入 text-encoding polyfill', e);
        return '';
    }
}

/**
 * 將正規 UTF-8 字串動態編譯為 PDF 標準中文字型 UTF-16BE 在 Latin1 解碼流下的二進位特徵碼
 * @param {string} str - 輸入中文
 * @returns {string} Latin1 格式的特徵碼
 */
function compileToUTF16BELatin1(str) {
    let result = '';
    for (let i = 0; i < str.length; i++) {
        // 將 UTF-8 字元的 16 位元代碼，拆分為高位元組 (High byte) 與低位元組 (Low byte)
        // 以支援 PDF 標準中文字型的 UTF-16BE 二進位特徵表示法
        const code = str.charCodeAt(i);
        const hi = code >> 8;
        const lo = code & 0xff;
        result += String.fromCharCode(hi, lo);
    }
    return result;
}

/**
 * 將內容文字流中可能含有的 PDF 十六進位字串 <...> 萃取並還原為 Latin1 字串
 * @param {string} text - 原始內容文字流
 * @returns {string} 包含已還原之十六進位內容的完整文字字串
 */
function decodeHexStringsInText(text) {
    if (!text) return '';
    let expandedText = text;
    let start = 0;
    while (true) {
        // 找尋 < 與 >，框出十六進位字串區塊
        const openIdx = text.indexOf('<', start);
        if (openIdx === -1) break;

        // 排除 PDF 字典語法 <<...>>（以兩個角括號開頭），避免誤將字典內容當作 hex 字串解析
        if (text[openIdx + 1] === '<') {
            start = openIdx + 2;
            continue;
        }

        const closeIdx = text.indexOf('>', openIdx);
        if (closeIdx === -1) break;

        const hexClean = text.substring(openIdx + 1, closeIdx).replace(/\s/g, '');
        start = closeIdx + 1;

        if (hexClean.length === 0) continue;
        let paddedHex = hexClean;
        // 若十六進位字串長度為奇數，依 PDF 規範應在尾部補 0
        if (paddedHex.length % 2 !== 0) {
            paddedHex += '0';
        }

        try {
            const decodedChars = [];
            // 將每兩個十六進位字元視為一個位元組進行解碼，並組合成 Latin1 字串
            for (let i = 0; i < paddedHex.length; i += 2) {
                const byteVal = parseInt(paddedHex.substring(i, i + 2), 16);
                if (isNaN(byteVal)) break; // 遇到非十六進位字元提早中斷，取代耗時的 Regex 測試
                decodedChars.push(String.fromCharCode(byteVal));
            }
            expandedText += ' ' + decodedChars.join('');
        } catch (e) {
            console.debug('hex string 解碼失敗（可忽略）', e);
        }
    }
    return expandedText;
}

/** @type {WeakMap<PDFRawStream, Uint8Array>} 內容串流解碼快取，用於降低大檔重複掃描的效能開銷 */
const streamDecodeCache = new WeakMap();

/**
 * 安全地獲取並解壓縮 PDFRawStream 的二進位內容
 * @param {PDFRawStream} stream - PDF 原始二進位串流
 * @returns {Uint8Array} 解密解壓後的二進位資料
 */
function getDecodedStreamContents(stream) {
    if (!(stream instanceof PDFRawStream)) return new Uint8Array();

    if (streamDecodeCache.has(stream)) {
        return streamDecodeCache.get(stream);
    }

    try {
        const decoded = PDFLib.decodePDFRawStream(stream);
        decoded.reset();
        const bytes = decoded.getBytes();
        streamDecodeCache.set(stream, bytes);
        return bytes;
    } catch (err) {
        console.error('解碼二進位串流失敗，回退至 raw 資料', err);
        const bytes = stream.contents || new Uint8Array();
        streamDecodeCache.set(stream, bytes);
        return bytes;
    }
}
