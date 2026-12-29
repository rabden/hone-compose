import { useState, useEffect, useRef, useCallback, useMemo, type MouseEvent as ReactMouseEvent } from "react";
import {
  createAdapter,
  isEditableElement,
  toTopViewport,
  computeInferenceOptions,
  resolveReplacementSpan,
  resolveActiveContext,
  resolveDeepActiveElement,
  type InferredSelection,
  type ActiveContext,
  type EditableAdapter,
} from "./adapters";
import { GoogleDocsAdapter } from "./google-docs";
import { copyForManualPaste } from "./rich-editor-replace";
import { autoPositionElement, type VirtualElement } from "./positioning";
import { ActionRegistry, type ActionHandler } from "./actions";
import { FloatingActionMenu, type MenuItem, type MenuView } from "./floating-action-menu";
import { OverlayToast, TriggerDot } from "./overlay-chrome";
import { TargetHighlight } from "./target-highlight";
import {
  consumeKeyboardEvent,
  isActivationKey,
  shouldSuppressActivationKey,
} from "./keyboard-guard";
import { wordDiff, type DiffToken } from "./word-diff";
import type { ProofreadFix, ProofreadIssue } from "./proofread-issues";
import {
  LiveProofreader,
  type HoverCardState,
} from "./live-proofread";
import { SuggestionCard } from "./suggestion-card";
import { clearRangeMirror, getSpansClientRects } from "./span-geometry";
import { getProviderLabel } from "../providers";
import { addDeepEventListener, findDeepActiveEditable, observeDeepMutations } from "./frame-events";
import { isGoogleDocsEventTarget, isGoogleDocsHost } from "./editor-detection";


/** Realm-safe native field check (inputs inside iframes are not instanceof ours). */
function isNativeTextField(el: Element | null | undefined): boolean {
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA");
}

/**
 * Focus target as Hone should treat it. Google Docs routes typing through a hidden
 * iframe; focus landing inside that iframe belongs to the Docs adapter, which is
 * keyed on the iframe element itself.
 */
function editableFocusTarget(target: Element | null): Element | null {
  if (!target) return null;
  try {
    const frame = target.ownerDocument.defaultView?.frameElement ?? null;
    if (frame && isGoogleDocsEventTarget(frame)) return frame;
    if (
      isGoogleDocsHost() &&
      frame &&
      (frame as HTMLElement).classList?.contains("docs-texteventtarget-iframe")
    ) {
      return frame;
    }
  } catch {
    /* cross-origin frame */
  }
  return target;
}

/**
 * Verify `node` and every ancestor containing frame remain connected to the
 * top document (an element inside a removed iframe still reports isConnected).
 */
function isConnectedToTopDocument(node: Node | null): boolean {
  let cur: Node | null = node;
  for (let depth = 0; cur && depth < 16; depth++) {
    if (!cur.isConnected) return false;
    const doc =
      cur.ownerDocument ??
      (cur.nodeType === Node.DOCUMENT_NODE ? (cur as Document) : null);
    if (!doc) return false;
    if (doc === document) return true;
    let frame: Element | null;
    try {
      frame = doc.defaultView?.frameElement ?? null;
    } catch {
      return false;
    }
    if (!frame) return false;
    cur = frame;
  }
  return false;
}

interface Toast {
  message: string;
  type: "success" | "error";
}

interface Shortcut {
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  action: string;
}

type CardApplyTarget = InferredSelection & {
  fieldSnapshot: string;
  adapter: EditableAdapter;
};

