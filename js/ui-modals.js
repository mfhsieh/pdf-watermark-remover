/**
 * @fileoverview 彈出視窗與策略設定 UI 邏輯。
 *
 * TODO: [Technical Debt] 全域變數與狀態相依性過高
 * 此模組承載了極大的 UI 狀態控制邏輯，且高度依賴 `window.State` 與其他全域函數。
 * 因應專案目前需維持 `file://` 離線執行的最高指導原則而無法使用原生 ESM `import/export`，此架構目前是可接受的最佳解。
 * 未來若專案允許引入建置工具 (如 Vite/Webpack)，應優先對這兩支檔案進行模組化解耦，以便進行單元測試。
 * 透過 WatermarkStrategyModal 類別封裝六項清除策略的彈窗操作，動態渲染勾選清單，
 * 並實作物件即時預覽彈窗 (Object Preview Modal) 的生命週期與記憶體釋放管理。
 */

// ==========================================
// [UI Modals] 視窗與彈窗邏輯管理
// ==========================================

/**
 * 顯示自訂的確認彈窗 (Custom Confirm Modal)
 * 取代瀏覽器原生的 confirm()，提供更一致的 UI 體驗
 * @param {string} message - 要顯示的確認訊息
 * @returns {Promise<boolean>} 使用者點擊確定回傳 true，取消回傳 false
 */
function customConfirm(message) {
    if (window._currentConfirmPromptCleanup) {
        window._currentConfirmPromptCleanup();
    }

    return new Promise((resolve) => {
        const modal = document.getElementById('confirmModal');
        const messageEl = document.getElementById('confirmModalMessage');
        const submitBtn = document.getElementById('confirmModalSubmitButton');
        const cancelBtn = document.getElementById('confirmModalCancelButton');

        messageEl.textContent = message;
        modal.classList.add('active');

        function cleanup() {
            modal.classList.remove('active');
            submitBtn.removeEventListener('click', onSubmit);
            cancelBtn.removeEventListener('click', onCancel);
            document.removeEventListener('keydown', onKeyDown);
            window._currentConfirmPromptCleanup = null;
        }
        window._currentConfirmPromptCleanup = cleanup;

        function onSubmit() {
            cleanup();
            resolve(true);
        }

        function onCancel() {
            cleanup();
            resolve(false);
        }

        function onKeyDown(e) {
            if (e.key === 'Enter') {
                e.preventDefault();
                onSubmit();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                onCancel();
            }
        }

        submitBtn.addEventListener('click', onSubmit);
        cancelBtn.addEventListener('click', onCancel);
        document.addEventListener('keydown', onKeyDown);

        // 預設讓取消按鈕取得焦點，避免使用者誤觸 Enter
        cancelBtn.focus();
    });
}

/**
 * 浮水印清除策略設定彈出視窗 (Modal) 抽象化通用管理類別
 *
 * 此類別採用統一的封裝設計，負責管理 7 種不同清除策略的彈出設定視窗，
 * 包含視窗開關、條列式 Checkbox 的動態渲染、回復預設值、套用設定以及與主畫面勾選狀態的雙向連動。
 */
class WatermarkStrategyModal {
    /**
     * 建構式：初始化 Modal 實例並選取關聯的 DOM 元素
     * @param {Object} config - Modal 設定物件
     */
    constructor(config) {
        this.modal = document.getElementById(config.modalId);
        this.openBtn = document.getElementById(config.openBtnId);
        this.closeBtn = document.getElementById(config.closeBtnId);
        this.applyBtn = document.getElementById(config.applyBtnId);
        this.resetBtn = document.getElementById(config.resetBtnId);
        this.listContainer = document.getElementById(config.listContainerId);
        this.desc = document.getElementById(config.descId);

        this.checkboxName = config.checkboxName;
        this.emptyIcon = config.emptyIcon || '📭';
        this.emptyMessage = config.emptyMessage || '未偵測到任何物件。';
        this.mainCheckboxId = config.mainCheckboxId;

        this.getDetectedMap = config.getDetectedMap;
        this.getDestroyList = config.getDestroyList;
        this.getSuspectState = config.getSuspectState;
        this.getSortCompare = config.getSortCompare;
        this.renderLabel = config.renderLabel;
        this.applyMsgTemplate = config.applyMsgTemplate;
        this.resetMsg = config.resetMsg;

        this.initEvents();
    }

