import type { AssemblyDef } from '../engine/types';
import type { IfcImportOptions } from './ifc';

/**
 * The Mendix widget's stand-in for `ifcApi.ts`: no IFC import. Mendix hands
 * the widget its assembly as JSON (an IFC model converted elsewhere arrives
 * that way too), and web-ifc would nearly double the widget's size.
 */
export const IFC_SUPPORTED = false;
export const IFC_SAMPLES: readonly { id: string; name: string; file: string }[] = [];

export async function loadIfc(_bytes: Uint8Array, _opts: IfcImportOptions = {}): Promise<AssemblyDef> {
  throw new Error('Opening IFC files is not available in the Mendix widget.');
}

export async function loadIfcSample(_id: string): Promise<AssemblyDef | undefined> {
  return undefined;
}
