import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { cn } from "@/lib/utils";
import { Check, AlertCircle } from "lucide-react";
import { HugeiconsIcon } from "@/components/ui/hugeicons";
import {
  LayoutAlignRightIcon,
  LayoutAlignLeftIcon,
  DashboardCircleIcon,
  ConnectIcon,
  CommandIcon,
  Settings05Icon,
  HistoryIcon,
  AiGenerativeIcon,
} from "@hugeicons/core-free-icons";
import {
  SidebarProvider,
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  useSidebar,
  SidebarFooter,
} from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
} from "@/components/ui/tooltip";
import { Ripple } from "@/components/ui/ripple";
import { Button } from "@/components/ui/material-design-3-button";

import type { CustomAction } from "../content/storage";
import {
  loadCustomActions,
  loadAllActionConfigs,
  getHistory,
  clearHistory,
  addHistoryEntry,
  deleteHistoryEntry,
} from "../content/storage";
import { getActionLabel } from "@/lib/shortcuts";
import { HoneLogo } from "@/components/hone-logo";
import DashboardTab from "./tabs/DashboardTab";
import CustomizationsTab from "./tabs/CustomizationsTab";
import ApiProvidersTab from "./tabs/ApiProvidersTab";
import KeyBindingsTab from "./tabs/KeyBindingsTab";
import HistoryTab from "./tabs/HistoryTab";
import ActionsStudioTab from "./tabs/ActionsStudioTab";
import {
  deleteNeuralPack,
  downloadNeuralPack,
  getNeuralPackStatus,
  type NeuralDownloadProgress,
  type NeuralPackStatus,
} from "@/background/neural/model-store";

interface HistoryItem {
  id: string;
  timestamp: number;
  url: string;
  action: string;
  originalText: string;
  rewrittenText: string;
  provider: string;
  model: string;
}

// Deep-link support for callers like the popup's "last rewrite" card:
// options.html?tab=history&historyId=<uuid> lands on Rewrite History with
// that item's detail modal open. Unknown tabs fall back to the dashboard.
const OPTIONS_TABS = [
  "dashboard",
  "api",
  "shortcut",
  "history",
  "actions",
  "customizations",
] as const;

type OptionsTab = (typeof OPTIONS_TABS)[number];

function initialTabFromUrl(): OptionsTab {
  try {
    const tab = new URLSearchParams(window.location.search).get("tab");
    if (tab && (OPTIONS_TABS as readonly string[]).includes(tab)) {
      return tab as OptionsTab;
    }
  } catch {
    // Non-browser context — fall through to the default.
  }
  return "dashboard";
}

function SidebarWhitespaceTrigger() {  const { state, setOpen, isMobile } = useSidebar();
  const isCollapsed = state === "collapsed";

  if (!isCollapsed) {
    return <div className="flex-1 min-h-0" />;
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="flex-1 w-full bg-transparent border-none cursor-e-resize outline-none"
          aria-label="Expand Sidebar"
        />
      </TooltipTrigger>
      <TooltipContent
        side="right"
        align="center"
        hidden={state !== "collapsed" || isMobile}
      >
        Expand Sidebar
      </TooltipContent>
    </Tooltip>
  );
}