    /**
     * 初始化 DOM 元素事件監聽器
     */
    initEvents() {
        // 開啟 Modal
        this.openBtn.addEventListener('click', () => {
            this.render();
            this.modal.classList.add('active');
        });

        // 關閉 Modal
        this.closeBtn.addEventListener('click', () => {
            this.modal.classList.remove('active');
        });

        // 回復預設值
        this.resetBtn.addEventListener('click', () => {
            const checkboxes = this.listContainer.querySelectorAll(`input[name="${this.checkboxName}"]`);
            const map = this.getDetectedMap();
            checkboxes.forEach((cb) => {
                const key = cb.dataset.rawText !== undefined ? cb.dataset.rawText : cb.value;
                const entry = map.get(key);
                if (entry) {
                    cb.checked = this.getSuspectState(key, entry);
                }
            });
            addStatusMessage(this.resetMsg, 'info');
        });

        // 套用設定
        this.applyBtn.addEventListener('click', () => {
            const checkboxes = this.listContainer.querySelectorAll(`input[name="${this.checkboxName}"]`);
            // 直接取得共用的記憶體陣列參照，並就地清空 (維持 Reference 連結不變)
            const destroyList = this.getDestroyList();
            destroyList.length = 0;
            checkboxes.forEach((cb) => {
                if (cb.checked) {
                    const val = cb.dataset.rawText !== undefined ? cb.dataset.rawText : cb.value;
                    destroyList.push(val);
                }
            });

            // 自動連動主策略 checkbox：有選項就勾選，否則取消
            const mainCheckbox = document.getElementById(this.mainCheckboxId);
            if (mainCheckbox) {
                mainCheckbox.checked = destroyList.length > 0;
            }

            this.modal.classList.remove('active');
            addStatusMessage(this.applyMsgTemplate(destroyList.length), 'success');
        });
    }

    /**
     * 渲染彈出視窗內的選項列表
     */
    render() {
        const map = this.getDetectedMap();
        const destroyList = this.getDestroyList();

        this.listContainer.replaceChildren();

        // 清除之前渲染可能留在 listContainer 上方的「全選/全不選」控制列
        const prevSibling = this.listContainer.previousElementSibling;
        if (prevSibling && prevSibling.classList.contains('modal-select-controls')) {
            prevSibling.remove();
        }

        if (map.size === 0) {
            if (this.desc) this.desc.classList.add('hidden');
            const card = document.createElement('div');
            card.className = 'no-annots-card';
            const iconDiv = document.createElement('div');
            iconDiv.className = 'no-annots-icon';
            iconDiv.textContent = this.emptyIcon;
            const textP = document.createElement('p');
            textP.className = 'no-annots-text';
            textP.textContent = this.emptyMessage;
            card.appendChild(iconDiv);
            card.appendChild(textP);
            this.listContainer.appendChild(card);
            if (this.resetBtn) this.resetBtn.disabled = true;
            if (this.applyBtn) this.applyBtn.disabled = true;
        } else {
            if (this.desc) this.desc.classList.remove('hidden');
            if (this.resetBtn) this.resetBtn.disabled = false;
            if (this.applyBtn) this.applyBtn.disabled = false;

            // 加入「全選/全不選」控制項
            const controlsRow = document.createElement('div');
            controlsRow.className = 'modal-select-controls';

            const selectAllBtn = document.createElement('button');
            selectAllBtn.type = 'button';
            selectAllBtn.textContent = '☑️ 全選';
            selectAllBtn.className = 'modal-select-btn select-all';
            selectAllBtn.addEventListener('click', () => {
                const checkboxes = this.listContainer.querySelectorAll(`input[name="${this.checkboxName}"]`);
                checkboxes.forEach((cb) => (cb.checked = true));
            });

            const deselectAllBtn = document.createElement('button');
            deselectAllBtn.type = 'button';
            deselectAllBtn.textContent = '✖️ 全不選';
            deselectAllBtn.className = 'modal-select-btn deselect-all';
            deselectAllBtn.addEventListener('click', () => {
                const checkboxes = this.listContainer.querySelectorAll(`input[name="${this.checkboxName}"]`);
                checkboxes.forEach((cb) => (cb.checked = false));
            });

            controlsRow.appendChild(selectAllBtn);
            controlsRow.appendChild(deselectAllBtn);
            this.listContainer.before(controlsRow);

            // 針對支援即時預覽的清理類型，預先判定以減少迴圈內的重複陣列宣告
            const previewTypes = [
                'formXObjectItem',
                'imageXObjectItem',
                'directContentItem',
                'annotItem',
                'ocgItem',
                'textBlocksItem',
                'extGStateItem',
            ];
            const supportPreview = previewTypes.includes(this.checkboxName);

            const sortedEntries = Array.from(map.entries()).sort(this.getSortCompare);
            let index = 0;
            sortedEntries.forEach(([key, entry]) => {
                // 建立外層容器取代原本的 label 承載 flex 排版，避免 button 放在 label 內違反 HTML5 規範
                const wrapper = document.createElement('div');
                wrapper.className = 'annot-checkbox-label';

                const label = document.createElement('label');
                label.className = 'annot-checkbox-inner';

                const input = document.createElement('input');
                input.type = 'checkbox';
                input.name = this.checkboxName;

                // Form XObject 特殊處理
                if (this.checkboxName === 'formXObjectItem') {
                    input.value = index.toString();
                    input.dataset.rawText = key;
                } else {
                    input.value = key;
                }

                const isChecked = destroyList.includes(key);
                input.checked = isChecked;
                input.className = 'annot-checkbox-input';

                label.appendChild(input);
                this.renderLabel(label, key, entry, isChecked);
                wrapper.appendChild(label);

                // 若支援預覽，則動態追加「👁️ 預覽」微按鈕
                if (supportPreview) {
                    const previewBtn = document.createElement('button');
                    previewBtn.type = 'button';
                    previewBtn.className = 'preview-item-btn';
                    previewBtn.title = '即時預覽該浮水印物件';
                    previewBtn.setAttribute('aria-label', '即時預覽該浮水印物件');
                    previewBtn.innerHTML = '<span aria-hidden="true">👁️</span>';
                    // margin-left: auto 與 padding 已由 .preview-item-btn CSS 定義，無需重複設定

                    previewBtn.addEventListener('click', (e) => {
                        e.preventDefault();
                        e.stopPropagation(); // 阻止點擊事件冒泡，防止誤觸核取方塊的狀態
                        openObjectPreview(this.checkboxName, key, entry);
                    });

                    wrapper.appendChild(previewBtn);
                }

                this.listContainer.appendChild(wrapper);
                index++;
            });
        }
    }
}

