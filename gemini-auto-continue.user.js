// ==UserScript==
// @name         مُكمِّل جيميناي التلقائي v6 (Auto-Continue + Auto-Reload + WakeLock)
// @namespace    https://github.com/yusufaabozeed/gemini-auto-continue
// @version      6.0.0
// @description  يراقب حالة جيميناي والـ subagents ويبعت "كمل" تلقائياً، ويعمل Reload عند التعليق، ويمنع الشاشة والجهاز من النوم (Wake Lock) طول ما هو شغال.
// @author       yusufaabozeed
// @match        https://gemini.google.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(() => {
  "use strict";

  const PANEL_ID = "gac-bm-panel";
  if (document.getElementById(PANEL_ID)) return;

  const CFG_KEY = "gac_v5_cfg";
  const STATE_KEY = "gac_v5_runtime";

  let cfg = {
    promptText: "كمل",
    maxLoops: 5,
    hangMinutes: 5,
    stopKeyword: "",
    keepAwake: true,
    collapsed: false
  };
  try {
    const saved = JSON.parse(localStorage.getItem(CFG_KEY) || "null");
    if (saved && typeof saved === "object") cfg = Object.assign(cfg, saved);
  } catch (_) {}

  let runtime = {
    autoResume: false,
    sentCount: 0,
    consecutiveReloads: 0,
    targetUrl: ""
  };
  try {
    const savedRt = JSON.parse(localStorage.getItem(STATE_KEY) || "null");
    if (savedRt && typeof savedRt === "object") runtime = Object.assign(runtime, savedRt);
  } catch (_) {}

  let isRunning = false;
  let sentCount = runtime.autoResume ? (Number(runtime.sentCount) || 0) : 0;
  // States: IDLE | SENDING | WAITING_START | WORKING
  let state = "IDLE";
  let prevResponseCount = 0;
  let wasSubagentsRunning = false;
  let lastActivityAt = Date.now();
  let lastActivitySig = "";
  let finishDebounceTimer = null;
  let evalThrottleTimer = null;
  let domObserver = null;
  let safetyInterval = null;
  let lastStatusText = "";
  let lastStatusMode = "";
  let wakeLockSentinel = null;

  function saveCfg() {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (_) {}
  }

  function saveRuntime(patch) {
    Object.assign(runtime, patch);
    try { localStorage.setItem(STATE_KEY, JSON.stringify(runtime)); } catch (_) {}
  }

  // --- Screen Wake Lock (prevents display & idle sleep while tab is visible) ---
  async function acquireWakeLock() {
    if (!cfg.keepAwake || !("wakeLock" in navigator)) {
      updateWakeBadge();
      return;
    }
    try {
      if (wakeLockSentinel && !wakeLockSentinel.released) return;
      wakeLockSentinel = await navigator.wakeLock.request("screen");
      wakeLockSentinel.addEventListener("release", () => {
        wakeLockSentinel = null;
        updateWakeBadge();
      });
    } catch (_) {
      wakeLockSentinel = null;
    }
    updateWakeBadge();
  }

  async function releaseWakeLock() {
    if (wakeLockSentinel) {
      try { await wakeLockSentinel.release(); } catch (_) {}
      wakeLockSentinel = null;
    }
    updateWakeBadge();
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && isRunning && cfg.keepAwake) {
      acquireWakeLock();
    }
  });

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getResponses() {
    return Array.from(document.querySelectorAll("model-response"));
  }

  function getLatestResponse() {
    const list = getResponses();
    if (list.length) return list[list.length - 1];
    const fallback = document.querySelectorAll('.model-response-text, message-content, [data-message-author-role="model"]');
    return fallback.length ? fallback[fallback.length - 1] : null;
  }

  function getLatestResponseText() {
    const last = getLatestResponse();
    return last ? (last.innerText || last.textContent || "").trim() : "";
  }

  function getInputBox() {
    const sels = [
      'rich-textarea div.ql-editor[contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'textarea[aria-label]'
    ];
    for (const s of sels) {
      const el = document.querySelector(s);
      if (isVisible(el)) return el;
    }
    return null;
  }

  function getStopButton() {
    const sels = [
      'button.send-button.stop',
      'button.stop-button',
      'button[data-test-id="stop-button"]',
      'button[aria-label*="Stop"]',
      'button[aria-label*="stop"]',
      'button[aria-label*="إيقاف"]',
      'button[aria-label*="ايقاف"]',
      'button[mattooltip*="Stop"]',
      'button[mattooltip*="إيقاف"]'
    ];
    for (const s of sels) {
      const b = document.querySelector(s);
      if (b && !b.closest("#" + PANEL_ID) && isVisible(b) && !b.disabled) return b;
    }
    const icons = document.querySelectorAll("button mat-icon, button .google-symbols, button .material-symbols-outlined, button .material-icons");
    for (const ic of icons) {
      if (ic.closest("#" + PANEL_ID)) continue;
      const n = (ic.getAttribute("fonticon") || ic.getAttribute("data-mat-icon-name") || ic.textContent || "").trim().toLowerCase();
      if (n === "stop" || n === "stop_circle" || n === "stop_rounded") {
        const b = ic.closest("button");
        if (isVisible(b) && !b.disabled) return b;
      }
    }
    return null;
  }

  function getSendButton() {
    const sels = [
      'button.send-button:not(.stop)',
      'button.submit:not(.stop)',
      'button[data-test-id="send-button"]',
      'button[aria-label="Send message"]',
      'button[aria-label="إرسال الرسالة"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="إرسال"]',
      'button[aria-label*="ارسال"]',
      'button[mattooltip*="Send"]',
      'button[mattooltip*="إرسال"]'
    ];
    for (const s of sels) {
      const b = document.querySelector(s);
      if (b && !b.closest("#" + PANEL_ID) && isVisible(b)) return b;
    }
    const icons = document.querySelectorAll("button mat-icon, button .google-symbols, button .material-symbols-outlined, button .material-icons");
    for (const ic of icons) {
      if (ic.closest("#" + PANEL_ID)) continue;
      const n = (ic.getAttribute("fonticon") || ic.getAttribute("data-mat-icon-name") || ic.textContent || "").trim().toLowerCase();
      if (n === "send" || n === "arrow_upward") {
        const b = ic.closest("button");
        if (isVisible(b)) return b;
      }
    }
    return null;
  }

  function isButtonEnabled(btn) {
    if (!btn) return false;
    return !btn.disabled && btn.getAttribute("aria-disabled") !== "true";
  }

  function getRunningSubagentsLabel() {
    const rx = /^(?:\d+\s+(?:of\s+\d+\s+)?)?subagents?\s+running$/i;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      const txt = (node.nodeValue || "").trim();
      if (!txt || txt.length > 50) continue;
      if (rx.test(txt)) {
        const el = node.parentElement;
        if (el && !el.closest("#" + PANEL_ID) && isVisible(el)) {
          return txt;
        }
      }
    }
    return null;
  }

  function hasGeminiErrorBanner() {
    const errorRx = /(something went wrong|network error|unable to reach|حدث خطأ|خطأ في الشبكة|تعذر الاتصال)/i;
    const candidates = document.querySelectorAll('[role="alert"], .error-message, .snackbar, mat-snack-bar-container, model-response .error');
    for (const el of candidates) {
      if (el.closest("#" + PANEL_ID)) continue;
      if (isVisible(el) && errorRx.test(el.textContent || "")) return true;
    }
    return false;
  }

  function getWorkState() {
    const subLabel = getRunningSubagentsLabel();
    if (subLabel) {
      return { type: "subagents", label: "شغال: " + subLabel };
    }

    if (getStopButton()) {
      return { type: "stop", label: "جيميناي يعمل الآن..." };
    }

    const busySelectors = [
      'model-response[aria-busy="true"]',
      'mat-progress-spinner',
      'mat-progress-bar',
      '[role="progressbar"]',
      '.loading-indicator',
      '.response-streaming',
      '.thinking-indicator',
      '.avatar-spinner'
    ];
    for (const s of busySelectors) {
      const els = document.querySelectorAll(s);
      for (const el of els) {
        if (el.closest("#" + PANEL_ID)) continue;
        if (isVisible(el)) return { type: "busy", label: "جيميناي يعمل الآن..." };
      }
    }

    const lastResp = getLatestResponse();
    if (lastResp && lastResp.tagName === "MODEL-RESPONSE") {
      const hasActions = Boolean(
        lastResp.querySelector(
          'message-actions button, .response-footer button, button[aria-label*="Copy"], button[aria-label*="نسخ"], button[aria-label*="Good response"], button[aria-label*="رد جيد"], button[aria-label*="More"], button[aria-label*="المزيد"]'
        )
      );
      if (!hasActions) {
        return { type: "no_footer", label: "جيميناي يجهّز الرد..." };
      }
    }

    return null;
  }

  function updateActivitySignature(work) {
    const respCount = getResponses().length;
    const textLen = getLatestResponseText().length;
    const subTxt = work && work.type === "subagents" ? work.label : "";
    const sig = respCount + "|" + textLen + "|" + subTxt;
    if (sig !== lastActivitySig) {
      lastActivitySig = sig;
      lastActivityAt = Date.now();
    }
  }

  function triggerAutoReload(reason) {
    const maxConsecutive = 3;
    if ((runtime.consecutiveReloads || 0) >= maxConsecutive) {
      stop("توقف بعد " + maxConsecutive + " محاولات إعادة تحميل متتالية");
      return;
    }
    setStatus(reason + " — جاري إعادة تحميل الصفحة...", "busy");
    saveRuntime({
      autoResume: true,
      sentCount,
      consecutiveReloads: (runtime.consecutiveReloads || 0) + 1,
      targetUrl: location.href
    });
    setTimeout(() => location.reload(), 800);
  }

  function setInputText(el, text) {
    el.focus();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      return;
    }

    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("delete", false, null);
      document.execCommand("insertText", false, text);
    } catch (_) {}

    if (!(el.innerText || "").trim()) {
      el.textContent = text;
    }

    el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    el.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true, composed: true }));
  }

  function clickElementReliably(btn) {
    btn.focus();
    ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach((evType) => {
      try {
        btn.dispatchEvent(new MouseEvent(evType, { bubbles: true, cancelable: true, composed: true, view: window }));
      } catch (_) {}
    });
    try { btn.click(); } catch (_) {}
  }

  function sendContinue(onDone) {
    const input = getInputBox();
    if (!input) {
      setStatus("تعذر العثور على مربع الكتابة", "idle");
      onDone(false);
      return;
    }
    const msg = (cfg.promptText || "كمل").trim();
    if (!msg) {
      onDone(false);
      return;
    }

    prevResponseCount = getResponses().length;
    setInputText(input, msg);

    let attempts = 0;
    const maxAttempts = 12;

    function trySubmit() {
      if (!isRunning) {
        onDone(false);
        return;
      }
      attempts += 1;
      const btn = getSendButton();

      if (btn && isButtonEnabled(btn)) {
        clickElementReliably(btn);
        setTimeout(() => {
          const curInput = getInputBox();
          const stillHasText = curInput && (curInput.innerText || curInput.value || "").trim() === msg;
          if (stillHasText && !getWorkState()) {
            curInput.focus();
            ["keydown", "keypress", "keyup"].forEach((t) => {
              curInput.dispatchEvent(new KeyboardEvent(t, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true }));
            });
          }
          onDone(true);
        }, 350);
        return;
      }

      if (attempts < maxAttempts) {
        setTimeout(trySubmit, 150);
      } else {
        input.focus();
        ["keydown", "keypress", "keyup"].forEach((t) => {
          input.dispatchEvent(new KeyboardEvent(t, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true }));
        });
        onDone(true);
      }
    }

    setTimeout(trySubmit, 150);
  }

  // --- UI Construction (Pure DOM, Zero innerHTML) ---
  function mk(tag, styles, text) {
    const el = document.createElement(tag);
    if (styles) Object.assign(el.style, styles);
    if (text !== undefined) el.textContent = text;
    return el;
  }

  const panel = mk("div", {
    position: "fixed",
    bottom: "24px",
    left: "24px",
    zIndex: "2147483647",
    width: "300px",
    background: "#1e1f24",
    color: "#e3e3e3",
    border: "1px solid #3c4043",
    borderRadius: "16px",
    boxShadow: "0 10px 30px rgba(0,0,0,0.45)",
    fontFamily: "Segoe UI, Tahoma, Arial, sans-serif",
    direction: "rtl",
    textAlign: "right",
    fontSize: "13px",
    overflow: "hidden"
  });
  panel.id = PANEL_ID;

  const header = mk("div", {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    padding: "10px 14px",
    background: "#282a2f",
    borderBottom: "1px solid #3c4043",
    cursor: "move",
    userSelect: "none"
  });

  const titleWrap = mk("div", { display: "flex", alignItems: "center", gap: "8px", fontWeight: "600", color: "#fff" });
  const dot = mk("span", { width: "9px", height: "9px", borderRadius: "50%", background: "#9aa0a6", display: "inline-block" });
  titleWrap.appendChild(dot);
  titleWrap.appendChild(mk("span", null, "مُكمِّل جيميناي v6"));

  const btnGroup = mk("div", { display: "flex", gap: "4px" });
  const minBtn = mk("button", { background: "transparent", border: "none", color: "#bdc1c6", fontSize: "15px", cursor: "pointer", padding: "2px 6px" }, cfg.collapsed ? "+" : "−");
  const closeBtn = mk("button", { background: "transparent", border: "none", color: "#bdc1c6", fontSize: "15px", cursor: "pointer", padding: "2px 6px" }, "×");
  btnGroup.appendChild(minBtn);
  btnGroup.appendChild(closeBtn);
  header.appendChild(titleWrap);
  header.appendChild(btnGroup);

  const body = mk("div", {
    padding: "12px 14px",
    display: cfg.collapsed ? "none" : "flex",
    flexDirection: "column",
    gap: "10px"
  });
  if (cfg.collapsed) panel.style.width = "auto";

  const inputStyle = {
    background: "#131314",
    color: "#e8eaed",
    border: "1px solid #444746",
    borderRadius: "8px",
    padding: "7px 9px",
    fontSize: "12.5px",
    outline: "none",
    width: "100%",
    boxSizing: "border-box"
  };

  function makeField(labelText, type, val, placeholder) {
    const wrap = mk("div", { display: "flex", flexDirection: "column", gap: "4px", flex: "1" });
    wrap.appendChild(mk("label", { fontSize: "11.5px", color: "#bdc1c6" }, labelText));
    const inp = mk("input", inputStyle);
    inp.type = type;
    inp.value = val;
    if (placeholder) inp.placeholder = placeholder;
    wrap.appendChild(inp);
    return { wrap, inp };
  }

  const fPrompt = makeField("رسالة الإكمال:", "text", cfg.promptText, "كمل");
  const row = mk("div", { display: "flex", gap: "8px" });
  const fMax = makeField("الحد الأقصى (0=∞):", "number", String(cfg.maxLoops), "5");
  fMax.inp.min = "0";
  const fHang = makeField("ريلود عند التعليق (دقائق):", "number", String(cfg.hangMinutes), "5");
  fHang.inp.min = "0";
  row.appendChild(fMax.wrap);
  row.appendChild(fHang.wrap);
  const fStop = makeField("كلمة التوقف (اختياري):", "text", cfg.stopKeyword, "مثال: تم الانتهاء");

  // Keep Awake toggle row
  const wakeRow = mk("label", {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    background: "#131314",
    border: "1px solid #33353a",
    borderRadius: "8px",
    padding: "7px 10px",
    fontSize: "12px",
    color: "#e8eaed",
    cursor: "pointer"
  });
  const wakeLeft = mk("span", { display: "flex", alignItems: "center", gap: "6px" });
  const wakeCb = document.createElement("input");
  wakeCb.type = "checkbox";
  wakeCb.checked = Boolean(cfg.keepAwake);
  wakeLeft.appendChild(wakeCb);
  wakeLeft.appendChild(mk("span", null, "منع نوم الشاشة (Wake Lock)"));
  const wakeBadge = mk("span", { fontSize: "11px", color: "#9aa0a6" }, "غير نشط");
  wakeRow.appendChild(wakeLeft);
  wakeRow.appendChild(wakeBadge);

  function updateWakeBadge() {
    if (wakeLockSentinel && !wakeLockSentinel.released) {
      wakeBadge.textContent = "☕ نشط";
      wakeBadge.style.color = "#81c995";
    } else if (!("wakeLock" in navigator)) {
      wakeBadge.textContent = "غير مدعوم";
      wakeBadge.style.color = "#f28b82";
    } else {
      wakeBadge.textContent = "غير نشط";
      wakeBadge.style.color = "#9aa0a6";
    }
  }

  const statusBox = mk("div", {
    background: "#131314",
    border: "1px solid #33353a",
    borderRadius: "8px",
    padding: "8px 10px",
    fontSize: "12px",
    color: "#c4c7c5",
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: "8px"
  });
  const statusText = mk("span", null, "متوقف");
  const counterText = mk("span", { fontWeight: "700", color: "#8ab4f8", whiteSpace: "nowrap" }, "");
  statusBox.appendChild(statusText);
  statusBox.appendChild(counterText);

  const actions = mk("div", { display: "flex", gap: "8px" });
  const startBtn = mk("button", {
    flex: "1",
    border: "none",
    borderRadius: "10px",
    padding: "9px 12px",
    fontSize: "13px",
    fontWeight: "600",
    cursor: "pointer",
    background: "#1a73e8",
    color: "#fff"
  }, "تشغيل");
  const resetBtn = mk("button", {
    border: "none",
    borderRadius: "10px",
    padding: "9px 12px",
    fontSize: "13px",
    fontWeight: "600",
    cursor: "pointer",
    background: "#303134",
    color: "#e8eaed"
  }, "تصفير");
  actions.appendChild(startBtn);
  actions.appendChild(resetBtn);

  body.appendChild(fPrompt.wrap);
  body.appendChild(row);
  body.appendChild(fStop.wrap);
  body.appendChild(wakeRow);
  body.appendChild(statusBox);
  body.appendChild(actions);

  panel.appendChild(header);
  panel.appendChild(body);
  document.body.appendChild(panel);

  function setStatus(txt, mode) {
    if (txt !== lastStatusText) {
      lastStatusText = txt;
      statusText.textContent = txt;
    }
    if (mode !== lastStatusMode) {
      lastStatusMode = mode;
      dot.style.background = mode === "active" ? "#34a853" : mode === "busy" ? "#fbbc04" : "#9aa0a6";
      dot.style.boxShadow = mode === "active" ? "0 0 8px #34a853" : mode === "busy" ? "0 0 8px #fbbc04" : "none";
    }
  }

  function updateCounter() {
    const m = Number(cfg.maxLoops) || 0;
    counterText.textContent = m > 0 ? sentCount + " / " + m : sentCount + " / ∞";
  }

  function syncInputs() {
    cfg.promptText = fPrompt.inp.value.trim() || "كمل";
    cfg.maxLoops = Math.max(0, parseInt(fMax.inp.value, 10) || 0);
    cfg.hangMinutes = Math.max(0, parseInt(fHang.inp.value, 10) || 0);
    cfg.stopKeyword = fStop.inp.value.trim();
    cfg.keepAwake = Boolean(wakeCb.checked);
    saveCfg();
    updateCounter();
    if (isRunning) {
      if (cfg.keepAwake) acquireWakeLock();
      else releaseWakeLock();
    }
  }

  function clearTimers() {
    if (finishDebounceTimer) { clearTimeout(finishDebounceTimer); finishDebounceTimer = null; }
    if (evalThrottleTimer) { clearTimeout(evalThrottleTimer); evalThrottleTimer = null; }
  }

  function stop(reason) {
    isRunning = false;
    state = "IDLE";
    wasSubagentsRunning = false;
    clearTimers();
    if (domObserver) { domObserver.disconnect(); domObserver = null; }
    if (safetyInterval) { clearInterval(safetyInterval); safetyInterval = null; }
    releaseWakeLock();
    saveRuntime({ autoResume: false, consecutiveReloads: 0 });
    startBtn.textContent = "تشغيل";
    startBtn.style.background = "#1a73e8";
    setStatus(reason || "متوقف", "idle");
  }

  function triggerNextTurn() {
    if (!isRunning || state === "SENDING") return;
    const work = getWorkState();
    if (work) {
      state = "WORKING";
      if (work.type === "subagents") wasSubagentsRunning = true;
      setStatus(work.label, "busy");
      return;
    }

    const latestText = getLatestResponseText();
    const sw = (cfg.stopKeyword || "").trim();
    if (sw && latestText.toLowerCase().includes(sw.toLowerCase())) {
      stop("تم الإيقاف (وُجدت كلمة التوقف)");
      return;
    }

    const m = Number(cfg.maxLoops) || 0;
    if (m > 0 && sentCount >= m) {
      stop("اكتمل الحد الأقصى (" + m + ")");
      return;
    }

    wasSubagentsRunning = false;
    state = "SENDING";
    setStatus("جاري إرسال الرسالة...", "active");
    sendContinue((ok) => {
      if (!isRunning) return;
      if (ok) {
        sentCount += 1;
        updateCounter();
        lastActivityAt = Date.now();
        saveRuntime({ autoResume: true, sentCount, consecutiveReloads: 0, targetUrl: location.href });
        state = "WAITING_START";
        setStatus("تم الإرسال — بانتظار بدء الإيجنت...", "active");
      } else {
        state = "WORKING";
      }
    });
  }

  function evaluateState() {
    if (!isRunning || state === "SENDING") return;
    const work = getWorkState();
    updateActivitySignature(work);

    if (hasGeminiErrorBanner()) {
      triggerAutoReload("تم رصد خطأ في جيميناي");
      return;
    }

    const hangMs = (Number(cfg.hangMinutes) || 0) * 60 * 1000;
    if (hangMs > 0 && (state === "WORKING" || state === "WAITING_START")) {
      if (Date.now() - lastActivityAt >= hangMs) {
        triggerAutoReload("جيميناي متوقف بلا استجابة");
        return;
      }
    }

    if (state === "WAITING_START") {
      if (work || getResponses().length > prevResponseCount) {
        state = "WORKING";
        lastActivityAt = Date.now();
        if (work && work.type === "subagents") wasSubagentsRunning = true;
        if (finishDebounceTimer) { clearTimeout(finishDebounceTimer); finishDebounceTimer = null; }
        setStatus(work ? work.label : "جيميناي بدأ الرد...", "busy");
      }
      return;
    }

    if (state === "WORKING") {
      if (work) {
        if (work.type === "subagents") wasSubagentsRunning = true;
        if (finishDebounceTimer) { clearTimeout(finishDebounceTimer); finishDebounceTimer = null; }
        setStatus(work.label, "busy");
        return;
      }

      if (!finishDebounceTimer) {
        const verifyMs = wasSubagentsRunning ? 4000 : 1500;
        setStatus(wasSubagentsRunning ? "اكتملت الـ subagents — بانتظار الرد النهائي..." : "انتهى الإيجنت — جاري التأكد...", "active");
        finishDebounceTimer = setTimeout(() => {
          finishDebounceTimer = null;
          if (!isRunning) return;
          const stillWorking = getWorkState();
          if (stillWorking) {
            if (stillWorking.type === "subagents") wasSubagentsRunning = true;
            setStatus(stillWorking.label, "busy");
          } else {
            triggerNextTurn();
          }
        }, verifyMs);
      }
    }
  }

  function scheduleEvaluate() {
    if (!isRunning || evalThrottleTimer) return;
    evalThrottleTimer = setTimeout(() => {
      evalThrottleTimer = null;
      evaluateState();
    }, 350);
  }

  function start(fromAutoResume) {
    syncInputs();
    isRunning = true;
    wasSubagentsRunning = false;
    lastActivityAt = Date.now();
    lastActivitySig = "";
    clearTimers();

    if (cfg.keepAwake) acquireWakeLock();
    saveRuntime({ autoResume: true, sentCount, targetUrl: location.href });
    startBtn.textContent = "إيقاف";
    startBtn.style.background = "#d93025";

    const work = getWorkState();
    if (work) {
      state = "WORKING";
      if (work.type === "subagents") wasSubagentsRunning = true;
      setStatus(work.label, "busy");
    } else if (fromAutoResume) {
      state = "WORKING";
      setStatus("تمت إعادة التحميل — جاري فحص الحالة...", "active");
      finishDebounceTimer = setTimeout(() => {
        finishDebounceTimer = null;
        if (!isRunning) return;
        const w = getWorkState();
        if (w) {
          if (w.type === "subagents") wasSubagentsRunning = true;
          setStatus(w.label, "busy");
        } else {
          triggerNextTurn();
        }
      }, 3000);
    } else {
      state = "WORKING";
      triggerNextTurn();
    }

    domObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const t = m.target;
        const el = t && t.nodeType === 1 ? t : t && t.parentElement;
        if (el && !el.closest("#" + PANEL_ID)) {
          scheduleEvaluate();
          return;
        }
      }
    });
    domObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-busy", "aria-label", "disabled"]
    });
    safetyInterval = setInterval(evaluateState, 1500);
  }

  startBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (isRunning) stop("متوقف");
    else start(false);
  });
  resetBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    sentCount = 0;
    saveRuntime({ sentCount: 0, consecutiveReloads: 0 });
    updateCounter();
  });
  [fPrompt.inp, fMax.inp, fHang.inp, fStop.inp, wakeCb].forEach((i) => i.addEventListener("change", syncInputs));

  let collapsed = Boolean(cfg.collapsed);
  minBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    collapsed = !collapsed;
    cfg.collapsed = collapsed;
    saveCfg();
    body.style.display = collapsed ? "none" : "flex";
    panel.style.width = collapsed ? "auto" : "300px";
    minBtn.textContent = collapsed ? "+" : "−";
  });

  closeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    stop("متوقف");
    panel.remove();
  });

  let drag = false, ox = 0, oy = 0;
  header.addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) return;
    drag = true;
    const r = panel.getBoundingClientRect();
    ox = e.clientX - r.left;
    oy = e.clientY - r.top;
    panel.style.bottom = "auto";
    panel.style.left = r.left + "px";
    panel.style.top = r.top + "px";
  });
  window.addEventListener("mousemove", (e) => {
    if (!drag) return;
    panel.style.left = Math.max(8, Math.min(window.innerWidth - panel.offsetWidth - 8, e.clientX - ox)) + "px";
    panel.style.top = Math.max(8, Math.min(window.innerHeight - panel.offsetHeight - 8, e.clientY - oy)) + "px";
  });
  window.addEventListener("mouseup", () => { drag = false; });

  updateCounter();
  updateWakeBadge();

  if (runtime.autoResume) {
    setTimeout(() => {
      if (!isRunning) start(true);
    }, 2500);
  }
})();