function SidebarToggleInHeader() {
  const { toggleSidebar, state, isMobile } = useSidebar();
  const isCollapsed = state === "collapsed";
  const label = isCollapsed ? "Expand Sidebar" : "Collapse Sidebar";

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            shape="square"
            onClick={toggleSidebar}
            aria-label={label}
            className="text-muted-foreground"
          >
            <HugeiconsIcon
              icon={isCollapsed ? LayoutAlignRightIcon : LayoutAlignLeftIcon}
              className={cn(
                "size-4 transition-transform duration-200 ease-[cubic-bezier(0.16,1,0.3,1)]",
                isCollapsed && "rotate-180",
              )}
            />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="right" align="center" hidden={isMobile}>
          {label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export default function Options() {
  const [activeTab, setActiveTab] = useState<
    "dashboard" | "api" | "shortcut" | "history" | "actions" | "customizations"
  >(initialTabFromUrl);
  const [customActions, setCustomActions] = useState<CustomAction[]>([]);
  const [actionConfigs, setActionConfigs] = useState<CustomAction[]>([]);
  const [editingAction, setEditingAction] = useState<CustomAction | null>(null);
  const [isNewAction, setIsNewAction] = useState(false);
  const [testInput, setTestInput] = useState("");
  const [testResult, setTestResult] = useState("");
  const [testLoading, setTestLoading] = useState(false);

  // Provider & settings state
  const [activeProvider, setActiveProvider] = useState("openrouter");
  const [openaiCompatibleKey, setOpenaiCompatibleKey] = useState("");
  const [openaiCompatibleModel, setOpenaiCompatibleModel] = useState("gpt-5-mini");
  const [openaiCompatibleBaseUrl, setOpenaiCompatibleBaseUrl] = useState("");
  const [anthropicShapeKey, setAnthropicShapeKey] = useState("");
  const [anthropicShapeModel, setAnthropicShapeModel] = useState(
    "claude-sonnet-4-6",
  );
  const [anthropicShapeBaseUrl, setAnthropicShapeBaseUrl] = useState("");
  const [openrouterKey, setOpenrouterKey] = useState("");
  const [openrouterModel, setOpenrouterModel] = useState("");
  const [googleAiStudioKey, setGoogleAiStudioKey] = useState("");
  const [googleAiStudioModel, setGoogleAiStudioModel] =
    useState("gemma-4-31b-it");
  const [groqKey, setGroqKey] = useState("");
  const [groqModel, setGroqModel] = useState("groq/compound-mini");
  const [deepseekKey, setDeepseekKey] = useState("");
  const [deepseekModel, setDeepseekModel] = useState("deepseek-chat");

  // Shortcut states
  const [shortcutKey, setShortcutKey] = useState("");
  const [shortcutCtrl, setShortcutCtrl] = useState(false);
  const [shortcutAlt, setShortcutAlt] = useState(false);
  const [shortcutShift, setShortcutShift] = useState(false);
  const [shortcutMeta, setShortcutMeta] = useState(false);
  const [shortcutAction, setShortcutAction] = useState("fix_spelling");
  const [isRecordingKey, setIsRecordingKey] = useState(false);
  const [dropdownShortcutKey, setDropdownShortcutKey] = useState("d");
  const [dropdownShortcutCtrl, setDropdownShortcutCtrl] = useState(false);
  const [dropdownShortcutAlt, setDropdownShortcutAlt] = useState(true);
  const [dropdownShortcutShift, setDropdownShortcutShift] = useState(true);
  const [dropdownShortcutMeta, setDropdownShortcutMeta] = useState(false);
  const [isRecordingDropdownKey, setIsRecordingDropdownKey] = useState(false);

  // Appearance settings state
  const [hideDot, setHideDot] = useState(false);
  const [previewInCard, setPreviewInCard] = useState(true);
  const [enableProviderFallback, setEnableProviderFallback] = useState(true);
  const [liveProofread, setLiveProofread] = useState(true);
  const [proofreadEngine, setProofreadEngine] = useState<"harper" | "electra">("harper");
  const [packStatus, setPackStatus] = useState<NeuralPackStatus>({ ready: false, totalBytes: 0 });
  const [downloadProgress, setDownloadProgress] = useState<NeuralDownloadProgress | null>(null);
  const [isRemovingPack, setIsRemovingPack] = useState(false);
  const [packError, setPackError] = useState<string | null>(null);
  const downloadingRef = useRef(false);
  const removingRef = useRef(false);

  // History limit
  const [historyLimit, setHistoryLimit] = useState(1000);

  // History & Toast status states
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // History tab: search, selection, dialog, virtualization
  const [historySearch, setHistorySearch] = useState("");
  const [selectedHistoryItem, setSelectedHistoryItem] =
    useState<HistoryItem | null>(null);
  const [historyDialogOpen, setHistoryDialogOpen] = useState(false);

  const filteredHistory = useMemo(
    () =>
      history.filter((item) => {
        if (!historySearch.trim()) return true;
        const q = historySearch.toLowerCase();
        return (
          item.originalText?.toLowerCase().includes(q) ||
          item.rewrittenText?.toLowerCase().includes(q) ||
          item.url?.toLowerCase().includes(q) ||
          item.action?.toLowerCase().includes(q) ||
          item.provider?.toLowerCase().includes(q) ||
          item.model?.toLowerCase().includes(q)
        );
      }),
    [history, historySearch],
  );

  const [saveStatus, setSaveStatus] = useState<{
    message: string;
    type: "success" | "error";
  } | null>(null);
  const [lastDeletedItem, setLastDeletedItem] = useState<HistoryItem | null>(
    null,
  );
  const [clearAllDialogOpen, setClearAllDialogOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    contentRef.current?.scrollTo(0, 0);
  }, [activeTab]);
  const initialLoadComplete = useRef(false);

  // Fetch initial settings from local storage
  useEffect(() => {
    let active = true;
    void getNeuralPackStatus().then((status) => {
      if (active) setPackStatus(status);
    });

    chrome.storage.local
      .get([
        "activeProvider",
        "openaiCompatibleKey",
        "openaiCompatibleModel",
        "openaiCompatibleBaseUrl",
        "anthropicShapeKey",
        "anthropicShapeModel",
        "anthropicShapeBaseUrl",
        "openrouterKey",
        "openrouterModel",
        "googleAiStudioKey",
        "googleAiStudioModel",
        "groqKey",
        "groqModel",
        "deepseekKey",
        "deepseekModel",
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
        "enableProviderFallback",
        "liveProofread",
        "proofreadEngine",
        "historyLimit",
        "history",
      ])
      .then((res: Record<string, unknown>) => {
        if (!active) return;
        const r = res as Record<string, string | undefined>;
        if (r.activeProvider) setActiveProvider(r.activeProvider);

        if (r.openaiCompatibleKey) setOpenaiCompatibleKey(r.openaiCompatibleKey);
        if (r.openaiCompatibleModel) setOpenaiCompatibleModel(r.openaiCompatibleModel);
        if (r.openaiCompatibleBaseUrl) setOpenaiCompatibleBaseUrl(r.openaiCompatibleBaseUrl);

        if (r.anthropicShapeKey) setAnthropicShapeKey(r.anthropicShapeKey);
        if (r.anthropicShapeModel) setAnthropicShapeModel(r.anthropicShapeModel);
        if (r.anthropicShapeBaseUrl) setAnthropicShapeBaseUrl(r.anthropicShapeBaseUrl);

        if (r.openrouterKey) setOpenrouterKey(r.openrouterKey);
        if (r.openrouterModel) setOpenrouterModel(r.openrouterModel);

        if (r.googleAiStudioKey) setGoogleAiStudioKey(r.googleAiStudioKey);
        if (r.googleAiStudioModel)
          setGoogleAiStudioModel(r.googleAiStudioModel);

        if (r.groqKey) setGroqKey(r.groqKey);
        if (r.groqModel) setGroqModel(r.groqModel);

        if (r.deepseekKey) setDeepseekKey(r.deepseekKey);
        if (r.deepseekModel) setDeepseekModel(r.deepseekModel);

        if (r.shortcutKey) setShortcutKey(r.shortcutKey);
        setShortcutCtrl(!!res.shortcutCtrl);
        setShortcutAlt(!!res.shortcutAlt);
        setShortcutShift(!!res.shortcutShift);
        setShortcutMeta(!!res.shortcutMeta);
        if (r.shortcutAction) setShortcutAction(r.shortcutAction);

        if (r.dropdownShortcutKey !== undefined)
          setDropdownShortcutKey(r.dropdownShortcutKey);
        setDropdownShortcutAlt(
          res.dropdownShortcutAlt !== undefined
            ? !!res.dropdownShortcutAlt
            : true,
        );
        setDropdownShortcutCtrl(!!res.dropdownShortcutCtrl);
        setDropdownShortcutShift(
          res.dropdownShortcutShift !== undefined
            ? !!res.dropdownShortcutShift
            : true,
        );
        setDropdownShortcutMeta(!!res.dropdownShortcutMeta);

        setHideDot(!!res.hideDot);
        setPreviewInCard(res.previewInCard !== undefined ? !!res.previewInCard : true);
        setEnableProviderFallback(res.enableProviderFallback !== false);
        setLiveProofread(res.liveProofread !== undefined ? !!res.liveProofread : true);
        setProofreadEngine(res.proofreadEngine === "electra" ? "electra" : "harper");

        setHistoryLimit(
          typeof res.historyLimit === "number"
            ? Math.min(2000, Math.max(200, Math.round(res.historyLimit)))
            : 1000,
        );

        initialLoadComplete.current = true;

        getHistory().then(async (existingDBHistory) => {
          let finalHistory = existingDBHistory;
          if (res.history && Array.isArray(res.history) && res.history.length > 0) {
            for (const item of res.history) {
              if (!existingDBHistory.some(existing => existing.id === item.id)) {
                await addHistoryEntry(item);
              }
            }
            finalHistory = await getHistory();
            await chrome.storage.local.remove('history');
          }
          const sorted = [...finalHistory].sort((a, b) => b.timestamp - a.timestamp);
          setHistory(sorted as HistoryItem[]);
          // Popup deep-link: options.html?tab=history&historyId=<id>
          try {
            const historyId = new URLSearchParams(window.location.search).get("historyId");
            if (historyId) {
              const found = (sorted as HistoryItem[]).find((item) => item.id === historyId);
              if (found) {
                setSelectedHistoryItem(found);
                setHistoryDialogOpen(true);
              }
            }
          } catch {
            // Malformed URL — stay on the list.
          }
        }).catch((err) => console.error("Failed to load history from IndexedDB:", err));
      })
      .catch(console.error);
    loadCustomActions().then(setCustomActions);
    loadAllActionConfigs().then(setActionConfigs);
    return () => {
      active = false;
    };
  }, []);

  const engineSelectSeqRef = useRef(0);

  // Keep profile-wide engine preference & cached pack status synced across Options pages
  useEffect(() => {
    const onStorageChange = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ) => {
      if (areaName !== "local") return;
      const engineChanged = "proofreadEngine" in changes;
      const packChanged = "neuralPackRevision" in changes;
      if (!engineChanged && !packChanged) return;
      if (engineChanged) {
        engineSelectSeqRef.current += 1;
        const next = changes.proofreadEngine?.newValue;
        setProofreadEngine(next === "electra" ? "electra" : "harper");
      }
      void getNeuralPackStatus().then(setPackStatus);
    };
    chrome.storage.onChanged.addListener(onStorageChange);
    return () => chrome.storage.onChanged.removeListener(onStorageChange);
  }, []);

  const handleSelectProofreadEngine = useCallback(
    async (next: "harper" | "electra") => {
      const seq = ++engineSelectSeqRef.current;
      if (next === "electra") {
        const currentPack = await getNeuralPackStatus();
        if (seq !== engineSelectSeqRef.current) return;
        setPackStatus(currentPack);
        if (!currentPack.ready) {
          setPackError("Download the neural pack below to enable ELECTRA-Small.");
          return;
        }
      }
      setPackError(null);
      try {
        if (seq !== engineSelectSeqRef.current) return;
        await chrome.storage.local.set({ proofreadEngine: next });
        if (seq !== engineSelectSeqRef.current) return;
        setProofreadEngine(next);
      } catch (err) {
        if (seq === engineSelectSeqRef.current) {
          setPackError(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [],
  );

  const handleDownloadNeuralPack = useCallback(async () => {
    if (downloadingRef.current || removingRef.current) return;
    downloadingRef.current = true;
    engineSelectSeqRef.current += 1;
    setPackError(null);
    setDownloadProgress({ stage: "model", percent: 1 });
    try {
      const next = await downloadNeuralPack((p) => setDownloadProgress(p));
      setPackStatus(next);
      setDownloadProgress(null);
      try {
        await chrome.storage.local.set({
          proofreadEngine: "electra",
          neuralPackRevision: next.installedAt ?? Date.now(),
        });
        setProofreadEngine("electra");
      } catch (persistErr) {
        setPackError(
          persistErr instanceof Error
            ? `Model downloaded, but failed to save preference: ${persistErr.message}`
            : "Model downloaded, but failed to save preference.",
        );
      }
    } catch (err) {
      setPackError(err instanceof Error ? err.message : String(err));
      setDownloadProgress(null);
    } finally {
      downloadingRef.current = false;
    }
  }, []);

  const handleDeleteNeuralPack = useCallback(async () => {
    if (downloadingRef.current || removingRef.current) return;
    removingRef.current = true;
    engineSelectSeqRef.current += 1;
    setIsRemovingPack(true);
    setPackError(null);
    try {
      // Switch engine preference and bump pack revision first so active checks
      // stop using ELECTRA before deleting the cached files.
      await chrome.storage.local.set({
        proofreadEngine: "harper",
        neuralPackRevision: Date.now(),
      });
      setProofreadEngine("harper");
      await deleteNeuralPack();
      setPackStatus({ ready: false, totalBytes: 0 });
    } catch (err) {
      setPackError(err instanceof Error ? err.message : String(err));
      void getNeuralPackStatus().then(setPackStatus);
    } finally {
      removingRef.current = false;
      setIsRemovingPack(false);
    }
  }, []);

  // Realtime history updates — listen for messages from service worker + visibility change
  const refreshHistory = useCallback(async () => {
    try {
      const fresh = await getHistory();
      const sorted = [...fresh].sort((a, b) => b.timestamp - a.timestamp);
      setHistory(sorted as HistoryItem[]);
    } catch (err) {
      console.error("Failed to refresh history:", err);
    }
  }, []);

  useEffect(() => {
    const handler = (msg: { type?: string }) => {
      if (msg.type === "HISTORY_UPDATED") refreshHistory();
    };
    chrome.runtime.onMessage.addListener(handler);

    const onVisible = () => {
      if (document.visibilityState === "visible") {
        refreshHistory();
        void getNeuralPackStatus().then(setPackStatus);
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      chrome.runtime.onMessage.removeListener(handler);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshHistory]);

  // Auto-save provider settings on change
  useEffect(() => {
    if (!initialLoadComplete.current) return;
    chrome.storage.local
      .set({
        activeProvider,
        openaiCompatibleKey,
        openaiCompatibleModel,
        openaiCompatibleBaseUrl,
        anthropicShapeKey,
        anthropicShapeModel,
        anthropicShapeBaseUrl,
        openrouterKey,
        openrouterModel,
        googleAiStudioKey,
        googleAiStudioModel,
        groqKey,
        groqModel,
        deepseekKey,
        deepseekModel,
      })
      .catch(console.error);
  }, [
    activeProvider,
    openaiCompatibleKey,
    openaiCompatibleModel,
    openaiCompatibleBaseUrl,
    anthropicShapeKey,
    anthropicShapeModel,
    anthropicShapeBaseUrl,
    openrouterKey,
    openrouterModel,
    googleAiStudioKey,
    googleAiStudioModel,
    groqKey,
    groqModel,
    deepseekKey,
    deepseekModel,
  ]);

  // Auto-save shortcut & appearance settings on change (proofreadEngine is saved explicitly)
  useEffect(() => {
    if (!initialLoadComplete.current) return;
    chrome.storage.local
      .set({
        shortcutKey,
        shortcutCtrl,
        shortcutAlt,
        shortcutShift,
        shortcutMeta,
        shortcutAction,
        dropdownShortcutKey,
        dropdownShortcutCtrl,
        dropdownShortcutAlt,
        dropdownShortcutShift,
        dropdownShortcutMeta,
        hideDot,
        previewInCard,
        enableProviderFallback,
        liveProofread,
        historyLimit,
      })
      .catch(console.error);
  }, [
    shortcutKey,
    shortcutCtrl,
    shortcutAlt,
    shortcutShift,
    shortcutMeta,
    shortcutAction,
    dropdownShortcutKey,
    dropdownShortcutCtrl,
    dropdownShortcutAlt,
    dropdownShortcutShift,
    dropdownShortcutMeta,
    hideDot,
    previewInCard,
    enableProviderFallback,
    liveProofread,
    historyLimit,
  ]);

  // Show status toasts
  const triggerSaveStatus = (message: string, type: "success" | "error") => {
    setSaveStatus({ message, type });
    setTimeout(() => {
      setSaveStatus(null);
      setLastDeletedItem(null);
    }, 3000);
  };

  // Handle shortcut recording keypresses
  useEffect(() => {
    if (!isRecordingKey) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();

      const key = e.key;
      if (key === "Escape") {
        setIsRecordingKey(false);
        return;
      }

      // Filter out pure modifier presses
      if (["Control", "Alt", "Shift", "Meta"].includes(key)) {
        setShortcutCtrl(e.ctrlKey);
        setShortcutAlt(e.altKey);
        setShortcutShift(e.shiftKey);
        setShortcutMeta(e.metaKey);
        return;
      }

      setShortcutCtrl(e.ctrlKey);
      setShortcutAlt(e.altKey);
      setShortcutShift(e.shiftKey);
      setShortcutMeta(e.metaKey);
      setShortcutKey(key);
      setIsRecordingKey(false);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isRecordingKey]);

  // Handle dropdown shortcut recording keypresses
  useEffect(() => {
    if (!isRecordingDropdownKey) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();

      const key = e.key;
      if (key === "Escape") {
        setIsRecordingDropdownKey(false);
        return;
      }

      // Filter out pure modifier presses
      if (["Control", "Alt", "Shift", "Meta"].includes(key)) {
        setDropdownShortcutCtrl(e.ctrlKey);
        setDropdownShortcutAlt(e.altKey);
        setDropdownShortcutShift(e.shiftKey);
        setDropdownShortcutMeta(e.metaKey);
        return;
      }

      setDropdownShortcutCtrl(e.ctrlKey);
      setDropdownShortcutAlt(e.altKey);
      setDropdownShortcutShift(e.shiftKey);
      setDropdownShortcutMeta(e.metaKey);
      setDropdownShortcutKey(key);
      setIsRecordingDropdownKey(false);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isRecordingDropdownKey]);

  // History action copy helper
  const handleCopyHistory = (text: string, id: string) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 2000);
    });
  };

  // Clear single history entry
  const handleDeleteHistory = async (id: string) => {
    const item = history.find((h) => h.id === id);
    if (!item) return;
    const updatedHistory = history.filter((h) => h.id !== id);
    setHistory(updatedHistory);
    await deleteHistoryEntry(id);
    setLastDeletedItem(item);
    triggerSaveStatus("History item deleted.", "success");
  };

  const handleUndoDelete = async () => {
    if (!lastDeletedItem) return;
    const updatedHistory = [...history, lastDeletedItem].sort(
      (a, b) => b.timestamp - a.timestamp,
    );
    setHistory(updatedHistory);
    await addHistoryEntry(lastDeletedItem);
    setLastDeletedItem(null);
    setSaveStatus(null);
    triggerSaveStatus("Delete undone.", "success");
  };

  // Clear all history logs
  const handleClearAllHistory = async () => {
    setHistory([]);
    await clearHistory();
    setClearAllDialogOpen(false);
    triggerSaveStatus("All history cleared.", "success");
  };

  const getActionName = (actionCode: string) =>
    getActionLabel(actionCode, customActions);

  const NAV_ITEMS = [
    { value: "dashboard", label: "Dashboard", icon: DashboardCircleIcon },
    { value: "api", label: "API Providers", icon: ConnectIcon },
    { value: "shortcut", label: "Key Bindings", icon: CommandIcon },
    { value: "customizations", label: "Customizations", icon: Settings05Icon },
    { value: "history", label: "Rewrite History", icon: HistoryIcon },
    { value: "actions", label: "Actions Studio", icon: AiGenerativeIcon },
  ] as const;

  return (
    <SidebarProvider defaultOpen={true}>
      <div className="flex flex-col w-full h-[100dvh] overflow-hidden bg-background">
        {/* Full-width Header */}
        <header className="flex items-center h-12 px-4 bg-background shrink-0 relative select-none">
          <div className="absolute left-2">
            <SidebarToggleInHeader />
          </div>
          <div className="flex-1 flex items-center justify-center">
            <div className="flex items-center gap-2">
              <HoneLogo size={20} alt="" />
              <span className="font-semibold text-sm tracking-wide text-foreground">
                Hone compose
              </span>
            </div>
          </div>
          <div className="w-8" />
        </header>

        {/* Body: Sidebar + Content */}
        <div className="flex flex-1 min-h-0 min-w-0">
          {/* Sidebar */}
          <Sidebar
            collapsible="icon"
            variant="sidebar"
            className="hidden md:flex bg-background !top-12 !h-[calc(100dvh-3rem)] !border-r-0"
          >
            <TooltipProvider>
              <SidebarContent>
                <SidebarGroup className="p-2">
                  <SidebarGroupContent>
                    <SidebarMenu className="gap-0.5">
                      {NAV_ITEMS.map((item, index) => {
                        const Icon = item.icon;
                        return (
                          <SidebarMenuItem key={item.value}>
                            <div
                              className={cn(
                                "absolute left-0 top-1/2 -translate-y-1/2 -translate-x-[150%] w-0.5 bg-foreground rounded-full transition-all duration-200 ease-[cubic-bezier(0.16,1,0.3,1)]",
                                activeTab === item.value
                                  ? "h-5 opacity-100 scale-y-100"
                                  : "h-5 opacity-0 scale-y-0",
                              )}
                            />
                            <SidebarMenuButton
                              isActive={activeTab === item.value}
                              onClick={() => setActiveTab(item.value)}
                              tooltip={item.label}
                              className="relative data-[active=true]:bg-muted/60 data-[active=true]:text-foreground data-[active=true]:font-semibold hover:bg-muted/30 active:scale-[0.98] transition-all duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] rounded-lg animate-in fade-in slide-in-from-top-1 duration-300 fill-mode-backwards select-none"
                              style={{ animationDelay: `${index * 40}ms` }}
                            >
                              <Ripple />
                              <HugeiconsIcon
                                icon={Icon}
                                className={cn(
                                  "size-4 shrink-0 transition-colors duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] relative z-10 pointer-events-none",
                                  activeTab === item.value
                                    ? "text-foreground"
                                    : // Solid dim color — mixing toward the background avoids the
                                      // alpha-compositing seams that opacity creates where icon
                                      // paths overlap.
                                      "text-[color-mix(in_oklab,var(--muted-foreground)_55%,var(--background))]",
                                )}
                              />
                              <span className="text-sm whitespace-nowrap relative z-10 pointer-events-none">
                                {item.label}
                              </span>
                            </SidebarMenuButton>
                          </SidebarMenuItem>
                        );
                      })}
                    </SidebarMenu>
                  </SidebarGroupContent>
                </SidebarGroup>
                <SidebarWhitespaceTrigger />
              </SidebarContent>
              <SidebarFooter className="pb-2 pl-3">
                <div className="text-[10px] text-muted-foreground/60 select-none whitespace-nowrap flex items-center gap-1.5">
                  <span className="group-data-[collapsible=icon]:hidden">
                    Hone compose
                  </span>
                  <span className="opacity-50 group-data-[collapsible=icon]:hidden">
                    /
                  </span>
                  <span>v{chrome.runtime.getManifest().version}</span>
                </div>
              </SidebarFooter>
            </TooltipProvider>
          </Sidebar>

          {/* Main content area */}
          <main className="flex-1 min-h-0 min-w-0 flex flex-col">
            <div className="flex-1 mb-2 mr-2 rounded-lg bg-card flex flex-col min-h-0 min-w-0 relative">
              <div ref={contentRef} className="flex-1 min-h-0 overflow-y-auto p-6 overflow-x-hidden min-w-0">
                {activeTab === "dashboard" && (
                  <DashboardTab
                    setActiveTab={setActiveTab}
                    history={history}
                    actionConfigs={actionConfigs}
                    onOpenHistoryItem={(item) => {
                      setSelectedHistoryItem(item);
                      setHistoryDialogOpen(true);
                      setActiveTab("history");
                    }}
                  />
                )}

                {activeTab === "api" && (
                  <ApiProvidersTab
                    activeProvider={activeProvider}
                    setActiveProvider={setActiveProvider}
                    openaiCompatibleKey={openaiCompatibleKey}
                    setOpenaiCompatibleKey={setOpenaiCompatibleKey}
                    openaiCompatibleModel={openaiCompatibleModel}
                    setOpenaiCompatibleModel={setOpenaiCompatibleModel}
                    openaiCompatibleBaseUrl={openaiCompatibleBaseUrl}
                    setOpenaiCompatibleBaseUrl={setOpenaiCompatibleBaseUrl}
                    anthropicShapeKey={anthropicShapeKey}
                    setAnthropicShapeKey={setAnthropicShapeKey}
                    anthropicShapeModel={anthropicShapeModel}
                    setAnthropicShapeModel={setAnthropicShapeModel}
                    anthropicShapeBaseUrl={anthropicShapeBaseUrl}
                    setAnthropicShapeBaseUrl={setAnthropicShapeBaseUrl}
                    openrouterKey={openrouterKey}
                    setOpenrouterKey={setOpenrouterKey}
                    openrouterModel={openrouterModel}
                    setOpenrouterModel={setOpenrouterModel}
                    googleAiStudioKey={googleAiStudioKey}
                    setGoogleAiStudioKey={setGoogleAiStudioKey}
                    googleAiStudioModel={googleAiStudioModel}
                    setGoogleAiStudioModel={setGoogleAiStudioModel}
                    groqKey={groqKey}
                    setGroqKey={setGroqKey}
                    groqModel={groqModel}
                    setGroqModel={setGroqModel}
                    deepseekKey={deepseekKey}
                    setDeepseekKey={setDeepseekKey}
                    deepseekModel={deepseekModel}
                    setDeepseekModel={setDeepseekModel}
                  />
                )}

                {activeTab === "shortcut" && (
                  <KeyBindingsTab
                    shortcutKey={shortcutKey}
                    setShortcutKey={setShortcutKey}
                    shortcutCtrl={shortcutCtrl}
                    setShortcutCtrl={setShortcutCtrl}
                    shortcutAlt={shortcutAlt}
                    setShortcutAlt={setShortcutAlt}
                    shortcutShift={shortcutShift}
                    setShortcutShift={setShortcutShift}
                    shortcutMeta={shortcutMeta}
                    setShortcutMeta={setShortcutMeta}
                    shortcutAction={shortcutAction}
                    setShortcutAction={setShortcutAction}
                    isRecordingKey={isRecordingKey}
                    setIsRecordingKey={setIsRecordingKey}
                    dropdownShortcutKey={dropdownShortcutKey}
                    setDropdownShortcutKey={setDropdownShortcutKey}
                    dropdownShortcutCtrl={dropdownShortcutCtrl}
                    setDropdownShortcutCtrl={setDropdownShortcutCtrl}
                    dropdownShortcutAlt={dropdownShortcutAlt}
                    setDropdownShortcutAlt={setDropdownShortcutAlt}
                    dropdownShortcutShift={dropdownShortcutShift}
                    setDropdownShortcutShift={setDropdownShortcutShift}
                    dropdownShortcutMeta={dropdownShortcutMeta}
                    setDropdownShortcutMeta={setDropdownShortcutMeta}
                    isRecordingDropdownKey={isRecordingDropdownKey}
                    setIsRecordingDropdownKey={setIsRecordingDropdownKey}
                    customActions={customActions}
                  />
                )}

                {activeTab === "customizations" && (
                  <CustomizationsTab
                    hideDot={hideDot}
                    setHideDot={setHideDot}
                    previewInCard={previewInCard}
                    setPreviewInCard={setPreviewInCard}
                    enableProviderFallback={enableProviderFallback}
                    setEnableProviderFallback={setEnableProviderFallback}
                    liveProofread={liveProofread}
                    setLiveProofread={setLiveProofread}
                    proofreadEngine={proofreadEngine}
                    onSelectProofreadEngine={handleSelectProofreadEngine}
                    packStatus={packStatus}
                    downloadProgress={downloadProgress}
                    isRemovingPack={isRemovingPack}
                    packError={packError}
                    onDownloadNeuralPack={handleDownloadNeuralPack}
                    onDeleteNeuralPack={handleDeleteNeuralPack}
                    historyLimit={historyLimit}
                    setHistoryLimit={setHistoryLimit}
                  />
                )}

                {activeTab === "history" && (
                  <HistoryTab
                    history={history}
                    historySearch={historySearch}
                    setHistorySearch={setHistorySearch}
                    selectedHistoryItem={selectedHistoryItem}
                    setSelectedHistoryItem={setSelectedHistoryItem}
                    historyDialogOpen={historyDialogOpen}
                    setHistoryDialogOpen={setHistoryDialogOpen}
                    clearAllDialogOpen={clearAllDialogOpen}
                    setClearAllDialogOpen={setClearAllDialogOpen}
                    copiedId={copiedId}
                    contentRef={contentRef}
                    filteredHistory={filteredHistory}
                    getActionName={getActionName}
                    handleCopyHistory={handleCopyHistory}
                    handleDeleteHistory={handleDeleteHistory}
                    handleClearAllHistory={handleClearAllHistory}
                  />
                )}

                {activeTab === "actions" && (
                  <ActionsStudioTab
                    actionConfigs={actionConfigs}
                    setActionConfigs={setActionConfigs}
                    editingAction={editingAction}
                    setEditingAction={setEditingAction}
                    isNewAction={isNewAction}
                    setIsNewAction={setIsNewAction}
                    testInput={testInput}
                    setTestInput={setTestInput}
                    testResult={testResult}
                    setTestResult={setTestResult}
                    testLoading={testLoading}
                    setTestLoading={setTestLoading}
                    triggerSaveStatus={triggerSaveStatus}
                  />
                )}

                {/* Sleek Scoped Global Toast */}
              </div>
              {saveStatus && (
                <div
                  className={`fixed bottom-6 right-6 flex items-center gap-2.5 px-4.5 py-3 rounded-lg text-xs shadow-lg border transition-all duration-300 animate-in fade-in slide-in-from-bottom-2 z-50 bg-card
            ${
              saveStatus.type === "success"
                ? "border-border text-foreground"
                : "border-red-500/20 text-red-400"
            }`}
                >
                  {saveStatus.type === "success" ? (
                    <Check className="w-4 h-4 text-foreground" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-red-500" />
                  )}
                  <span className="font-medium">{saveStatus.message}</span>
                  {saveStatus.type === "success" && lastDeletedItem && (
                    <button
                      onClick={handleUndoDelete}
                      className="ml-1 text-[10px] font-semibold text-foreground/50 hover:text-foreground underline underline-offset-2 transition-colors whitespace-nowrap"
                    >
                      Undo
                    </button>
                  )}
                </div>
              )}
            </div>
          </main>
        </div>
      </div>
    </SidebarProvider>
  );
}