/**
 * 輔助函式：為 UI 標籤加上高頻偵測的視覺徽章
 * 共用於 Form XObject 與 Image XObject
 * @param {HTMLElement} parentEl - 要附加徽章的父元素
 */
function appendHeuristicBadge(parentEl) {
    const highlight = document.createElement('span');
    highlight.className = 'heuristic-badge';
    highlight.textContent = ' [高頻偵測]';
    parentEl.appendChild(highlight);
}

// ==========================================
// 註解 (Annotation) 元資料定義與 Modal 初始化
// ==========================================
/**
 * 註解 (Annotation) 子類型元資料設定
 * @type {Object.<string, {label: string, color: string}>}
 */
const annotSubtypeMeta = {
    Watermark: { label: '浮水印 (Watermark)', color: 'inherit' },
    Stamp: { label: '蓋印與圖章 (Stamp)', color: 'inherit' },
    Text: { label: '文字附註 (Text)', color: 'inherit' },
    Popup: { label: '彈出說明視窗 (Popup)', color: 'inherit' },
    FreeText: { label: '打字機文字 (FreeText)', color: 'inherit' },
    Highlight: { label: '螢光筆標註 (Highlight)', color: 'inherit' },
    Underline: { label: '底線標註 (Underline)', color: 'inherit' },
    StrikeOut: { label: '刪除線標註 (StrikeOut)', color: 'inherit' },
    Squiggly: { label: '波浪線標註 (Squiggly)', color: 'inherit' },
    Ink: { label: '手繪塗鴉 (Ink)', color: 'inherit' },
    Line: { label: '線條與箭頭標註 (Line)', color: 'inherit' },
    Square: { label: '矩形框標註 (Square)', color: 'inherit' },
    Circle: { label: '圓形框標註 (Circle)', color: 'inherit' },
    Polygon: { label: '多邊形標註 (Polygon)', color: 'inherit' },
    PolyLine: { label: '折線標註 (PolyLine)', color: 'inherit' },
    Link: { label: '網頁與目錄超連結 (Link)', color: 'var(--primary)' },
    Widget: { label: '表單欄位與電子簽章 (Widget)', color: 'var(--primary)' },
};

// 1. 表單外部物件 (Form XObject) Modal
new WatermarkStrategyModal({
    modalId: 'formXObjectKeywordsModal',
    openBtnId: 'openFormXObjectKeywordsModalBtn',
    closeBtnId: 'closeFormXObjectKeywordsModalBtn',
    applyBtnId: 'applyFormXObjectKeywordsBtn',
    resetBtnId: 'resetFormXObjectBtn',
    listContainerId: 'formXObjectListContainer',
    descId: 'formXObjectModalDesc',
    checkboxName: 'formXObjectItem',
    emptyIcon: '📄',
    emptyMessage: '未解析出可選擇的「表單外部物件」內容。',
    mainCheckboxId: 'removeFormXObject',
    getDetectedMap: () => detectedFormXObjects,
    getDestroyList: () => formXObjectsToDestroy,
    getSuspectState: (key, entry) => isSuspectFormXObject(entry, entry.rawStr),
    getSortCompare: () => 0, // 無特定排序需求
    renderLabel: (labelEl, key, entry) => {
        const drawn = entry.drawnPages && entry.drawnPages.length > 0 ? entry.drawnPages : null;
        const pageLabel = drawn ? ` (第 ${drawn.join(', ')} 頁)` : ' (未繪製，僅存在於資源中)';
        const displayName = entry.keyName.startsWith('/') ? entry.keyName : `/${entry.keyName}`;

        const textSpan = document.createElement('span');
        textSpan.appendChild(document.createTextNode(`${displayName}${pageLabel} [實體: ${key}]`));

        if (entry.isHeuristic) {
            appendHeuristicBadge(textSpan);
        }

        labelEl.appendChild(textSpan);
    },
    applyMsgTemplate: (len) => `已選擇套用清理 ${len} 個「表單外部物件」。`,
    resetMsg: '已將當前檔案中的「表單外部物件」清理選項回復為預設值（預設勾選疑似浮水印的物件，其餘安全保留）。',
});

