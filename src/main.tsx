import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles/app.css';
import { trackVisibleHeight } from './ui/visibleHeight';
import { useStore } from './state/store';
import { parseUiConfigFromParams } from './ui/config';
import { ASSEMBLIES } from './data';
import { IFC_SAMPLES, loadIfcSample } from './import/ifcApi';
import { getActiveManager } from './render/babylon/managerRegistry';
import { installEmbedBridge } from './embed/bridge';
import { installErrorReporting } from './diagnostics/errorReport';
import { installErrorCapture, logEntries, logEvent } from './diagnostics/log';

// First, before anything below can throw: an error during start-up is exactly
// the one a phone hides, and it is no use if capture begins after it.
installErrorCapture();
// And send them home, from a deployed build: see diagnostics/errorReport.ts.
if (!import.meta.env.DEV) installErrorReporting(import.meta.env.VITE_ERROR_REPORT_URL || '/api/errors');

// Config for the standalone/iframe build comes from URL params, e.g.
//   /?ui=minimal&embedded=1&accent=%23ff7a00
const config = parseUiConfigFromParams(typeof window !== 'undefined' ? window.location.search : '');

// `?assembly=kallax-4x4` opens straight into one sample — the phone is where
// this gets tested, and typing a URL beats hunting through a picker in AR.
// An exact id wins over a name that merely contains the text, so a link never
// depends on the order of the sample list; a link to nothing says so rather
// than quietly opening something else.
const wanted = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '').get('assembly');
if (wanted) {
  const w = wanted.toLowerCase();
  const chosen = ASSEMBLIES.find((a) => a.id === wanted)
    ?? ASSEMBLIES.find((a) => a.name.toLowerCase() === w)
    ?? ASSEMBLIES.find((a) => a.name.toLowerCase().includes(w));
  const ifcSample = IFC_SAMPLES.find((x) => x.id === wanted);
  if (chosen) {
    useStore.getState().loadAssembly(chosen);
  } else if (ifcSample) {
    // An IFC sample is read when asked for, through the same import as a file.
    void loadIfcSample(ifcSample.id).then((a) => { if (a) useStore.getState().loadAssembly(a); }).catch((error: unknown) => {
      logEvent('error', 'ifc failed', { file: ifcSample.name, error: String(error) });
      useStore.getState().setArError(`${ifcSample.name} could not be opened: ${String(error)}`);
    });
  } else {
    logEvent('ar', 'unknown assembly in link', { wanted });
    useStore.getState().setArError(`This link asks for “${wanted}”, which is not here — showing ${useStore.getState().assembly.name} instead.`);
  }
}

// `?step=<id>` resumes where the operator was.
//
// This is the hand-off to iOS: an iPad's browser has no WebXR, so the way to
// real tracking is an App Clip, and a clip is a separate browsing context —
// nothing but the address carries across. Landing back on step one of a
// fourteen-bay rack because you asked for better tracking is the kind of small
// insult that stops people using the better thing.
const step = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '').get('step');
if (step) {
  const assembly = useStore.getState().assembly;
  if (assembly.steps.some((s) => s.id === step)) useStore.getState().setActiveStep(step);
  else logEvent('ar', 'unknown step in link', { step, assembly: assembly.id });
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<StrictMode><ErrorBoundary><App config={config} /></ErrorBoundary></StrictMode>);

// Expose the store and the live scene for demo/e2e driving (read-only handles).
(window as unknown as { spatialStore?: typeof useStore }).spatialStore = useStore;
(window as unknown as { spatialScene?: typeof getActiveManager }).spatialScene = getActiveManager;
// And the session log, so a failing check can say what the app was doing.
(window as unknown as { spatialLog?: typeof logEntries }).spatialLog = logEntries;
// And the vision runtimes' own loaders, loaded on demand like the app does, so
// a check can prove they come from this origin and actually run.
(window as unknown as { spatialRuntimes?: object }).spatialRuntimes = {
  opencv: () => import('./vision/opencv').then((m) => m.loadOpenCV()),
  onnx: () => import('./vision/onnx').then((m) => m.loadOrt()),
};

const parentOrigin = new URLSearchParams(window.location.search).get('parentOrigin');
if (parentOrigin && window.parent !== window) {
  try {
    const disposeBridge = installEmbedBridge(parentOrigin);
    window.addEventListener('pagehide', (event) => {
      if (!event.persisted) disposeBridge();
    });
    import.meta.hot?.dispose(disposeBridge);
  } catch (error) {
    console.error('Viewer host integration could not start', error);
    useStore.getState().setArError('Host integration is unavailable: parentOrigin must be an exact HTTP(S) origin.');
  }
}

// Register the offline app-shell service worker in production (secure contexts
// only; skipped in dev and where unsupported).
if ('serviceWorker' in navigator && window.isSecureContext && !import.meta.env.DEV) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then((registration) => reportLoadedAssets(registration))
      .catch(() => undefined);
  });
}

/**
 * Tell the worker which bundles this page has loaded, now and from here on.
 *
 * The renderer is loaded on demand, so on a first visit it arrives before the
 * worker controls the page and never passes through its cache. `buffered`
 * replays everything loaded so far; later loads are reported as they finish.
 */
function reportLoadedAssets(registration: ServiceWorkerRegistration): void {
  if (typeof PerformanceObserver === 'undefined') return;
  const observer = new PerformanceObserver((list) => {
    const urls: string[] = [];
    for (const entry of list.getEntries()) {
      try {
        const url = new URL(entry.name);
        if (url.origin === location.origin && url.pathname.startsWith('/assets/')) urls.push(url.pathname);
      } catch { /* not a URL */ }
    }
    if (urls.length) registration.active?.postMessage({ type: 'cache-assets', urls });
  });
  // Older iOS Safari rejects the `type`/`buffered` form outright; there the
  // renderer is simply cached by the fetch handler on the next visit instead.
  try {
    observer.observe({ type: 'resource', buffered: true });
  } catch {
    observer.disconnect();
  }
}

// The app is exactly as tall as what the operator can see — measured, not
// assumed from `100dvh`. See the module for the two devices that disagreed.
trackVisibleHeight();

// What the app never sees otherwise: a render loop that throws, a promise
// nobody awaited, a script that failed to load. On a desktop those are one
// keypress away in a console; on a phone they are invisible, and they are the
// failures most worth having in the log.
logEvent('ar', 'app started', { url: location.href });
