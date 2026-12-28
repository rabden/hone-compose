import { createRoot } from 'react-dom/client';
import App from './app';
import cssText from './content.css?inline';
import { isEditableElement, resolveDeepActiveElement } from './adapters';
import { keepInTopLayer } from './top-layer';

const EXISTING_ID = 'ai-assistant-root-container';

interface MountOptions {
  initialTarget?: Element | null;
  initialCommand?: string | null;
}

let mounted = false;
let pendingMount: MountOptions | null = null;
let waitingForBody = false;

function detachBootstrapListeners() {
  window.removeEventListener('focusin', handleFocusIn, true);
  window.removeEventListener('keydown', handleKeyDown, true);
  chrome.runtime.onMessage.removeListener(handleCommand);
  if (waitingForBody) {
    document.removeEventListener('DOMContentLoaded', flushPendingMount);
    waitingForBody = false;
  }
}

function flushPendingMount() {
  waitingForBody = false;
  if (!pendingMount) return;
  const opts = pendingMount;
  pendingMount = null;
  mount(opts);
}

function mount(opts: MountOptions = {}) {
  if (mounted) return;
  if (document.getElementById(EXISTING_ID)) {
    mounted = true;
    detachBootstrapListeners();
    return;
  }

  if (!document.body) {
    pendingMount = {
      initialTarget: opts.initialTarget ?? pendingMount?.initialTarget,
      initialCommand: opts.initialCommand ?? pendingMount?.initialCommand,
    };
    if (!waitingForBody) {
      waitingForBody = true;
      document.addEventListener('DOMContentLoaded', flushPendingMount, { once: true });
    }
    return;
  }

  mounted = true;
  detachBootstrapListeners();

  const container = document.createElement('div');
  container.id = EXISTING_ID;

  // Zero-size anchor at top-left — children use fixed positioning relative to viewport
  Object.assign(container.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    width: '0',
    height: '0',
    overflow: 'visible',
    zIndex: '2147483647',
    pointerEvents: 'none',
  });

  document.documentElement.appendChild(container);

  // Attach Shadow DOM for style isolation
  const shadowRoot = container.attachShadow({ mode: 'open' });

  // Inject scoped Tailwind CSS into shadow root
  const style = document.createElement('style');
  style.textContent = cssText;
  shadowRoot.appendChild(style);

  // React mount target — pointer events enabled so overlay is interactive
  const reactTarget = document.createElement('div');
  Object.assign(reactTarget.style, {
    pointerEvents: 'none',
    position: 'fixed',
    top: '0',
    left: '0',
    width: '0',
    height: '0',
    overflow: 'visible',
  });
  reactTarget.className = 'ai-assistant-shadow-root';
  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const syncColorScheme = () => {
    reactTarget.classList.toggle('dark', darkQuery.matches);
  };
  syncColorScheme();
  darkQuery.addEventListener('change', syncColorScheme);
  shadowRoot.appendChild(reactTarget);

  // Portal container for floating elements (dropdowns, tooltips, etc.)
  // Used by Radix Portal/Dialog/Select if we add them later
  const portalContainer = document.createElement('div');
  portalContainer.className = 'ai-assistant-portal-root';
  shadowRoot.appendChild(portalContainer);

  const root = createRoot(reactTarget);
  root.render(
    <App
      portalContainer={portalContainer}
      initialTarget={opts.initialTarget}
      initialCommand={opts.initialCommand}
    />,
  );

  // Modal <dialog>s and popovers live in the top layer, above any z-index.
  keepInTopLayer(container);
}

function handleFocusIn(e: FocusEvent) {
  const target = (e.composedPath?.()[0] ?? e.target) as Element | null;
  if (!target || target.nodeType !== Node.ELEMENT_NODE) return;
  if (!isEditableElement(target)) return;
  mount({ initialTarget: target });
}

function handleKeyDown(e: KeyboardEvent) {
  // Default dropdown shortcut fallback (Alt+Shift+D) before the app is mounted.
  if (
    e.altKey &&
    e.shiftKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    e.key?.toLowerCase() === 'd'
  ) {
    e.preventDefault();
    mount({ initialCommand: 'toggle_menu' });
  }
}

function handleCommand(
  message: Record<string, unknown>,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
) {
  if (message?.type === 'COMMAND_TRIGGERED' && typeof message.action === 'string') {
    mount({ initialCommand: message.action });
    sendResponse({ success: true });
  }
}

// Lightweight lazy bootstrap: do not inject Shadow DOM, styles, React, or
// observers until the user focuses a real non-sensitive editable field or
// triggers Hone via shortcut/command. Harper WASM loads only on typing.
const initialActive = resolveDeepActiveElement();
if (initialActive && isEditableElement(initialActive)) {
  mount({ initialTarget: initialActive });
} else {
  window.addEventListener('focusin', handleFocusIn, { capture: true, passive: true });
  window.addEventListener('keydown', handleKeyDown, true);
  chrome.runtime.onMessage.addListener(handleCommand);
}