// 2. 影像外部物件 (Image XObject) Modal
new WatermarkStrategyModal({
    modalId: 'imageKeywordsModal',
    openBtnId: 'openImageKeywordsModalBtn',
    closeBtnId: 'closeImageKeywordsModalBtn',
    applyBtnId: 'applyImageKeywordsBtn',
    resetBtnId: 'resetImageXObjectBtn',
    listContainerId: 'imageXObjectListContainer',
    descId: 'imageXObjectModalDesc',
    checkboxName: 'imageXObjectItem',
    emptyIcon: '📭',
    emptyMessage: '當前 PDF 檔案中未偵測到任何「影像外部物件」。',
    mainCheckboxId: 'removeImageXObject',
    getDetectedMap: () => detectedImages,
    getDestroyList: () => imagesToDestroy,
    getSuspectState: (key, entry) => isSuspectImageXObject(entry),
    getSortCompare: (a, b) => {
        const pageA = a[1].pages && a[1].pages.length > 0 ? a[1].pages[0] : 0;
        const pageB = b[1].pages && b[1].pages.length > 0 ? b[1].pages[0] : 0;
        return pageA !== pageB ? pageA - pageB : a[1].keyName.localeCompare(b[1].keyName);
    },
    renderLabel: (labelEl, key, entry) => {
        const displayName = entry.keyName.startsWith('/') ? entry.keyName : `/${entry.keyName}`;
        const drawn = entry.drawnPages && entry.drawnPages.length > 0 ? entry.drawnPages : null;
        const pageLabel = drawn ? ` (第 ${drawn.join(', ')} 頁)` : ' (未繪製，僅存在於資源中)';

        const textSpan = document.createElement('span');
        textSpan.appendChild(
            document.createTextNode(`${displayName} (${entry.width}x${entry.height}, ${entry.filterStr})${pageLabel}`)
        );

        if (entry.isHeuristic) {
            appendHeuristicBadge(textSpan);
        }

        labelEl.appendChild(textSpan);
    },
    applyMsgTemplate: (len) => `已成功套用「影像外部物件」清理設定！共選定清除 ${len} 個影像實例。`,
    resetMsg: '已將當前檔案中的「影像外部物件」清理選項回復為預設值（自動勾選名稱疑似浮水印之項目，其餘安全保留）。',
});

// 3. 註解 (Annotation) Modal
new WatermarkStrategyModal({
    modalId: 'annotsSettingsModal',
    openBtnId: 'openAnnotsSettingsModalBtn',
    closeBtnId: 'closeAnnotsSettingsModalBtn',
    applyBtnId: 'applyAnnotsSettingsBtn',
    resetBtnId: 'resetAnnotsSettingsBtn',
    listContainerId: 'annotsSubtypesContainer',
    descId: 'annotsModalDesc',
    checkboxName: 'annotItem',
    emptyIcon: '📄',
    emptyMessage: '當前 PDF 檔案中未偵測到任何「註解」，無需進行設定。',
    mainCheckboxId: 'removeAnnotations',
    getDetectedMap: () => detectedAnnotations,
    getDestroyList: () => annotsToDestroy,
    getSuspectState: (key, entry) => isSuspectAnnotation(entry),
    getSortCompare: (a, b) => {
        const annotA = a[1];
        const annotB = b[1];
        if (annotA.page !== annotB.page) return annotA.page - annotB.page;
        const isSpecialA = annotA.subtype === 'Link' || annotA.subtype === 'Widget';
        const isSpecialB = annotB.subtype === 'Link' || annotB.subtype === 'Widget';
        if (isSpecialA && !isSpecialB) return 1;
        if (!isSpecialA && isSpecialB) return -1;
        if (annotA.subtype !== annotB.subtype) return annotA.subtype.localeCompare(annotB.subtype);
        return 0;
    },
    renderLabel: (labelEl, key, entry) => {
        const meta = annotSubtypeMeta[entry.subtype];
        const labelText = meta ? meta.label : `/${entry.subtype}`;
        const textColor = meta ? meta.color : 'inherit';
        if (textColor !== 'inherit') labelEl.style.color = textColor;
        const pageLabel = ` (第 ${entry.page} 頁)`;
        labelEl.appendChild(document.createTextNode(`[${labelText}]${pageLabel}`));
    },
    applyMsgTemplate: (len) => `已成功套用「註解」清理設定！共選定清理 ${len} 個「註解」實例。`,
    resetMsg: '已將當前檔案中的「註解」清理選項回復為預設值（預設勾選 Watermark 與 Stamp 類型，其餘類型安全保留）。',
});