export default function App({
  portalContainer,
  initialTarget,
  initialCommand,
}: {
  portalContainer?: HTMLElement;
  initialTarget?: Element | null;
  initialCommand?: string | null;
}) {
  void portalContainer;
  const [activeContext, setActiveContext] = useState<ActiveContext | null>(
    null,
  );
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const toastTimerRef = useRef(0);
  const [shortcut, setShortcut] = useState<Shortcut | null>(null);
  const [dropdownShortcut, setDropdownShortcut] = useState<Shortcut>({
    key: "d",
    ctrl: false,
    alt: true,
    shift: true,
    meta: false,
    action: "toggle_menu",
  });
  const [hideDot, setHideDot] = useState(false);
  const [inferenceOptions, setInferenceOptions] = useState<Record<string, unknown> | null>(null);
  const [selectedInferenceLevel, setSelectedInferenceLevel] = useState<
    "selection" | "sentence" | "paragraph" | "field" | null
  >(null);
  const [menuPos, setMenuPos] = useState({ top: 0, left: 0 });
  const [focusedActionIdx, setFocusedActionIdx] = useState(0);
  const [actions, setActions] = useState<ActionHandler[]>([]);
  const [isAiProcessing, setIsAiProcessing] = useState(false);
  const [processingSpan, setProcessingSpan] = useState<{
    start: number;
    end: number;
  } | null>(null);
  const [processingAdapter, setProcessingAdapter] = useState<EditableAdapter | null>(null);
  const [actionConfirm, setActionConfirm] = useState<{
    action: string;
    actionLabel: string;
    override?: InferredSelection;
    extraParams?: Record<string, string>;
  } | null>(null);

  // New Generalized Card & Settings states
  const [previewInCard, setPreviewInCard] = useState<boolean>(true);
  // Start null so LiveProofreader is never instantiated before storage confirms it is enabled.
  const [liveProofread, setLiveProofread] = useState<boolean | null>(null);
  const [cardResultText, setCardResultText] = useState<string>("");
  const [cardDiff, setCardDiff] = useState<DiffToken[] | null>(null);
  const [loadingActionId, setLoadingActionId] = useState<string | null>(null);
  const [revealMenuOverride, setRevealMenuOverride] = useState<boolean>(false);
  
  // Active view inside the morphed pill strip (lifted to allow unified keyboard navigation)
  const [menuView, setMenuView] = useState<MenuView>("main");
  const menuViewRef = useRef<MenuView>("main");
  const hasStripActionsRef = useRef(true);
  const backFocusIndexRef = useRef<{ tone: number; length: number }>({ tone: 0, length: 0 });

  const menuRef = useRef<HTMLDivElement>(null);
  const registryRef = useRef<ActionRegistry | null>(null);
  const actionsLoadedRef = useRef(false);
  const actionsLoadingRef = useRef<Promise<void> | null>(null);
  const actionsLoadSeqRef = useRef(0);
  const hasAdoptedInitialRef = useRef(false);
  const hasHandledInitialCommandRef = useRef(false);
  const focusedActionIdxRef = useRef(0);
  const suppressKeysUntilRef = useRef(0);
  const dotRef = useRef<HTMLButtonElement>(null);
  const isInsideShadow = useRef(false);
  const actionConfirmRef = useRef(false);
  const isAiProcessingRef = useRef(false);
  const aiRequestIdRef = useRef(0);
  const editorElementRef = useRef<HTMLElement | null>(null);
  const savedSelectionRef = useRef<unknown>(null);
  const activeContextRef = useRef<ActiveContext | null>(null);
  const processingAdapterRef = useRef<EditableAdapter | null>(null);
  const processingSpanRef = useRef<{ start: number; end: number } | null>(null);
  const anchorRectRef = useRef<DOMRect | null>(null);
  const rafRef = useRef(0);

  // New refs for card state management
  const loadingActionIdRef = useRef<string | null>(null);
  const cardActionIdRef = useRef<string | null>(null);
  const [cardActionId, setCardActionId] = useState<string | null>(null);
  const cardApplyTextRef = useRef("");
  const cardOverrideInferenceRef = useRef<InferredSelection | undefined>(undefined);
  const cardApplyTargetRef = useRef<CardApplyTarget | null>(null);
  const lastAcceptedFieldTextRef = useRef<string | null>(null);
  const blurTimeoutRef = useRef(0);
  const pendingDispatchSeqRef = useRef(0);
  const heldResponseRef = useRef<{
    response: {
      success: boolean;
      text?: string;
      error?: string;
      aborted?: boolean;
    };
    action: string;
    adapter: EditableAdapter;
    span: { start: number; end: number; text: string; level: string };
    fieldSnapshot: string;
  } | null>(null);

  // ── Live proofreading (Harper underlines + hover suggestion cards) ──
  const proofreaderRef = useRef<LiveProofreader | null>(null);
  const [proofreadIssues, setProofreadIssues] = useState<ProofreadIssue[]>([]);
  const [hoverCard, setHoverCard] = useState<HoverCardState | null>(null);
  const [suggestionCardPos, setSuggestionCardPos] = useState({ top: 0, left: 0 });
  const suggestionCardRef = useRef<HTMLDivElement | null>(null);

  const [pendingActionOverride, setPendingActionOverride] = useState<{ actionId: string; override?: InferredSelection } | null>(null);

  const clearCardState = useCallback(() => {
    pendingDispatchSeqRef.current += 1;
    setCardResultText("");
    setCardDiff(null);
    setCardActionId(null);
    cardActionIdRef.current = null;
    cardApplyTextRef.current = "";
    cardOverrideInferenceRef.current = undefined;
    cardApplyTargetRef.current = null;
    setLoadingActionId(null);
    loadingActionIdRef.current = null;
    setPendingActionOverride(null); // Clear grade picker when resetting card state
  }, []);

  // Sync refs synchronously
  useEffect(() => {
    activeContextRef.current = activeContext;
  }, [activeContext]);
  useEffect(() => {
    anchorRectRef.current = anchorRect;
  }, [anchorRect]);

  // ── Lazily load actions from registry when menu or an AI action is used ──
  const reloadActions = useCallback(async () => {
    const seq = ++actionsLoadSeqRef.current;
    const nextRegistry = new ActionRegistry();
    await nextRegistry.loadActions();
    if (seq !== actionsLoadSeqRef.current) return;
    registryRef.current = nextRegistry;
    actionsLoadedRef.current = true;
    setActions(nextRegistry.getAll());
  }, []);

  const ensureActionsLoaded = useCallback(() => {
    if (actionsLoadedRef.current) return Promise.resolve();
    if (actionsLoadingRef.current) return actionsLoadingRef.current;
    const promise = reloadActions().finally(() => {
      if (actionsLoadingRef.current === promise) {
        actionsLoadingRef.current = null;
      }
    });
    actionsLoadingRef.current = promise;
    return promise;
  }, [reloadActions]);

  const showToast = useCallback(
    (message: string, type: "success" | "error") => {
      setToast({ message, type });
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => setToast(null), 3000);
    },
    [],
  );

  useEffect(() => () => clearTimeout(toastTimerRef.current), []);

  const saveEditorFocus = useCallback(() => {
    const adapter = activeContextRef.current?.adapter;
    if (!adapter) return;
    editorElementRef.current = adapter.getElement();
    savedSelectionRef.current = adapter.saveSelection();
  }, []);

  const restoreEditorFocus = useCallback(() => {
    const el = editorElementRef.current;
    if (!el || !el.isConnected) return;
    // Check if focus has already moved to a different element
    const active = resolveDeepActiveElement();
    if (active && active !== el && !el.contains(active)) {
      // Focus has moved to a different element, don't steal it back
      return;
    }
    el.focus({ preventScroll: true });
    const adapter = createAdapter(el);
    if (adapter && savedSelectionRef.current != null) {
      try {
        adapter.restoreSelection(savedSelectionRef.current);
      } catch {
        /* ignore */
      }
    }
  }, []);

  // Make `ctx` the active editing context and recompute the scope options for it
  const applyContext = useCallback((ctx: ActiveContext) => {
    activeContextRef.current = ctx;
    setActiveContext(ctx);
    anchorRectRef.current = ctx.rect;
    setAnchorRect(ctx.rect);
    if (!ctx.adapter) {
      setInferenceOptions(null);
      setSelectedInferenceLevel(null);
      return;
    }
    try {
      const opts = computeInferenceOptions(ctx.adapter);
      setInferenceOptions(opts);
      setSelectedInferenceLevel(opts.best?.level ?? null);
    } catch {
      setInferenceOptions(null);
      setSelectedInferenceLevel(null);
    }
  }, []);

  // ── Live proofreading: underline Harper issues as the user types ──
  // One controller per focused field; underlines on CE come from the CSS
  // Custom Highlight API inside the controller, native fields get overlay
  // strips rendered below, and dwelling on an issue opens a suggestion card.
  useEffect(() => {
    const adapter = activeContext?.adapter ?? null;
    if (liveProofread !== true || !adapter || activeContext?.type !== "input") {
      // stop() clears published state through the controller's own callbacks.
      proofreaderRef.current?.stop();
      proofreaderRef.current = null;
      return;
    }

    const proofreader = new LiveProofreader({
      adapter,
      onIssues: (issues) => setProofreadIssues(issues),
      onHoverCard: (card) => setHoverCard(card),
    });
    proofreaderRef.current = proofreader;
    proofreader.start();

    return () => {
      if (proofreaderRef.current === proofreader) {
        proofreaderRef.current = null;
      }
      proofreader.stop();
    };
    // Identity: a fresh adapter is created per focus, which is exactly the
    // lifecycle we want (re-focus re-checks instantly from the lint cache).
  }, [activeContext?.adapter, activeContext?.type, liveProofread]);

  // The suggestion card never competes with the menu, confirm states or AI runs.
  useEffect(() => {
    if (isMenuOpen || actionConfirm || isAiProcessing || !!loadingActionId) {
      proofreaderRef.current?.closeHoverCard();
    }
  }, [isMenuOpen, actionConfirm, isAiProcessing, loadingActionId]);

  // ── Anchor the suggestion card under the hovered issue ──
  useEffect(() => {
    if (!hoverCard || !suggestionCardRef.current) return;

    const virtualEl: VirtualElement = {
      getBoundingClientRect: () => hoverCard.anchor,
    };

    return autoPositionElement(virtualEl, suggestionCardRef.current, (pos) => {
      setSuggestionCardPos({ top: pos.top, left: pos.left });
    }, {
      placement: "bottom-start",
      gap: 6,
    });
  }, [hoverCard]);

  const registerSuggestionCard = useCallback((el: HTMLElement | null) => {
    suggestionCardRef.current = el as HTMLDivElement | null;
    proofreaderRef.current?.setCardElement(el);
  }, []);

  const handleCardPointerEnter = useCallback(() => {
    proofreaderRef.current?.cardPointerEntered();
  }, []);

  const handleCardPointerLeave = useCallback(() => {
    proofreaderRef.current?.cardPointerLeft();
  }, []);

  const handleApplyProofreadFix = useCallback(
    async (issue: ProofreadIssue, fix: ProofreadFix) => {
      setHoverCard(null); // never leave the card stranded, whatever happens
      const proofreader = proofreaderRef.current;
      if (!proofreader) return;
      const result = await proofreader.applyFix(issue, fix);
      if (result.committed) return;

      if (result.diverged) {
        showToast("The editor reshaped the fix. Press Ctrl+Z if it looks wrong.", "error");
      } else if (result.suggestClipboardPaste && fix.replacement !== "") {
        const copied = await copyForManualPaste(fix.replacement);
        showToast(
          copied
            ? "Copied to clipboard — press Ctrl+V in the field to apply."
            : "Could not apply automatically. Copy the fix and paste manually.",
          copied ? "success" : "error",
        );
      } else {
        showToast("Could not apply fix — the field changed.", "error");
      }
    },
    [showToast],
  );

  const handleIgnoreProofreadIssue = useCallback((issue: ProofreadIssue) => {
    setHoverCard(null);
    void proofreaderRef.current?.ignoreIssue(issue);
  }, []);

  const handleAddProofreadWord = useCallback((issue: ProofreadIssue) => {
    setHoverCard(null);
    void proofreaderRef.current?.addToDictionary(issue);
  }, []);

  // Load config from storage
  useEffect(() => {
    const loadConfig = async () => {
      const res = (await chrome.storage.local.get([
        "shortcutKey",
        "shortcutCtrl",
        "shortcutAlt",
        "shortcutShift",
        "shortcutMeta",
        "shortcutAction",
        "dropdownShortcutKey",
        "dropdownShortcutCtrl",
        "dropdownShortcutAlt",
        "dropdownShortcutShift",
        "dropdownShortcutMeta",
        "hideDot",
        "previewInCard",
        "liveProofread",
      ])) as Record<string, unknown>;

      if (res.shortcutKey) {
        setShortcut({
          key: (res.shortcutKey as string).toLowerCase(),
          ctrl: !!res.shortcutCtrl,
          alt: !!res.shortcutAlt,
          shift: !!res.shortcutShift,
          meta: !!res.shortcutMeta,
          action: (res.shortcutAction as string) || "fix_spelling",
        });
      }

      setDropdownShortcut({
        key: ((res.dropdownShortcutKey as string) || "d").toLowerCase(),
        ctrl: !!res.dropdownShortcutCtrl,
        alt:
          res.dropdownShortcutAlt !== undefined
            ? !!res.dropdownShortcutAlt
            : true,
        shift:
          res.dropdownShortcutShift !== undefined
            ? !!res.dropdownShortcutShift
            : true,
        meta: !!res.dropdownShortcutMeta,
        action: "toggle_menu",
      });

        setHideDot(!!res.hideDot);
        setPreviewInCard(res.previewInCard !== undefined ? !!res.previewInCard : true);
        setLiveProofread(res.liveProofread !== false);
    };
    loadConfig();

    const onChange = (changes: {
      [key: string]: chrome.storage.StorageChange;
    }) => {
      if (
        actionsLoadedRef.current &&
        (changes.actionConfigs || changes.customActions)
      ) {
        void reloadActions();
      }
      if (
        changes.shortcutKey ||
        changes.shortcutCtrl ||
        changes.shortcutAlt ||
        changes.shortcutShift ||
        changes.shortcutMeta ||
        changes.shortcutAction ||
        changes.dropdownShortcutKey ||
        changes.dropdownShortcutCtrl ||
        changes.dropdownShortcutAlt ||
        changes.dropdownShortcutShift ||
        changes.dropdownShortcutMeta ||
        changes.hideDot ||
        changes.previewInCard ||
        changes.liveProofread
      ) {
        loadConfig();
      }
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, [reloadActions]);

  // ── AI response processor ──
  const processAIResponse = useCallback(
    async (
      response: {
        success: boolean;
        text?: string;
        error?: string;
        aborted?: boolean;
        fallbackUsed?: string;
      },
      _action: string,
      adapter: EditableAdapter,
      span: { start: number; end: number; text: string; level: string },
      fieldSnapshot: string,
    ) => {
      setIsAiProcessing(false);
      setProcessingSpan(null);
      processingAdapterRef.current = null;
      setProcessingAdapter(null);
      processingSpanRef.current = null;

      if (chrome.runtime.lastError) {
        showToast(
          "Could not reach Hone. Is the extension service worker running?",
          "error",
        );
        return;
      }

      if (response?.aborted) return;

      if (response?.success && response.text) {


        const tx = await adapter.replaceRange(
          span.start,
          span.end,
          response.text,
          { expectedText: span.text, fieldSnapshot },
        );

        const committed =
          typeof tx === "boolean" ? tx : tx.committed;
        const suggestClipboard =
          typeof tx === "object" && tx.suggestClipboardPaste;
        const diverged = typeof tx === "object" && tx.diverged === true;

        if (!committed) {
          if (diverged) {
            // The editor changed, just not into the expected text. Pasting on top would
            // duplicate it; the editor's own undo restores the original.
            showToast(
              "The editor reshaped the edit. Check the text — press Ctrl+Z to undo it.",
              "error",
            );
          } else if (suggestClipboard) {
            const copied = await copyForManualPaste(response.text);
            showToast(
              copied
                ? "Copied to clipboard — press Ctrl+V in the field to apply."
                : "Could not apply automatically. Copy the result and paste manually.",
              copied ? "success" : "error",
            );
          } else {
            showToast(
              "Could not apply edit — the field changed while waiting for AI.",
              "error",
            );
          }
          return;
        }

        // Clear saved focus after applying to prevent focus stealing
        editorElementRef.current = null;
        savedSelectionRef.current = null;
        cardApplyTargetRef.current = null;
        const expectedText =
          fieldSnapshot.slice(0, span.start) +
          response.text +
          fieldSnapshot.slice(span.end);
        lastAcceptedFieldTextRef.current = adapter.getText() || expectedText;

        if (response.fallbackUsed) {
          showToast(`Done! (Fell back to ${getProviderLabel(response.fallbackUsed)})`, "success");
        } else {
          showToast(`Done! (${span.level})`, "success");
        }

        clearCardState();
      } else {
        showToast(response?.error || "AI request failed.", "error");
      }
    },
    [showToast, clearCardState],
  );

  // ── Apply suggestion card contents to editor ──
  const handleApplyCard = useCallback(async () => {
    const applyText = cardApplyTextRef.current || cardResultText;
    if (!applyText) return;
    const ctx = activeContextRef.current;
    const target = cardApplyTargetRef.current;
    const adapter = target?.adapter ?? ctx?.adapter;
    if (!adapter) return;
    if (target?.adapter && ctx?.adapter && target.adapter.getElement() !== ctx.adapter.getElement()) {
      clearCardState();
      setIsMenuOpen(false);
      return;
    }
    if (!isConnectedToTopDocument(adapter.getElement())) {
      clearCardState();
      setIsMenuOpen(false);
      return;
    }

    const span = target ?? resolveReplacementSpan(adapter, cardOverrideInferenceRef.current);
    const fieldSnapshot = target?.fieldSnapshot ?? adapter.getText();

    setIsMenuOpen(false);
    setActionConfirm(null);
    setIsAiProcessing(false);

    await processAIResponse(
      { success: true, text: applyText },
      cardActionIdRef.current || "improve",
      adapter,
      span,
      fieldSnapshot
    );
  }, [cardResultText, processAIResponse, clearCardState]);

  const handleCancelCard = useCallback(() => {
    if (loadingActionIdRef.current) {
      setActionConfirm({
        action: "cancel_generation",
        actionLabel: "cancel generation",
        override: undefined,
      });
    } else {
      clearCardState();
    }
  }, [clearCardState]);

  // ── AI action dispatcher ──
  const executeAIAction = useCallback(
    (
      action: string,
      overrideInference?: InferredSelection,
      extraParams?: Record<string, string>,
      pinnedTarget?: {
        adapter: EditableAdapter;
        span: InferredSelection;
        fieldSnapshot: string;
      } | null,
    ) => {
      const ctx = activeContextRef.current;
      const adapter = pinnedTarget?.adapter ?? ctx?.adapter;
      if (!adapter || !adapter.getElement().isConnected) {
        showToast("No editable text found", "error");
        return;
      }

      const span = pinnedTarget?.span ?? resolveReplacementSpan(adapter, overrideInference);

      if (!span.text.trim()) {
        showToast(
          adapter instanceof GoogleDocsAdapter
            ? "Select the text you want to change in Google Docs first."
            : "No text selected or input is empty!",
          "error",
        );
        return;
      }

      setActionConfirm(null);
      setRevealMenuOverride(false);
      setPendingActionOverride(null); // Clear grade picker or any pending override when starting a new action
      suppressKeysUntilRef.current = performance.now() + 250;

      const handler = registryRef.current?.get(action);
      const isCustomPreview = (handler?.type === "custom" || handler?.type === "marketplace") && handler.replaceMode === "preview";
      const shouldPreviewInCard = previewInCard || isCustomPreview;

      if (!shouldPreviewInCard) {
        setIsMenuOpen(false);
        const fieldSnapshot = pinnedTarget?.fieldSnapshot ?? adapter.getText();
        setProcessingSpan({ start: span.start, end: span.end });
        setIsAiProcessing(true);
        processingAdapterRef.current = adapter;
        setProcessingAdapter(adapter);
        processingSpanRef.current = { start: span.start, end: span.end };

        const requestId = ++aiRequestIdRef.current;

        chrome.runtime.sendMessage(
          { type: "PROCESS_TEXT", action, text: span.text, requestId, extraParams },
          async (response: {
            success: boolean;
            text?: string;
            error?: string;
            aborted?: boolean;
            requestId?: number;
            fallbackUsed?: string;
          }) => {
            if (requestId !== aiRequestIdRef.current) return;

            if (actionConfirmRef.current) {
              heldResponseRef.current = {
                response,
                action,
                adapter,
                span,
                fieldSnapshot,
              };
              return;
            }

            await processAIResponse(response, action, adapter, span, fieldSnapshot);
          },
        );
      } else {
        // previewInCard is true: load response inside card
        setLoadingActionId(action);
        loadingActionIdRef.current = action;
        cardActionIdRef.current = action;
        setCardActionId(action);
        cardOverrideInferenceRef.current = overrideInference;
        cardApplyTargetRef.current = {
          ...span,
          fieldSnapshot: pinnedTarget?.fieldSnapshot ?? adapter.getText(),
          adapter,
        };

        setCardResultText("");
        cardApplyTextRef.current = "";
        setCardDiff(null);

        const requestId = ++aiRequestIdRef.current;
        chrome.runtime.sendMessage(
          { type: "PROCESS_TEXT", action, text: span.text, requestId, extraParams },
          (response: {
            success: boolean;
            text?: string;
            error?: string;
            requestId?: number;
          }) => {
            if (requestId !== aiRequestIdRef.current) return;
            if (loadingActionIdRef.current !== action) return;

            setLoadingActionId(null);
            loadingActionIdRef.current = null;

            if (response && response.success && response.text !== undefined) {
              setCardResultText(response.text);
              cardApplyTextRef.current = response.text;
              if (action === "fix_spelling") {
                const diff = wordDiff(span.text, response.text);
                setCardDiff(diff);
              } else {
                setCardDiff(null);
              }
            } else {
              showToast(response?.error || "AI request failed.", "error");
              setCardResultText(span.text);
              cardApplyTextRef.current = span.text;
              setCardDiff(null);
            }
          }
        );
      }
    },
    [showToast, processAIResponse, previewInCard],
  );

  const triggerAIAction = useCallback(
    async (action: string, overrideInference?: InferredSelection, extraParams?: Record<string, string>) => {
      if (action === "tone_reading_level" && !extraParams?.grade_level) {
        void ensureActionsLoaded();
        setPendingActionOverride({ actionId: action, override: overrideInference });
        return;
      }

      const dispatchSeq = ++pendingDispatchSeqRef.current;
      const initiatingCtx = activeContextRef.current;
      const initiatingAdapter = initiatingCtx?.adapter ?? null;
      const initiatingEl = initiatingAdapter?.getElement() ?? null;
      if (!initiatingAdapter || !initiatingEl) {
        showToast("No editable text found", "error");
        return;
      }
      const pinnedTarget = {
        adapter: initiatingAdapter,
        span: resolveReplacementSpan(initiatingAdapter, overrideInference),
        fieldSnapshot: initiatingAdapter.getText(),
      };

      if (!actionsLoadedRef.current) {
        await ensureActionsLoaded();
      }

      // Cancel if Escape dismissed the assistant or focus moved to a different field.
      if (dispatchSeq !== pendingDispatchSeqRef.current) return;
      const currentEl = activeContextRef.current?.adapter?.getElement() ?? null;
      if (!initiatingEl.isConnected || currentEl !== initiatingEl) {
        return;
      }

      if (isAiProcessingRef.current || loadingActionIdRef.current) {
        const handler = registryRef.current?.get(action);
        setIsMenuOpen(true);
        setActionConfirm({
          action,
          actionLabel: handler?.name ?? action,
          override: overrideInference,
          extraParams,
        });
        setRevealMenuOverride(false);
        return;
      }
      executeAIAction(action, overrideInference, extraParams, pinnedTarget);
    },
    [ensureActionsLoaded, executeAIAction, setPendingActionOverride, showToast],
  );

  const confirmAbortAndRun = useCallback(() => {
    const pending = actionConfirm;
    if (!pending) return;

    heldResponseRef.current = null;
    setActionConfirm(null);
    setRevealMenuOverride(false);
    aiRequestIdRef.current += 1;
    chrome.runtime.sendMessage({ type: "ABORT_PROCESS_TEXT" }, () => {
      setIsAiProcessing(false);
      setProcessingSpan(null);
      setLoadingActionId(null);
      executeAIAction(pending.action, pending.override, pending.extraParams);
    });
  }, [actionConfirm, executeAIAction]);

  const confirmCancelGeneration = useCallback(() => {
    heldResponseRef.current = null;
    setActionConfirm(null);
    aiRequestIdRef.current += 1;
    chrome.runtime.sendMessage({ type: "ABORT_PROCESS_TEXT" }, () => {
      setIsAiProcessing(false);
      setProcessingSpan(null);
      processingAdapterRef.current = null;
      setProcessingAdapter(null);
      processingSpanRef.current = null;
      clearCardState();
    });
  }, [clearCardState]);

  const cancelActionConfirm = useCallback(() => {
    setActionConfirm(null);
    const held = heldResponseRef.current;
    if (held) {
      heldResponseRef.current = null;
      processAIResponse(
        held.response,
        held.action,
        held.adapter,
        held.span,
        held.fieldSnapshot,
      );
    }
  }, [processAIResponse]);

  // ── Unified entry point: resolve context and open the assistant ──
  const openAssistant = useCallback(
    (immediateAction?: string) => {
      void ensureActionsLoaded();
      const ctx = resolveActiveContext();
      if (!ctx) {
        showToast("Focus an editable field or select text first", "error");
        return;
      }

      applyContext(ctx);
      setIsMenuOpen(true);

      // If an immediate action was requested and we have an adapter, execute it
      if (immediateAction && ctx.adapter) {
        void triggerAIAction(immediateAction);
      }
    },
    [ensureActionsLoaded, showToast, triggerAIAction, applyContext],
  );

  useEffect(() => {
    if (!initialCommand || hasHandledInitialCommandRef.current) return;
    hasHandledInitialCommandRef.current = true;
    openAssistant(initialCommand === "toggle_menu" ? undefined : initialCommand);
  }, [initialCommand, openAssistant]);

  const getInferenceOverride = useCallback((): InferredSelection | undefined => {
    if (!inferenceOptions || !selectedInferenceLevel) return undefined;
    return inferenceOptions[selectedInferenceLevel] as InferredSelection | undefined;
  }, [inferenceOptions, selectedInferenceLevel]);

  // ── Keyboard shortcut listener ──
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 1. Direct action shortcut
      if (shortcut && shortcut.key) {
        if (
          e.ctrlKey === shortcut.ctrl &&
          e.altKey === shortcut.alt &&
          e.shiftKey === shortcut.shift &&
          e.metaKey === shortcut.meta &&
          e.key.toLowerCase() === shortcut.key
        ) {
          e.preventDefault();
          openAssistant(shortcut.action);
          return;
        }
      }

      // 2. Dropdown menu toggle shortcut
      if (dropdownShortcut && dropdownShortcut.key) {
        if (
          e.ctrlKey === dropdownShortcut.ctrl &&
          e.altKey === dropdownShortcut.alt &&
          e.shiftKey === dropdownShortcut.shift &&
          e.metaKey === dropdownShortcut.meta &&
          e.key.toLowerCase() === dropdownShortcut.key
        ) {
          e.preventDefault();
          if (isMenuOpen) {
            pendingDispatchSeqRef.current += 1;
            setIsMenuOpen(false);
          } else {
            openAssistant();
          }
          return;
        }
      }

      // 3. Escape key handler when menu is open
      if (e.key === "Escape" && isMenuOpen) {
        e.preventDefault();
        pendingDispatchSeqRef.current += 1;
        if (pendingActionOverride) {
          setPendingActionOverride(null);
        } else if (actionConfirm) {
          cancelActionConfirm();
        } else if (loadingActionIdRef.current) {
          setActionConfirm({
            action: "cancel_generation",
            actionLabel: "cancel generation",
            override: undefined,
          });
        } else if (cardActionIdRef.current) {
          handleCancelCard();
        } else if (menuViewRef.current !== "main" && hasStripActionsRef.current) {
          const prevView = menuViewRef.current;
          setMenuView("main");
          menuViewRef.current = "main";
          const targetIdx =
            prevView === "menu" ? 0 : backFocusIndexRef.current[prevView];
          setFocusedActionIdx(targetIdx);
        } else {
          setIsMenuOpen(false);
          const el = activeContextRef.current?.adapter?.getElement();
          if (el) el.focus();
        }
        return;
      }

      // 5. Escape key to cancel background AI generation when menu is closed
      if (e.key === "Escape" && isAiProcessing && !actionConfirm && !isMenuOpen) {
        e.preventDefault();
        setIsMenuOpen(true);
        setActionConfirm({
          action: "cancel_generation",
          actionLabel: "cancel generation",
          override: undefined,
        });
      }
    };

    return addDeepEventListener("keydown", handleKeyDown as EventListener, true);
  }, [shortcut, dropdownShortcut, isMenuOpen, openAssistant, actionConfirm, isAiProcessing, revealMenuOverride, cancelActionConfirm, handleCancelCard, pendingActionOverride]);

  // ── Chrome command shortcuts (manifest commands) ──
  useEffect(() => {
    const handleCommand = (
      message: Record<string, unknown>,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ) => {
      if (message.type === "COMMAND_TRIGGERED" && message.action) {
        if (message.action === "toggle_menu") {
          if (isMenuOpen) {
            setIsMenuOpen(false);
          } else {
            openAssistant();
          }
        } else {
          openAssistant(message.action as string);
        }
        sendResponse({ success: true });
      }
    };

    chrome.runtime.onMessage.addListener(handleCommand);
    return () => chrome.runtime.onMessage.removeListener(handleCommand);
  }, [isMenuOpen, openAssistant]);

  const hasCardResult = !!cardResultText && !!cardActionId;

  // Card-only mode: an explicit AI action (or confirm/grade picker) owns the UI.
  const isCardOnly =
    pendingActionOverride?.actionId === "tone_reading_level" ||
    (!revealMenuOverride &&
      (!!actionConfirm || hasCardResult || !!loadingActionId));

  // ── Focus tracking ──
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      // Cancel pending blur timeout (handles tab-switch race)
      if (blurTimeoutRef.current) {
        clearTimeout(blurTimeoutRef.current);
        blurTimeoutRef.current = 0;
      }

      // composedPath()[0] is the real target inside shadow roots (e.target is the host).
      const raw = (e.composedPath()[0] ?? e.target) as Element;
      const target = editableFocusTarget(raw);
      if (target && isEditableElement(target)) {
        const currentEl = activeContextRef.current?.adapter?.getElement() ?? null;
        if (activeContextRef.current?.type === "input" && currentEl === target) {
          return;
        }
        if (
          currentEl &&
          currentEl !== target &&
          (actionConfirmRef.current ||
            loadingActionIdRef.current ||
            cardActionIdRef.current ||
            cardApplyTargetRef.current)
        ) {
          aiRequestIdRef.current += 1;
          heldResponseRef.current = null;
          setActionConfirm(null);
          setRevealMenuOverride(false);
          clearCardState();
          setIsMenuOpen(false);
        }

        // Clear saved focus when user focuses a new input to prevent focus stealing
        editorElementRef.current = null;
        savedSelectionRef.current = null;

        const adapter = createAdapter(target);
        if (adapter) {
          // Don't close menu when user focuses a new input - let them open it in the new input
          applyContext({
            type: "input",
            adapter,
            text: adapter.getSelection().text || adapter.getText(),
            rect: adapter.getCaretRect(),
          });
        }
      }
    };

    const onFocusOut = () => {
      if (isInsideShadow.current) return;

      const hasPinnedCardState =
        isCardOnly ||
        actionConfirmRef.current ||
        !!loadingActionIdRef.current ||
        !!cardActionIdRef.current;

      if (hasPinnedCardState && !document.hasFocus()) return;

      if (isCardOnly) return;

      blurTimeoutRef.current = window.setTimeout(() => {
        if (isInsideShadow.current) return;
        if (hasPinnedCardState && !document.hasFocus()) return;
        activeContextRef.current = null;
        setActiveContext(null);
        anchorRectRef.current = null;
        setAnchorRect(null);
        setIsMenuOpen(false);
        clearRangeMirror();
      }, 120);
    };

    // Deep listeners: focus events inside same-origin iframes (LinkedIn messaging's
    // interop iframe) never reach this window.
    const removeFocusIn = addDeepEventListener("focusin", onFocusIn as EventListener, true);
    const removeFocusOut = addDeepEventListener("focusout", onFocusOut as EventListener, true);

    // Adopt the current focused editable element (falling back to initialTarget
    // only while it still represents current focus).
    if (!activeContextRef.current) {
      const deepActive = resolveDeepActiveElement() ?? findDeepActiveEditable(isEditableElement);
      let active: Element | null = deepActive ? editableFocusTarget(deepActive) : null;
      if (!active || !isEditableElement(active)) {
        if (
          !hasAdoptedInitialRef.current &&
          initialTarget &&
          isConnectedToTopDocument(initialTarget) &&
          (!deepActive ||
            deepActive === initialTarget ||
            initialTarget.contains(deepActive))
        ) {
          active = editableFocusTarget(initialTarget);
        } else {
          active = null;
        }
      }
      hasAdoptedInitialRef.current = true;
      if (active && isEditableElement(active)) {
        onFocusIn({ composedPath: () => [active], target: active } as unknown as FocusEvent);
      }
    }

    return () => {
      if (blurTimeoutRef.current) clearTimeout(blurTimeoutRef.current);
      removeFocusIn();
      removeFocusOut();
    };
  }, [isCardOnly, applyContext, clearCardState, initialTarget]);

  // ── Throttled rect updater ──
  const updateRect = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const ctx = activeContextRef.current;
      if (!ctx) return;

      if (ctx.type === "input" && ctx.adapter) {
        const newRect = ctx.adapter.getCaretRect();
        anchorRectRef.current = newRect;
        setAnchorRect(newRect);
      } else if (ctx.type === "selection") {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          const newRect = range.getBoundingClientRect() || range.getClientRects()?.[0];
          if (newRect && (newRect.width > 0 || newRect.height > 0)) {
            anchorRectRef.current = newRect;
            setAnchorRect(newRect);
          }
        }
      }
    });
  }, []);

  // Re-attach scroll/input listeners when the active context changes
  useEffect(() => {
    if (!activeContext) return;

    updateRect();

    const removeScroll = addDeepEventListener("scroll", updateRect, {
      passive: true,
      capture: true,
    });
    const removeResize = addDeepEventListener("resize", updateRect, { passive: true });

    const el = activeContext.adapter?.getElement();
    if (el) {
      el.addEventListener("input", updateRect);
    }

    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      removeScroll();
      removeResize();
      if (el) {
        el.removeEventListener("input", updateRect);
      }
    };
  }, [activeContext, updateRect]);

  // ── Floating-ui auto-positioning ──
  useEffect(() => {
    if (!isMenuOpen || !menuRef.current || !anchorRect) return;

    const virtualEl: VirtualElement = {
      getBoundingClientRect: () => anchorRect,
    };

    return autoPositionElement(virtualEl, menuRef.current, setMenuPos, {
      placement: "top",
      gap: 6,
    });
  }, [isMenuOpen, anchorRect]);

  // ── Click outside to close ──
  useEffect(() => {
    if (!isMenuOpen) return;
    const handleClick = () => {
      if (!isInsideShadow.current) {
        if (!isCardOnly) {
          setIsMenuOpen(false);
        }
      }
    };
    // mousedown inside a child frame does not reach this document.
    return addDeepEventListener("mousedown", handleClick as EventListener, true);
  }, [isMenuOpen, isCardOnly]);

  // ── MutationObserver: detect removed active element (only while focused) ──
  const activeAdapter = activeContext?.adapter ?? null;
  useEffect(() => {
    if (!activeAdapter) {
      clearRangeMirror();
      return;
    }

    const el = activeAdapter.getElement();
    let checkRaf = 0;
    const clearRemovedContext = () => {
      if (checkRaf) return;
      checkRaf = requestAnimationFrame(() => {
        checkRaf = 0;
        if (activeContextRef.current?.adapter !== activeAdapter) return;
        // Verify connectivity through ancestor frames up to top document
        // (an editor inside a removed iframe or shadow root is not valid).
        if (!isConnectedToTopDocument(el)) {
          aiRequestIdRef.current += 1;
          heldResponseRef.current = null;
          setActionConfirm(null);
          activeContextRef.current = null;
          setActiveContext(null);
          anchorRectRef.current = null;
          setAnchorRect(null);
          clearCardState();
          setIsMenuOpen(false);
          clearRangeMirror();
        }
      });
    };

    const observer = new MutationObserver(clearRemovedContext);

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
    // Same check for editors inside same-origin iframes (LinkedIn messaging) and shadow roots.
    const stopDeep = observeDeepMutations(clearRemovedContext);

    return () => {
      if (checkRaf) cancelAnimationFrame(checkRaf);
      observer.disconnect();
      stopDeep();
    };
  }, [activeAdapter, clearCardState]);

  // ── Menu keyboard-nav items per active morphed pill strip view ──
  const primaryActions = useMemo(() => actions.filter((a) => a.category === "primary"), [actions]);
  const customActions = useMemo(() => actions.filter((a) => a.category === "custom"), [actions]);
  const toneActions = useMemo(() => actions.filter((a) => a.category === "tone"), [actions]);
  const lengthActions = useMemo(() => actions.filter((a) => a.category === "length"), [actions]);
  const hasExtraActions = customActions.length > 0;
  const hasStripActions = primaryActions.length > 0 || toneActions.length > 0 || lengthActions.length > 0;
  const effectiveMenuView: MenuView = !hasStripActions && hasExtraActions ? "menu" : menuView;

  const backFocusIndices = useMemo(() => {
    const leading = hasExtraActions ? 1 : 0;
    return {
      tone: leading + primaryActions.length,
      length: leading + primaryActions.length + (toneActions.length > 0 ? 1 : 0),
    };
  }, [hasExtraActions, primaryActions.length, toneActions.length]);

  useEffect(() => {
    menuViewRef.current = effectiveMenuView;
  }, [effectiveMenuView]);

  useEffect(() => {
    hasStripActionsRef.current = hasStripActions;
  }, [hasStripActions]);

  useEffect(() => {
    backFocusIndexRef.current = backFocusIndices;
  }, [backFocusIndices]);

  const handleSetMenuView = useCallback((view: MenuView, focusIdx?: number) => {
    menuViewRef.current = view;
    setMenuView(view);
    if (focusIdx !== undefined) {
      setFocusedActionIdx(focusIdx);
      focusedActionIdxRef.current = focusIdx;
    }
  }, []);

  const menuItems = useMemo<MenuItem[]>(() => {
    if (effectiveMenuView === "tone") {
      return [
        { type: "back", target: "main", restoreFocusId: "open_tone" },
        ...toneActions.map((action): MenuItem => ({ type: "action", action })),
      ];
    }

    if (effectiveMenuView === "length") {
      return [
        { type: "back", target: "main", restoreFocusId: "open_length" },
        ...lengthActions.map((action): MenuItem => ({ type: "action", action })),
      ];
    }

    if (effectiveMenuView === "menu") {
      return [
        ...(hasStripActions
          ? [{ type: "back", target: "main", restoreFocusId: "open_menu" } as MenuItem]
          : []),
        ...customActions.map((action): MenuItem => ({ type: "action", action })),
      ];
    }

    const items: MenuItem[] = [];
    if (hasExtraActions) items.push({ type: "open_menu" });
    primaryActions.forEach((action) => items.push({ type: "action", action }));
    if (toneActions.length > 0) items.push({ type: "open_tone" });
    if (lengthActions.length > 0) items.push({ type: "open_length" });
    return items;
  }, [effectiveMenuView, hasExtraActions, hasStripActions, primaryActions, customActions, toneActions, lengthActions]);

  const actionItemCount = menuItems.length;

  useEffect(() => {
    actionConfirmRef.current = !!actionConfirm;
  }, [actionConfirm]);

  useEffect(() => {
    isAiProcessingRef.current = isAiProcessing;
  }, [isAiProcessing]);

  useEffect(() => {
    loadingActionIdRef.current = loadingActionId;
  }, [loadingActionId]);

  useEffect(() => {
    if (!isMenuOpen) return;
    return () => {
      clearCardState();
    };
  }, [isMenuOpen, clearCardState]);

  const prevMenuOpenRef = useRef(false);
  const initialMenuConfigRef = useRef({ hasStripActions, hasExtraActions, primaryCount: primaryActions.length });
  useEffect(() => {
    initialMenuConfigRef.current = {
      hasStripActions,
      hasExtraActions,
      primaryCount: primaryActions.length,
    };
  }, [hasStripActions, hasExtraActions, primaryActions.length]);

  // ── Reset view to main strip and keep editor focused when menu opens ──
  useEffect(() => {
    const justOpened = isMenuOpen && !prevMenuOpenRef.current;
    prevMenuOpenRef.current = isMenuOpen;
    if (!justOpened) return;

    const { hasStripActions: strip, hasExtraActions: extra, primaryCount } = initialMenuConfigRef.current;
    const initialView: MenuView = !strip && extra ? "menu" : "main";
    const initialFocus =
      initialView === "menu"
        ? strip ? 1 : 0
        : extra && primaryCount > 0 ? 1 : 0;
    const timeout = setTimeout(() => {
      handleSetMenuView(initialView, initialFocus);
    }, 0);
    saveEditorFocus();
    return () => clearTimeout(timeout);
    // Don't restore focus when menu closes - user may have intentionally moved to another input
  }, [isMenuOpen, saveEditorFocus, handleSetMenuView]);

  useEffect(() => {
    focusedActionIdxRef.current = focusedActionIdx;
  }, [focusedActionIdx]);

  // Keep focus index valid when custom actions load or change while menu is open
  useEffect(() => {
    if (!isMenuOpen || actionItemCount === 0) return;
    const timeout = setTimeout(() =>
      setFocusedActionIdx((prev) =>
        prev >= actionItemCount ? actionItemCount - 1 : prev,
      ), 0);
    return () => clearTimeout(timeout);
  }, [isMenuOpen, actionItemCount]);

  const activateMenuActionAtIndex = useCallback(
    (idx: number) => {
      const item = menuItems[idx];
      if (!item) return;

      if (item.type === "open_menu") {
        handleSetMenuView("menu", hasStripActions ? 1 : 0);
        return;
      }
      if (item.type === "open_tone") {
        handleSetMenuView("tone", 1);
        return;
      }
      if (item.type === "open_length") {
        handleSetMenuView("length", 1);
        return;
      }
      if (item.type === "back") {
        const restoreIdx =
          item.restoreFocusId === "open_tone"
            ? backFocusIndices.tone
            : item.restoreFocusId === "open_length"
              ? backFocusIndices.length
              : 0;
        handleSetMenuView("main", restoreIdx);
        return;
      }

      const override: InferredSelection | undefined =
        inferenceOptions && selectedInferenceLevel
          ? (inferenceOptions[selectedInferenceLevel] as InferredSelection | undefined)
          : undefined;

      const actionId = item.action.id;
      suppressKeysUntilRef.current = performance.now() + 250;
      triggerAIAction(actionId, override);
    },
    [
      menuItems,
      handleSetMenuView,
      hasStripActions,
      backFocusIndices,
      inferenceOptions,
      selectedInferenceLevel,
      triggerAIAction,
    ],
  );

  const canApplyCard =
    !!cardResultText &&
    !loadingActionId &&
    (!cardDiff || cardDiff.some((token) => token.type !== "equal"));

  // ── Capture keyboard so Enter/Space never reach the field behind ──
  useEffect(() => {
    if (!isMenuOpen && !actionConfirm) return;

    const armSuppression = () => {
      suppressKeysUntilRef.current = performance.now() + 250;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const path = typeof e.composedPath === "function" ? e.composedPath() : [];
      const rawTarget = (path[0] ?? e.target) as Element | null;
      const inOverlay =
        isInsideShadow.current ||
        path.some((n) => n instanceof Element && n.id === "ai-assistant-root-container");
      const editorEl =
        cardApplyTargetRef.current?.adapter.getElement() ??
        activeContextRef.current?.adapter?.getElement() ??
        null;
      const focusTarget = editableFocusTarget(rawTarget);
      const inEditor = editorEl
        ? path.includes(editorEl) ||
          (rawTarget instanceof Node && editorEl.contains(rawTarget)) ||
          focusTarget === editorEl
        : (rawTarget?.ownerDocument ?? document) === document;
      if (!inOverlay && !inEditor) return;

      if (shouldSuppressActivationKey(e, suppressKeysUntilRef.current)) {
        consumeKeyboardEvent(e);
        return;
      }

      if (actionConfirm) {
        if (isActivationKey(e.key)) {
          consumeKeyboardEvent(e);
          if (actionConfirm.action === "cancel_generation") {
            confirmCancelGeneration();
          } else {
            confirmAbortAndRun();
          }
          armSuppression();
          return;
        }
        if (e.key === "Escape") {
          consumeKeyboardEvent(e);
          cancelActionConfirm();
          return;
        }
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          consumeKeyboardEvent(e);
          return;
        }
      }

      if (!isMenuOpen) return;

      // ── Keydown handling in Card-Only mode ──
      if (isCardOnly) {
        // Left/Right arrow key reveals the menu
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          consumeKeyboardEvent(e);
          setRevealMenuOverride(true);
          return;
        }

        // Enter key applies the card content (if not loading and has result)
        if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
          if (canApplyCard) {
            consumeKeyboardEvent(e);
            handleApplyCard();
            return;
          }
        }

        // Escape key cancels/discards
        if (e.key === "Escape") {
          consumeKeyboardEvent(e);
          if (loadingActionIdRef.current) {
            setActionConfirm({
              action: "cancel_generation",
              actionLabel: "cancel generation",
              override: undefined,
            });
          } else {
            handleCancelCard();
          }
          return;
        }

        // Prevent navigation to menu items while the card owns the UI.
        if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          consumeKeyboardEvent(e);
          return;
        }

        // Suppress typing in field
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          consumeKeyboardEvent(e);
          return;
        }

        return;
      }

      // ── Normal Menu Keydown handling (isCardOnly is false) ──
      if (e.altKey && e.key === "Enter" && canApplyCard) {
        consumeKeyboardEvent(e);
        handleApplyCard();
        return;
      }

      // If we are showing AI result in card (but menu is revealed) and user presses Escape, discard the AI result
      if (e.key === "Escape") {
        if (cardActionIdRef.current) {
          consumeKeyboardEvent(e);
          handleCancelCard();
          return;
        }
      }

      if (pendingActionOverride) {
        // let slider handle arrows, but consume typing
        if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
          if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            consumeKeyboardEvent(e);
          }
        }
        return;
      }

      if (actionItemCount === 0) return;

      const returnToMainStrip = () => {
        const prevView = menuViewRef.current;
        if (prevView === "main" || !hasStripActionsRef.current) return false;
        const targetIdx =
          prevView === "menu" ? 0 : backFocusIndexRef.current[prevView];
        handleSetMenuView("main", targetIdx);
        return true;
      };

      switch (e.key) {
        case "ArrowRight":
        case "ArrowDown":
          consumeKeyboardEvent(e);
          if (menuViewRef.current === "menu" && e.key === "ArrowRight") {
            activateMenuActionAtIndex(focusedActionIdxRef.current);
            break;
          }
          setFocusedActionIdx(
            (prev) => (prev + 1) % actionItemCount,
          );
          break;
        case "ArrowLeft":
        case "ArrowUp":
          consumeKeyboardEvent(e);
          if (menuViewRef.current === "menu" && e.key === "ArrowLeft") {
            returnToMainStrip();
            break;
          }
          setFocusedActionIdx(
            (prev) => (prev - 1 + actionItemCount) % actionItemCount,
          );
          break;
        case "Enter":
        case " ":
        case "Spacebar":
          consumeKeyboardEvent(e);
          activateMenuActionAtIndex(focusedActionIdxRef.current);
          break;
        case "Escape":
          consumeKeyboardEvent(e);
          if (!returnToMainStrip()) {
            setIsMenuOpen(false);
          }
          break;
        default:
          break;
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (
        shouldSuppressActivationKey(e, suppressKeysUntilRef.current) ||
        (isMenuOpen && isActivationKey(e.key))
      ) {
        consumeKeyboardEvent(e);
      }
    };

    const removeDown = addDeepEventListener("keydown", onKeyDown as EventListener, true);
    const removeUp = addDeepEventListener("keyup", onKeyUp as EventListener, true);
    return () => {
      removeDown();
      removeUp();
    };
  }, [
    isMenuOpen,
    actionConfirm,
    actionItemCount,
    activateMenuActionAtIndex,
    confirmAbortAndRun,
    confirmCancelGeneration,
    cancelActionConfirm,
    handleApplyCard,
    handleCancelCard,
    handleSetMenuView,
    isCardOnly,
    canApplyCard,
    loadingActionId,
    pendingActionOverride,
  ]);

  const handleShadowEnter = () => {
    isInsideShadow.current = true;
  };
  const handleShadowLeave = () => {
    isInsideShadow.current = false;
  };

  const highlightSpan = useMemo(() => {
    const adapter = activeContext?.adapter;
    if (!adapter) {
      // If AI is processing and we have a saved span, use it
      if (isAiProcessing && processingSpan) {
        return processingSpan;
      }
      return null;
    }

    if (isAiProcessing && processingSpan) {
      return processingSpan;
    }

    if (isMenuOpen) {
      const override =
        inferenceOptions && selectedInferenceLevel
          ? (inferenceOptions[selectedInferenceLevel] as InferredSelection)
          : undefined;
      const span = resolveReplacementSpan(adapter, override);
      if (span.end <= span.start) return null;
      return { start: span.start, end: span.end };
    }

    return null;
  }, [
    activeContext?.adapter,
    isAiProcessing,
    processingSpan,
    isMenuOpen,
    inferenceOptions,
    selectedInferenceLevel,
  ]);

  const highlightActive =
    !!highlightSpan &&
    (!!activeContext?.adapter || isAiProcessing) &&
    highlightSpan.end > highlightSpan.start;

  const handleDotMouseDown = useCallback(
    (e: ReactMouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      void ensureActionsLoaded();
      saveEditorFocus();
      if (!isMenuOpen) {
        const ctx = resolveActiveContext();
        if (ctx) applyContext(ctx);
      }
      setIsMenuOpen((prev) => !prev);
    },
    [ensureActionsLoaded, saveEditorFocus, isMenuOpen, applyContext],
  );

  // ── Render ──
  if (
    !isAiProcessing &&
    !actionConfirm &&
    !isMenuOpen &&
    !hoverCard &&
    (!anchorRect || !activeContext)
  ) {
    return null;
  }

  const rect = anchorRect;
  const showFieldChrome =
    !!activeContext && !!rect && rect.height >= 5;

  const showDot =
    showFieldChrome && !hideDot && activeContext!.type === "input";
  const dotSize = 16;

  const proofreadElement = activeContext?.adapter?.getElement();

  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        width: 0,
        height: 0,
        overflow: "visible",
        pointerEvents: "none",
        zIndex: 2147483647,
      }}
      onMouseEnter={handleShadowEnter}
      onMouseLeave={handleShadowLeave}
    >
      <TargetHighlight
        adapter={isAiProcessing ? (processingAdapter ?? null) : (activeContext?.adapter ?? null)}
        start={highlightSpan?.start ?? 0}
        end={highlightSpan?.end ?? 0}
        mode={isAiProcessing ? "loading" : "idle"}
        active={highlightActive}
        onRestoreSelection={restoreEditorFocus}
      />

      {/* Live proofreading: wavy underlines on native fields (contenteditable
          underlines come from the CSS Custom Highlight API in the controller) */}
      {liveProofread === true &&
        proofreadElement &&
        (isNativeTextField(proofreadElement)) &&
        activeContext?.adapter &&
        !isAiProcessing && (
          <NativeProofreadUnderlines
            adapter={activeContext.adapter}
            issues={proofreadIssues}
          />
        )}

      {/* QuillBot-style hover card anchored to the underlined issue */}
      {hoverCard && (
        <SuggestionCard
          issue={hoverCard.issue}
          flagged={hoverCard.flagged}
          top={suggestionCardPos.top}
          left={suggestionCardPos.left}
          cardRef={registerSuggestionCard}
          onPointerEnterCard={handleCardPointerEnter}
          onPointerLeaveCard={handleCardPointerLeave}
          onApplyFix={(fix) => void handleApplyProofreadFix(hoverCard.issue, fix)}
          onIgnore={() => handleIgnoreProofreadIssue(hoverCard.issue)}
          onAddToDictionary={() => handleAddProofreadWord(hoverCard.issue)}
        />
      )}

      {showDot && (() => {
        const el = activeContext!.adapter?.getElement();
        if (!el) return null;
        // Rects inside an iframe are relative to that frame's viewport.
        const elRect = toTopViewport(el, el.getBoundingClientRect());
        return (
          <TriggerDot
            dotRef={dotRef}
            bottom={window.innerHeight - elRect.bottom + 4}
            right={window.innerWidth - elRect.right + 4}
            size={dotSize}
            loading={isAiProcessing}
            onMouseDown={handleDotMouseDown}
          />
        );
      })()}

      {showFieldChrome && isMenuOpen && (
        <FloatingActionMenu
          menuRef={menuRef}
          top={menuPos.top}
          left={menuPos.left}
          shortcut={dropdownShortcut}
          quickShortcut={shortcut}
          actions={actions}
          menuView={effectiveMenuView}
          onSetMenuView={handleSetMenuView}
          menuItems={menuItems}
          focusedActionIdx={focusedActionIdx}
          onFocusAction={setFocusedActionIdx}
          pendingActionOverride={pendingActionOverride}
          onCancelPending={() => setPendingActionOverride(null)}
          onTriggerAction={triggerAIAction}
          hasAdapter={!!activeContext?.adapter}
          getInferenceOverride={getInferenceOverride}
          cardResultText={cardResultText}
          cardDiff={cardDiff}
          isCardLoading={!!loadingActionId}
          loadingActionId={loadingActionId}
          cardActionId={cardActionId}
          onApplyCard={handleApplyCard}
          onCancelCard={handleCancelCard}
          isCardOnly={isCardOnly}
          confirmState={actionConfirm}
          onConfirmAction={actionConfirm?.action === "cancel_generation" ? confirmCancelGeneration : confirmAbortAndRun}
          onCancelConfirm={cancelActionConfirm}
          onMouseDownCapture={(e) => {
            e.preventDefault();
            isInsideShadow.current = true;
            restoreEditorFocus();
          }}
          onMouseDown={(e) => {
            e.stopPropagation();
          }}
        />
      )}

      {toast && <OverlayToast message={toast.message} type={toast.type} />}
    </div>
  );
}

