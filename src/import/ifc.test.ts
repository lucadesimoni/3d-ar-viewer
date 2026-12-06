import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { IfcAPI } from 'web-ifc';
import { Quaternion, Vector3 } from 'three';
import { assemblyFromIfc, IfcImportError } from './ifc';
import { parseAssembly } from '../engine/assemblyImport';
import { meshHalfExtents } from '../engine/collision';
import { validateGraph } from '../engine/sequencer';
import { edgeModel } from '../perception/register';
import type { AssemblyDef, PartDef } from '../engine/types';

/**
 * The sample steel frame (`scripts/ifc/make-sample.mjs`), read back through
 * web-ifc: every dimension below is one that script wrote, in millimetres,
 * Z up; the viewer has metres, y up, left-handed.
 */
const SAMPLE = readFileSync(join(__dirname, '../../public/samples/steel-frame.ifc'));
let api: IfcAPI;
let frame: AssemblyDef;
const part = (tag: string): PartDef => frame.parts.find((p) => p.sku === tag)!;
const size = (p: PartDef) => meshHalfExtents(p.mesh).multiplyScalar(2);

beforeAll(async () => {
  api = new IfcAPI();
  await api.Init();
  frame = assemblyFromIfc(api, new Uint8Array(SAMPLE), { fileName: 'steel-frame.ifc' });
}, 30_000);

describe('an IFC steel frame as an assembly', () => {
  it('has every physical element as a part, named by its mark and profile', () => {
    expect(frame.parts).toHaveLength(15);
    expect(frame.name).toBe('Sample steel frame');
    expect(part('C1').name).toBe('Column C1 (HEA200)');
    expect(part('B1').name).toBe('Beam B1 (IPE300)');
    expect(part('C1').source?.system).toBe('ifc');
    expect(new Set(frame.parts.map((p) => p.id)).size).toBe(15);
  });

  it('keeps the sizes it was drawn with, in metres', () => {
    const column = size(part('C1'));
    expect(column.y).toBeCloseTo(3.0, 3);
    expect(Math.max(column.x, column.z)).toBeCloseTo(0.2, 3);
    const beam = size(part('B1'));
    expect(Math.max(beam.x, beam.y, beam.z)).toBeCloseTo(4.2, 3);
    const plate = size(part('P1'));
    expect(plate.y).toBeCloseTo(0.02, 4);
  });

  it('stands on the floor, centred, with z mirrored into the viewer\'s frame', () => {
    // Base plates at floor level; the anchor bolts go 20 mm into the slab.
    expect(part('P1').targetPose.position[1]).toBeCloseTo(0.01, 4);
    expect(part('C1').targetPose.position[1]).toBeCloseTo(1.52, 4);
    expect(part('B1').targetPose.position[1]).toBeCloseTo(3.17, 4);
    // Columns at x = 0 and 4 m in the file: either side of the middle.
    expect(part('C1').targetPose.position[0]).toBeCloseTo(-2, 3);
    expect(part('C2').targetPose.position[0]).toBeCloseTo(2, 3);
    // The bolt at file y = -150 mm is at viewer z = -0.15 (no mirror would put it at +0.15).
    expect(part('M1.1').targetPose.position[2]).toBeCloseTo(-0.15, 3);
  });

  it('gives a diagonal brace a frame along it, so its box is tight', () => {
    const brace = part('K1');
    const length = Math.hypot(700, 600) / 1000;
    expect(size(brace).x).toBeCloseTo(length, 2);
    expect(size(brace).y).toBeCloseTo(0.08, 3);
    // Its long axis points up the diagonal.
    const along = new Vector3(1, 0, 0).applyQuaternion(new Quaternion(...brace.targetPose.rotation));
    expect(Math.abs(along.y)).toBeCloseTo(600 / 1000 / length, 2);
  });

  it('winds every triangle outward', () => {
    // A closed solid wound outward has a positive signed volume.
    for (const p of frame.parts) {
      if (p.mesh.type !== 'mesh') throw new Error('expected triangles');
      const { positions: v, indices: f } = p.mesh;
      let vol = 0;
      for (let t = 0; t < f.length; t += 3) {
        const [a, b, c] = [f[t], f[t + 1], f[t + 2]].map((i) => new Vector3(v[3 * i], v[3 * i + 1], v[3 * i + 2]));
        vol += a.dot(b.clone().cross(c)) / 6;
      }
      expect(vol, p.id).toBeGreaterThan(0);
    }
  });

  it('makes one step per element assembly, columns first, then the beam, then the braces', () => {
    expect(frame.steps.map((s) => s.title)).toEqual(['Column A1', 'Column A2', 'Beam B1', 'Knee braces K1']);
    // The column before its bolts.
    expect(frame.steps[0].partIds[0]).toBe(part('C1').id);
    expect(frame.steps[0].instruction).toMatch(/2 parts and 4 fixings/);
    expect(validateGraph(frame)).toEqual([]);
  });

  it('round-trips through the assembly importer, as the embed API and Mendix send it', () => {
    const again = parseAssembly(JSON.parse(JSON.stringify(frame)));
    expect(again.parts).toHaveLength(15);
    expect(again.parts[0].mesh.type).toBe('mesh');
  });

  it('gives registration the members\' edges', () => {
    const model = edgeModel(frame);
    expect(model.boxes).toHaveLength(15);
    expect(model.samples.length).toBeGreaterThan(200);
  });

  it('says what is wrong with a file that is not IFC', () => {
    expect(() => assemblyFromIfc(api, new TextEncoder().encode('not an ifc file'))).toThrow(IfcImportError);
  });
});