// 4. 頁面直接內容 (Direct Content) Modal
new WatermarkStrategyModal({
    modalId: 'triggerWordsModal',
    openBtnId: 'openTriggerWordsModalBtn',
    closeBtnId: 'closeTriggerWordsModalBtn',
    applyBtnId: 'applyTriggerWordsBtn',
    resetBtnId: 'resetTriggerWordsBtn',
    listContainerId: 'directContentListContainer',
    descId: 'triggerWordsModalDesc',
    checkboxName: 'directContentItem',
    emptyIcon: '📭',
    emptyMessage: '當前 PDF 檔案中未偵測到任何「頁面直接內容」。',
    mainCheckboxId: 'removeDirectContent',
    getDetectedMap: () => detectedDirectContents,
    getDestroyList: () => directContentsToDestroy,
    getSuspectState: (key, entry) => isSuspectDirectContent(entry),
    getSortCompare: (a, b) => a[1].page - b[1].page,
    renderLabel: (labelEl, key, entry) => {
        const labelText = `第 ${entry.page} 頁`;
        const textSpan = document.createElement('span');
        textSpan.appendChild(document.createTextNode(labelText));
        if (entry.keywordMatched && entry.streamCount === 1) {
            const warn = document.createElement('span');
            warn.className = 'warning-badge';
            warn.textContent = ' [整頁內容串流，刪除將清空本頁]';
            textSpan.appendChild(warn);
        }
        labelEl.appendChild(textSpan);
    },
    applyMsgTemplate: (len) => `已成功套用「頁面直接內容」清理設定！共選定清理 ${len} 個「頁面直接內容」實例。`,
    resetMsg: '已將當前檔案中的「頁面直接內容」清理選項回復為預設值（預設勾選疑似浮水印的內容串流，其餘安全保留）。',
});

// 5. 巨型文字區塊 (TextBlocks) Modal
new WatermarkStrategyModal({
    modalId: 'textBlocksModal',
    openBtnId: 'openTextBlocksModalBtn',
    closeBtnId: 'closeTextBlocksModalBtn',
    applyBtnId: 'applyTextBlocksBtn',
    resetBtnId: 'resetTextBlocksBtn',
    listContainerId: 'textBlocksListContainer',
    descId: 'textBlocksModalDesc',
    checkboxName: 'textBlocksItem',
    emptyIcon: '📭',
    emptyMessage: '當前 PDF 檔案中未偵測到任何「巨型文字區塊」。',
    mainCheckboxId: 'removeTextBlocks',
    getDetectedMap: () => detectedTextBlocks,
    getDestroyList: () => textBlocksToDestroy,
    getSuspectState: () => true,
    getSortCompare: (a, b) => a[1].page - b[1].page,
    renderLabel: (labelEl, key, entry) => {
        labelEl.appendChild(document.createTextNode(`第 ${entry.page} 頁的巨型文字區塊`));
    },
    applyMsgTemplate: (len) => `已成功套用「巨型文字區塊」清理設定！共選定清理 ${len} 個實例。`,
    resetMsg: '已將當前檔案中的「巨型文字區塊」清理選項回復為預設值（自動勾選偵測到的區塊）。',
});

// 6. 選擇性內容群組 (OCG) Modal
new WatermarkStrategyModal({
    modalId: 'ocgKeywordsModal',
    openBtnId: 'openOCGKeywordsModalBtn',
    closeBtnId: 'closeOCGKeywordsModalBtn',
    applyBtnId: 'applyOCGKeywordsBtn',
    resetBtnId: 'resetOCGBtn',
    listContainerId: 'ocgListContainer',
    descId: 'ocgModalDesc',
    checkboxName: 'ocgItem',
    emptyIcon: '📭',
    emptyMessage: '當前 PDF 檔案中未偵測到任何「選擇性內容群組」。',
    mainCheckboxId: 'removeOCG',
    getDetectedMap: () => detectedOCGs,
    getDestroyList: () => ocgsToDestroy,
    getSuspectState: (key, entry) => isSuspectOCG(entry),
    getSortCompare: (a, b) => a[1].name.localeCompare(b[1].name),
    renderLabel: (labelEl, key, entry) => {
        labelEl.appendChild(document.createTextNode(`"${entry.name}"`));
    },
    applyMsgTemplate: (len) => `已成功套用「選擇性內容群組」清理設定！共選定隱藏 ${len} 個「選擇性內容群組」實例。`,
    resetMsg: '已將當前檔案中的「選擇性內容群組」清理選項回復為預設值（自動勾選名稱疑似浮水印之圖層，其餘安全保留）。',
});

// 7. 延伸圖形狀態 (ExtGState) Modal
new WatermarkStrategyModal({
    modalId: 'extGStateKeywordsModal',
    openBtnId: 'openExtGStateKeywordsModalBtn',
    closeBtnId: 'closeExtGStateKeywordsModalBtn',
    applyBtnId: 'applyExtGStateKeywordsBtn',
    resetBtnId: 'resetExtGStateBtn',
    listContainerId: 'extGStateListContainer',
    descId: 'extGStateModalDesc',
    checkboxName: 'extGStateItem',
    emptyIcon: '📭',
    emptyMessage: '當前 PDF 檔案中未偵測到任何「延伸圖形狀態」。',
    mainCheckboxId: 'removeExtGState',
    getDetectedMap: () => detectedExtGStates,
    getDestroyList: () => extGStatesToDestroy,
    getSuspectState: (key, entry) => isSuspectExtGState(entry),
    getSortCompare: (a, b) => {
        const pageA = a[1].pages && a[1].pages.length > 0 ? a[1].pages[0] : 0;
        const pageB = b[1].pages && b[1].pages.length > 0 ? b[1].pages[0] : 0;
        return pageA !== pageB ? pageA - pageB : a[1].keyName.localeCompare(b[1].keyName);
    },
    renderLabel: (labelEl, key, entry) => {
        const displayName = entry.keyName.startsWith('/') ? entry.keyName : `/${entry.keyName}`;
        const pageLabel = entry.pages && entry.pages.length > 0 ? ` (第 ${entry.pages.join(', ')} 頁)` : '';
        labelEl.appendChild(document.createTextNode(`${displayName} (${entry.detailText})${pageLabel}`));
    },
    applyMsgTemplate: (len) => `已成功套用「延伸圖形狀態」清理設定！共選定清理 ${len} 個「延伸圖形狀態」實例。`,
    resetMsg: '已將當前檔案中的「延伸圖形狀態」清理選項回復為預設值（自動勾選疑似浮水印的延伸狀態，其餘安全保留）。',
});