// ── Wavy underlines for input/textarea fields (overlay strips) ──
// Contenteditable fields are underlined via the CSS Custom Highlight API
// inside LiveProofreader; native fields have no DOM ranges, so thin wavy
// strips are measured with the span-geometry mirror and drawn here.
function NativeProofreadUnderlines({
  adapter,
  issues,
}: {
  adapter: EditableAdapter;
  issues: ProofreadIssue[];
}) {
  const [strips, setStrips] = useState<
    { key: string; kind: ProofreadIssue["kind"]; rects: DOMRect[] }[]
  >([]);

  useEffect(() => {
    if (issues.length === 0) return;

    let raf = 0;
    let last: { key: string; kind: ProofreadIssue["kind"]; rects: DOMRect[] }[] = [];

    const measure = () => {
      raf = 0;
      const next: typeof last = [];
      const groups = getSpansClientRects(adapter, issues);
      for (let i = 0; i < issues.length; i++) {
        const rects = groups[i];
        if (rects.length > 0) next.push({ key: `${i}`, kind: issues[i].kind, rects });
      }
      if (!rectGroupsEqual(last, next)) {
        last = next;
        setStrips(next);
      }
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    schedule();
    const removeScroll = addDeepEventListener("scroll", schedule, { passive: true, capture: true });
    const removeResize = addDeepEventListener("resize", schedule, { passive: true });
    const el = adapter.getElement();
    el.addEventListener("scroll", schedule, { passive: true });
    el.addEventListener("input", schedule);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      removeScroll();
      removeResize();
      el.removeEventListener("scroll", schedule);
      el.removeEventListener("input", schedule);
    };
  }, [adapter, issues]);

  if (issues.length === 0 || strips.length === 0) return null;

  return (
    <>
      {strips.map((strip) =>
        strip.rects.map((rect, i) => (
          <div
            key={`squiggle-${strip.key}-${i}`}
            aria-hidden
            className={
              strip.kind === "spelling"
                ? "hone-squiggle hone-squiggle--spelling"
                : "hone-squiggle hone-squiggle--grammar"
            }
            style={{
              position: "fixed",
              left: rect.left,
              top: rect.bottom - 2,
              width: Math.max(rect.width, 4),
              height: 3,
              zIndex: 2147483644,
            }}
          />
        )),
      )}
    </>
  );
}

function rectGroupsEqual(
  a: { key: string; rects: DOMRect[] }[],
  b: { key: string; rects: DOMRect[] }[],
): boolean {
  if (a.length !== b.length) return false;
  for (let g = 0; g < a.length; g++) {
    if (a[g].key !== b[g].key || a[g].rects.length !== b[g].rects.length) {
      return false;
    }
    for (let i = 0; i < a[g].rects.length; i++) {
      const ra = a[g].rects[i];
      const rb = b[g].rects[i];
      if (
        Math.abs(ra.left - rb.left) > 1 ||
        Math.abs(ra.top - rb.top) > 1 ||
        Math.abs(ra.width - rb.width) > 1
      ) {
        return false;
      }
    }
  }
  return true;
}
