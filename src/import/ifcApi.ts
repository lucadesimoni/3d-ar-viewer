import type { IfcAPI } from 'web-ifc';
import type { AssemblyDef } from '../engine/types';
import { RUNTIME_URLS } from '../vision/runtimeUrls';
import type { IfcImportOptions } from './ifc';

/**
 * Opening IFC files in the browser. web-ifc (MPL-2.0) and its 1.7 MB geometry
 * engine load only when the first file is opened, from the app's own origin
 * (`runtimeUrls.ts`), and single-threaded: the multi-threaded build needs
 * cross-origin isolation, which the app's host does not set.
 */
/** False in the Mendix widget build, which swaps this module for `ifcApi.widget.ts`. */
export const IFC_SUPPORTED = true;

let started: Promise<IfcAPI> | undefined;

export function ifcApi(): Promise<IfcAPI> {
  started ??= (async () => {
    const { IfcAPI } = await import('web-ifc');
    const api = new IfcAPI();
    await api.Init((path) => (path.endsWith('.wasm') ? RUNTIME_URLS.ifcWasm : path), true);
    return api;
  })().catch((error: unknown) => {
    started = undefined; // a failed start can be retried
    throw error;
  });
  return started;
}

/** An IFC file's bytes as an assembly; see `ifc.ts` for what is and is not carried over. */
export async function loadIfc(bytes: Uint8Array, opts: IfcImportOptions = {}): Promise<AssemblyDef> {
  const [{ assemblyFromIfc }, api] = await Promise.all([import('./ifc'), ifcApi()]);
  return assemblyFromIfc(api, bytes, opts);
}

/** IFC samples served with the app, opened through the same import as a file of your own. */
export const IFC_SAMPLES = [
  { id: 'steel-frame', name: 'Steel frame (IFC sample)', file: 'samples/steel-frame.ifc' },
] as const;

export async function loadIfcSample(id: string): Promise<AssemblyDef | undefined> {
  const sample = IFC_SAMPLES.find((s) => s.id === id);
  if (!sample) return undefined;
  const response = await fetch(`${import.meta.env.BASE_URL}${sample.file}`);
  if (!response.ok) throw new Error(`The sample ${sample.name} could not be fetched (${response.status}).`);
  return loadIfc(new Uint8Array(await response.arrayBuffer()), { id: sample.id, fileName: sample.file.split('/').pop() });
}