// ==========================================
// [Global Settings] 全域設定彈出視窗 (Modal) UI 綁定邏輯
// ==========================================
document.addEventListener('DOMContentLoaded', () => {
    const modal = document.getElementById('globalKeywordsModal');
    const keyInput = document.getElementById('keyKeywordsInput');
    const contentInput = document.getElementById('contentKeywordsInput');
    const transparencyInput = document.getElementById('transparencyThresholdInput');
    const transparencySlider = document.getElementById('transparencyThresholdSlider');
    const heuristicInput = document.getElementById('heuristicThresholdInput');
    const heuristicSlider = document.getElementById('heuristicThresholdSlider');
    const largeTextSizeInput = document.getElementById('largeTextSizeThresholdInput');
    const largeTextSizeSlider = document.getElementById('largeTextSizeThresholdSlider');

    const transparencyWarn = document.getElementById('transparencyExtremeWarn');
    const heuristicWarn = document.getElementById('heuristicExtremeWarn');

    function updateExtremeThresholdWarnings() {
        if (transparencyWarn && transparencyInput) {
            const val = parseFloat(transparencyInput.value);
            transparencyWarn.classList.toggle('hidden', isNaN(val) || val < 1);
        }
        if (heuristicWarn && heuristicInput) {
            const val = parseFloat(heuristicInput.value);
            heuristicWarn.classList.toggle('hidden', isNaN(val) || val > 0);
        }
    }

    // 雙向綁定：透明度滑桿與輸入框
    if (transparencySlider && transparencyInput) {
        transparencySlider.addEventListener('input', (e) => {
            transparencyInput.value = e.target.value;
            updateExtremeThresholdWarnings();
        });
        transparencyInput.addEventListener('input', (e) => {
            let val = parseFloat(e.target.value);
            if (!isNaN(val)) {
                if (val < 0) val = 0;
                if (val > 1) val = 1;
                transparencySlider.value = val;
            }
            updateExtremeThresholdWarnings();
        });
    }

    // 雙向綁定：智慧偵測滑桿與輸入框
    if (heuristicSlider && heuristicInput) {
        heuristicSlider.addEventListener('input', (e) => {
            heuristicInput.value = e.target.value;
            updateExtremeThresholdWarnings();
        });
        heuristicInput.addEventListener('input', (e) => {
            let val = parseFloat(e.target.value);
            if (!isNaN(val)) {
                if (val < 0) val = 0;
                if (val > 1) val = 1;
                heuristicSlider.value = val;
            }
            updateExtremeThresholdWarnings();
        });
    }

    if (largeTextSizeSlider && largeTextSizeInput) {
        largeTextSizeSlider.addEventListener('input', (e) => {
            largeTextSizeInput.value = e.target.value;
        });

        largeTextSizeInput.addEventListener('input', (e) => {
            const val = parseFloat(e.target.value);
            if (!isNaN(val)) {
                largeTextSizeSlider.value = val;
            }
        });
    }

    /**
     * 輔助函式：自動根據內容多寡調整 Textarea 的高度
     * @param {HTMLTextAreaElement} el - 目標文字方塊元素
     * @returns {void}
     */
    function adjustTextareaHeight(el) {
        el.style.height = 'auto';
        el.style.height = el.scrollHeight + 'px';
    }

    keyInput.addEventListener('input', () => adjustTextareaHeight(keyInput));
    contentInput.addEventListener('input', () => adjustTextareaHeight(contentInput));

    document.getElementById('openGlobalKeywordsModalBtn').addEventListener('click', () => {
        keyInput.value = WATERMARK_KEY_KEYWORDS.join(', ');
        contentInput.value = WATERMARK_CONTENT_KEYWORDS.join(', ');
        transparencyInput.value = TRANSPARENCY_THRESHOLD;
        if (transparencySlider) transparencySlider.value = TRANSPARENCY_THRESHOLD;
        if (heuristicInput) heuristicInput.value = HEURISTIC_THRESHOLD;
        if (heuristicSlider) heuristicSlider.value = HEURISTIC_THRESHOLD;
        if (largeTextSizeInput) largeTextSizeInput.value = LARGE_TEXT_SIZE_THRESHOLD;
        if (largeTextSizeSlider) largeTextSizeSlider.value = LARGE_TEXT_SIZE_THRESHOLD;
        updateExtremeThresholdWarnings();
        modal.classList.add('active');

        // 開啟時立即觸發高度適應，避免內容過長出現捲軸 (微幅延遲確保渲染計算精確)
        setTimeout(() => {
            adjustTextareaHeight(keyInput);
            adjustTextareaHeight(contentInput);
            const listContainer = modal.querySelector('.modal-list-container');
            if (listContainer) listContainer.scrollTop = 0;
        }, 50);
    });

    document.getElementById('closeGlobalKeywordsModalBtn').addEventListener('click', () => {
        modal.classList.remove('active');
    });

    document.getElementById('resetKeyKeywordsBtn').addEventListener('click', async () => {
        if (await customConfirm('確定要將「資源鍵名與圖層名稱關鍵字」回復為預設值嗎？')) {
            keyInput.value = DEFAULT_KEY_KEYWORDS.join(', ');
            adjustTextareaHeight(keyInput);
        }
    });

    document.getElementById('resetContentKeywordsBtn').addEventListener('click', async () => {
        if (await customConfirm('確定要將「頁面直接內容關鍵字」回復為預設值嗎？')) {
            contentInput.value = DEFAULT_CONTENT_KEYWORDS.join(', ');
            adjustTextareaHeight(contentInput);
        }
    });

    document.getElementById('resetTransparencyBtn').addEventListener('click', async () => {
        if (await customConfirm('確定要將「高透明度特徵門檻」回復為預設值嗎？')) {
            transparencyInput.value = DEFAULT_TRANSPARENCY_THRESHOLD;
            if (transparencySlider) transparencySlider.value = DEFAULT_TRANSPARENCY_THRESHOLD;
            updateExtremeThresholdWarnings();
        }
    });

    const resetHeuristicBtn = document.getElementById('resetHeuristicBtn');
    if (resetHeuristicBtn) {
        resetHeuristicBtn.addEventListener('click', async () => {
            if (await customConfirm('確定要將「高頻特徵門檻」回復為預設值嗎？')) {
                heuristicInput.value = DEFAULT_HEURISTIC_THRESHOLD;
                if (heuristicSlider) heuristicSlider.value = DEFAULT_HEURISTIC_THRESHOLD;
                updateExtremeThresholdWarnings();
            }
        });
    }

    const resetLargeTextSizeBtn = document.getElementById('resetLargeTextSizeBtn');
    if (resetLargeTextSizeBtn) {
        resetLargeTextSizeBtn.addEventListener('click', async () => {
            if (await customConfirm('確定要將「巨型文字特徵門檻」回復為預設值嗎？')) {
                if (largeTextSizeInput) largeTextSizeInput.value = DEFAULT_LARGE_TEXT_SIZE_THRESHOLD;
                if (largeTextSizeSlider) largeTextSizeSlider.value = DEFAULT_LARGE_TEXT_SIZE_THRESHOLD;
            }
        });
    }

    document.getElementById('saveGlobalKeywordsBtn').addEventListener('click', () => {
        const keysRaw = keyInput.value
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s);
        const contentsRaw = contentInput.value
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s);
        const thresholdRaw = parseFloat(transparencyInput.value);
        const finalThreshold = isNaN(thresholdRaw) ? DEFAULT_TRANSPARENCY_THRESHOLD : thresholdRaw;

        let finalHeuristicThreshold = DEFAULT_HEURISTIC_THRESHOLD;
        if (heuristicInput) {
            const hRaw = parseFloat(heuristicInput.value);
            finalHeuristicThreshold = isNaN(hRaw) ? DEFAULT_HEURISTIC_THRESHOLD : hRaw;
        }

        let finalLargeTextSizeThreshold = DEFAULT_LARGE_TEXT_SIZE_THRESHOLD;
        if (largeTextSizeInput) {
            const lRaw = parseFloat(largeTextSizeInput.value);
            finalLargeTextSizeThreshold = isNaN(lRaw) ? DEFAULT_LARGE_TEXT_SIZE_THRESHOLD : lRaw;
        }

        saveGlobalKeywords(keysRaw, contentsRaw, finalThreshold, finalHeuristicThreshold, finalLargeTextSizeThreshold);
        modal.classList.remove('active');
        addStatusMessage('已儲存自訂設定。', 'success');

        if (typeof selectedFile !== 'undefined' && selectedFile) {
            addStatusMessage('🔄 設定已變更，正在重新掃描 PDF...', 'info');
            prepareScanContext(selectedFile).then(({ previewBytes, needsPassword, decryptedSuccessfully }) => {
                renderPreview(previewBytes, needsPassword, decryptedSuccessfully);
            });
        }
    });
});

// ==========================================
// [Object Preview] 物件即時預覽彈窗 UI 邏輯
// ==========================================

/**
 * 輔助函式：安全地跳脫 HTML 特殊字元，防止 XSS

 * 開啟物件即時預覽彈窗
 * @param {string} strategyType - 策略類型 (如 'formXObjectItem', 'imageXObjectItem', 'directContentItem', 'annotItem', 'ocgItem')
 * @param {string} key - 物件鍵值或識別碼
 * @param {Object} entry - 物件資料實體
 * @returns {Promise<void>}
 */
async function openObjectPreview(strategyType, key, entry) {
    objectPreviewTitle.textContent = `🔍 即時預覽：正在載入項目...`;
    // 顯示載入動畫，隱藏 iframe（全部透過 CSS class 控制）
    objectPreviewSpinner.classList.remove('hidden');
    objectPreviewIframe.classList.add('hidden');

    // 若目前已有載入預覽，在覆蓋前先主動釋放該 Blob URL 防止記憶體洩漏
    const currentSrc = objectPreviewIframe.src;
    if (currentSrc && currentSrc.startsWith('blob:')) {
        URL.revokeObjectURL(currentSrc);
        const cacheIdx = previewUrlCache.indexOf(currentSrc);
        if (cacheIdx > -1) {
            previewUrlCache.splice(cacheIdx, 1);
        }
    }
    objectPreviewIframe.removeAttribute('src');
    objectPreviewModal.classList.add('active');

    try {
        if (!cachedDecryptedBytes) {
            throw new Error('無法讀取 PDF 原始資料。');
        }

        let previewUrl = '';

        const previewHandlers = {
            formXObjectItem: async () => {
                const targetPage =
                    entry.drawnPages && entry.drawnPages.length > 0 ? entry.drawnPages[0] : entry.pages[0];
                objectPreviewTitle.innerHTML = `🔍 表單外部物件預覽：/${escapeHTML(entry.keyName.replace(/^\//, ''))} (第 ${targetPage} 頁)`;
                return await generateFormXObjectPreviewUrl(entry.keyName, targetPage - 1, key);
            },
            imageXObjectItem: async () => {
                const targetPage =
                    entry.drawnPages && entry.drawnPages.length > 0 ? entry.drawnPages[0] : entry.pages[0];
                objectPreviewTitle.innerHTML = `🔍 影像外部物件預覽：/${escapeHTML(entry.keyName.replace(/^\//, ''))} (第 ${targetPage} 頁)`;
                return await generateImageXObjectPreviewUrl(entry.keyName, entry.rawStream, targetPage - 1);
            },
            directContentItem: async () => {
                objectPreviewTitle.innerHTML = `🔍 頁面直接內容預覽：串流 (第 ${entry.page} 頁)`;
                return await generateDirectContentPreviewUrl(key, entry.page - 1, entry.streamIndex);
            },
            annotItem: async () => {
                objectPreviewTitle.innerHTML = `🔍 註解預覽：${escapeHTML(entry.subtype)} (第 ${entry.page} 頁)`;
                return await generateAnnotationPreviewUrl(key, entry.page - 1, entry.annotIndex);
            },
            ocgItem: async () => {
                objectPreviewTitle.innerHTML = `🔍 圖層<strong class="preview-effect-badge">移除效果</strong>預覽：${escapeHTML(entry.name)} (全份文件)`;
                return await generateOCGPreviewUrl(key);
            },
            textBlocksItem: async () => {
                objectPreviewTitle.innerHTML = `🔍 巨型文字區塊<strong class="preview-effect-badge">移除效果</strong>預覽：第 ${entry.page} 頁`;
                return await generateTextBlocksPreviewUrl(entry.page - 1);
            },
            extGStateItem: async () => {
                const displayName = escapeHTML(entry.keyName.replace(/^\//, ''));
                objectPreviewTitle.innerHTML = `🔍 延伸圖形狀態<strong class="preview-effect-badge">移除半透明設定效果</strong>預覽：/${displayName} (全份文件)`;
                return await generateExtGStatePreviewUrl(key);
            },
        };

        if (previewHandlers[strategyType]) {
            previewUrl = await previewHandlers[strategyType]();
        }

        if (previewUrl) {
            objectPreviewIframe.classList.remove('hidden');
            objectPreviewIframe.src = previewUrl;
        } else {
            throw new Error('不支援此物件類型的預覽。');
        }
    } catch (err) {
        console.error('預覽生成失敗', err);
        objectPreviewTitle.textContent = `❌ 預覽失敗：${err.message}`;
        addStatusMessage(`預覽失敗：${err.message}`, 'error');
    } finally {
        objectPreviewSpinner.classList.add('hidden');
    }
}

/**
 * 關閉物件即時預覽彈窗，並即時釋放該預覽 PDF 的 Blob URL 以防止記憶體洩漏
 * @returns {void}
 */
function closeObjectPreview() {
    objectPreviewModal.classList.remove('active');

    // 即時釋放預覽 PDF 的 Blob URL 記憶體
    const currentSrc = objectPreviewIframe.src;
    if (currentSrc && currentSrc.startsWith('blob:')) {
        try {
            URL.revokeObjectURL(currentSrc);
            // 從快取清單中移出，避免後續重複釋放
            const cacheIdx = previewUrlCache.indexOf(currentSrc);
            if (cacheIdx > -1) {
                previewUrlCache.splice(cacheIdx, 1);
            }
        } catch (e) {
            console.warn('釋放即時預覽 Blob URL 失敗:', e);
        }
    }
    objectPreviewIframe.removeAttribute('src');
    objectPreviewIframe.classList.add('hidden');
    objectPreviewSpinner.classList.add('hidden');
}

// 綁定關閉預覽彈窗事件
document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('closeObjectPreviewModalBtn').addEventListener('click', closeObjectPreview);
});
