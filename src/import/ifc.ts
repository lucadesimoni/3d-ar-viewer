import { Matrix4, Quaternion, Vector3 } from 'three';
import type { IfcAPI } from 'web-ifc';
import type { AssemblyDef, MaterialSpec, PartDef, StepDef } from '../engine/types';

/**
 * An IFC model (what Tekla, Advance Steel and SDS2 export) as an assembly the
 * app can guide: every physical element a part, with its own triangles, and
 * the steps drawn from the model's element assemblies.
 *
 * The geometry engine is web-ifc, handed in already started (`ifcApi.ts`
 * loads it in the browser; the tests use its Node build). It returns each
 * element's triangles in metres, y up, right-handed; the viewer's frame is
 * left-handed, so z is mirrored and every triangle turned round.
 *
 * What an IFC model does not carry, and so the import cannot either:
 *  - an order of work. Steps are the model's element assemblies (a column
 *    with its base plate and bolts, a beam), ordered as steel goes up:
 *    columns first, then beams, then bracing, then plates; within that, low
 *    before high. Without element assemblies, the parts are grouped by kind.
 *  - joints to snap to. Parts have no connectors; guidance and the camera
 *    checks need none.
 */

export interface IfcImportOptions {
  /** The assembly's id; defaults to one made from the file name or project name. */
  id?: string;
  /** Shown as the assembly's name when the file's project has none. */
  fileName?: string;
}

export class IfcImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IfcImportError';
  }
}

/** Element kinds that are not things to fit: holes, rooms, the site, drawings. */
const NOT_PARTS = new Set([
  'IFCOPENINGELEMENT', 'IFCOPENINGSTANDARDCASE', 'IFCVOIDINGFEATURE', 'IFCSPACE', 'IFCSITE', 'IFCBUILDING',
  'IFCBUILDINGSTOREY', 'IFCANNOTATION', 'IFCGRID', 'IFCVIRTUALELEMENT', 'IFCELEMENTASSEMBLY',
]);
/** Fixings: not where the floor is, and fitted last within their assembly. */
const FIXINGS = new Set(['IFCMECHANICALFASTENER', 'IFCFASTENER', 'IFCDISCRETEACCESSORY']);
/** The order steel goes up in: the kind of an assembly's largest part decides its place. */
const ERECTION_ORDER = ['IFCCOLUMN', 'IFCBEAM', 'IFCMEMBER', 'IFCPLATE'];
const KIND_LABEL: Record<string, string> = {
  IFCCOLUMN: 'Column', IFCBEAM: 'Beam', IFCMEMBER: 'Member', IFCPLATE: 'Plate',
  IFCMECHANICALFASTENER: 'Bolt', IFCFASTENER: 'Fastener', IFCDISCRETEACCESSORY: 'Accessory',
};
/** Without element assemblies, parts are grouped by kind in steps of at most this many. */
const STEP_SIZE = 6;
/** More elements than this, and the model is a building, not an assembly to guide. */
export const MAX_IFC_PARTS = 2000;

const STEEL: MaterialSpec = { color: '#8d97a3', metalness: 0.6, roughness: 0.45 };

interface Element {
  expressId: number;
  kind: string;
  name: string;
  tag?: string;
  profile?: string;
  globalId?: string;
  /** World triangles in the viewer's frame: positions xyz, indices wound outward. */
  positions: number[];
  indices: number[];
  color?: string;
}

const value = (attr: unknown): string | undefined => {
  const v = (attr as { value?: unknown } | null | undefined)?.value;
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};

const hex = (c: { x: number; y: number; z: number }) =>
  `#${[c.x, c.y, c.z].map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('')}`;

/** Every element with geometry, its triangles moved into the viewer's world frame. */
function readElements(api: IfcAPI, model: number): Element[] {
  const elements = new Map<number, Element>();
  api.StreamAllMeshes(model, (flat) => {
    const kind = api.GetNameFromTypeCode(api.GetLineType(model, flat.expressID)).toUpperCase();
    if (NOT_PARTS.has(kind)) return;
    let el = elements.get(flat.expressID);
    if (!el) {
      const line = api.GetLine(model, flat.expressID);
      el = {
        expressId: flat.expressID, kind, name: value(line?.Name) ?? KIND_LABEL[kind] ?? 'Part',
        tag: value(line?.Tag), profile: value(line?.ObjectType), globalId: value(line?.GlobalId),
        positions: [], indices: [],
      };
      elements.set(flat.expressID, el);
    }
    for (let g = 0; g < flat.geometries.size(); g++) {
      const placed = flat.geometries.get(g);
      if (placed.geomType !== undefined && placed.geomType !== 0) continue; // lines and points: no body
      const geometry = api.GetGeometry(model, placed.geometryExpressID);
      const verts = api.GetVertexArray(geometry.GetVertexData(), geometry.GetVertexDataSize());
      const idx = api.GetIndexArray(geometry.GetIndexData(), geometry.GetIndexDataSize());
      const t = placed.flatTransformation;
      const base = el.positions.length / 3;
      for (let i = 0; i + 5 < verts.length; i += 6) {
        const x = verts[i]; const y = verts[i + 1]; const z = verts[i + 2];
        // Right-handed y-up to the viewer's left-handed y-up: mirror z.
        el.positions.push(
          t[0] * x + t[4] * y + t[8] * z + t[12],
          t[1] * x + t[5] * y + t[9] * z + t[13],
          -(t[2] * x + t[6] * y + t[10] * z + t[14]),
        );
      }
      // The mirror turns every triangle inside out: turn it back.
      for (let i = 0; i + 2 < idx.length; i += 3) el.indices.push(base + idx[i], base + idx[i + 2], base + idx[i + 1]);
      if (placed.hasColor !== false && !el.color) el.color = hex(placed.color);
      geometry.delete();
    }
  });
  return [...elements.values()].filter((e) => e.indices.length >= 3);
}

/** The model's element assemblies: each top-level one, with the elements under it at any depth. */
function readAssemblies(api: IfcAPI, model: number): { id: number; mark?: string; name?: string; members: number[] }[] {
  const children = new Map<number, number[]>();
  const rels = api.GetLineIDsWithType(model, api.GetTypeCodeFromName('IFCRELAGGREGATES'));
  for (let i = 0; i < rels.size(); i++) {
    const rel = api.GetLine(model, rels.get(i));
    const parent = rel?.RelatingObject?.value;
    if (typeof parent !== 'number') continue;
    const list = children.get(parent) ?? [];
    for (const o of rel.RelatedObjects ?? []) if (typeof o?.value === 'number') list.push(o.value);
    children.set(parent, list);
  }
  const assemblyCode = api.GetTypeCodeFromName('IFCELEMENTASSEMBLY');
  const ids = api.GetLineIDsWithType(model, assemblyCode);
  const all: number[] = [];
  for (let i = 0; i < ids.size(); i++) all.push(ids.get(i));
  const nested = new Set(all.flatMap((a) => (children.get(a) ?? []).filter((c) => all.includes(c))));
  const under = (id: number, seen = new Set<number>()): number[] => {
    if (seen.has(id)) return [];
    seen.add(id);
    return (children.get(id) ?? []).flatMap((c) => [c, ...under(c, seen)]);
  };
  return all.filter((a) => !nested.has(a)).map((a) => {
    const line = api.GetLine(model, a);
    return { id: a, mark: value(line?.Tag), name: value(line?.Name), members: under(a) };
  });
}

/** Eigenvectors of a symmetric 3×3 matrix (Jacobi), largest eigenvalue first. */
function principalAxes(c: number[][]): Vector3[] {
  const a = c.map((r) => [...r]);
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 32; sweep++) {
    let off = 0;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) off += a[p][q] * a[p][q];
    if (off < 1e-20) break;
    for (let p = 0; p < 3; p++) {
      for (let q = p + 1; q < 3; q++) {
        if (Math.abs(a[p][q]) < 1e-15) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const cs = 1 / Math.sqrt(t * t + 1); const sn = t * cs;
        for (let k = 0; k < 3; k++) {
          const akp = a[k][p]; const akq = a[k][q];
          a[k][p] = cs * akp - sn * akq; a[k][q] = sn * akp + cs * akq;
        }
        for (let k = 0; k < 3; k++) {
          const apk = a[p][k]; const aqk = a[q][k];
          a[p][k] = cs * apk - sn * aqk; a[q][k] = sn * apk + cs * aqk;
        }
        for (let k = 0; k < 3; k++) {
          const vkp = v[k][p]; const vkq = v[k][q];
          v[k][p] = cs * vkp - sn * vkq; v[k][q] = sn * vkp + cs * vkq;
        }
      }
    }
  }
  return [0, 1, 2].map((i) => ({ i, e: a[i][i] })).sort((x, y) => y.e - x.e)
    .map(({ i }) => new Vector3(v[0][i], v[1][i], v[2][i]).normalize());
}

/** The second and third axes turned by `t` about the first. */
function turned(axes: Vector3[], t: number): [Vector3, Vector3] {
  const c = Math.cos(t); const s = Math.sin(t);
  return [
    axes[1].clone().multiplyScalar(c).addScaledVector(axes[2], s),
    axes[2].clone().multiplyScalar(c).addScaledVector(axes[1], -s),
  ];
}

/** The box round some positions, measured along the given axes. */
function boxAlong(positions: number[], axes: Vector3[]): { lo: number[]; hi: number[] } {
  const lo = [Infinity, Infinity, Infinity]; const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 2 < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const d = axes[k].x * positions[i] + axes[k].y * positions[i + 1] + axes[k].z * positions[i + 2];
      lo[k] = Math.min(lo[k], d); hi[k] = Math.max(hi[k], d);
    }
  }
  return { lo, hi };
}
const volume = (b: { lo: number[]; hi: number[] }) =>
  Math.max(1e-12, (b.hi[0] - b.lo[0]) * (b.hi[1] - b.lo[1]) * (b.hi[2] - b.lo[2]));

/**
 * The part's own frame: the world's axes when they already fit it snugly (a
 * column, a beam along a grid line), otherwise its principal axes (a
 * diagonal brace), so its box, the one the app's checks ask about, is tight.
 */
function partFrame(positions: number[]): Vector3[] {
  const world = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)];
  const n = positions.length / 3;
  const mean = [0, 0, 0];
  for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; k++) mean[k] += positions[i + k] / n;
  const c = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < positions.length; i += 3) {
    for (let r = 0; r < 3; r++) for (let s = 0; s < 3; s++) c[r][s] += (positions[i + r] - mean[r]) * (positions[i + s] - mean[s]);
  }
  const axes = principalAxes(c);
  // A proper rotation, not a reflection.
  if (axes[0].clone().cross(axes[1]).dot(axes[2]) < 0) axes[2].negate();
  // Across the long axis, a square or round section has no preferred
  // direction, so the other two are turned to wherever the box is smallest.
  const area = (t: number) => {
    const [u, w] = turned(axes, t);
    const b = boxAlong(positions, [u, w, u]);
    return (b.hi[0] - b.lo[0]) * (b.hi[1] - b.lo[1]);
  };
  let best = 0;
  for (let deg = 1; deg < 90; deg++) if (area((deg * Math.PI) / 180) < area(best) - 1e-12) best = (deg * Math.PI) / 180;
  for (let step = Math.PI / 360; step > 1e-5; step /= 2) {
    for (const t of [best - step, best + step]) if (area(t) < area(best) - 1e-12) best = t;
  }
  const [u, w] = turned(axes, best);
  const fitted = [axes[0], u, w];
  return volume(boxAlong(positions, fitted)) < 0.9 * volume(boxAlong(positions, world)) ? fitted : world;
}

function toPart(el: Element, id: string): PartDef {
  const axes = partFrame(el.positions);
  const box = boxAlong(el.positions, axes);
  const mid = [0, 1, 2].map((k) => (box.lo[k] + box.hi[k]) / 2);
  const centre = axes[0].clone().multiplyScalar(mid[0]).addScaledVector(axes[1], mid[1]).addScaledVector(axes[2], mid[2]);
  const local: number[] = new Array(el.positions.length);
  for (let i = 0; i + 2 < el.positions.length; i += 3) {
    const x = el.positions[i] - centre.x; const y = el.positions[i + 1] - centre.y; const z = el.positions[i + 2] - centre.z;
    for (let k = 0; k < 3; k++) local[i + k] = Math.round((axes[k].x * x + axes[k].y * y + axes[k].z * z) * 1e6) / 1e6;
  }
  const q = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(axes[0], axes[1], axes[2]));
  const round = (v: number) => Math.round(v * 1e6) / 1e6;
  const label = el.tag ? `${el.name} ${el.tag}` : el.name;
  return {
    id,
    name: el.profile && el.profile !== el.name ? `${label} (${el.profile})` : label,
    ...(el.tag ? { sku: el.tag } : {}),
    ...(el.globalId ? { source: { system: 'ifc', itemId: el.globalId } } : {}),
    mesh: { type: 'mesh', positions: local, indices: el.indices },
    material: el.color ? { ...STEEL, color: el.color } : STEEL,
    targetPose: { position: [round(centre.x), round(centre.y), round(centre.z)], rotation: [q.x, q.y, q.z, q.w] },
    connectors: [],
  };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'model';

/** The steps: one per element assembly, in erection order; or by kind, without assemblies. */
function stepsFor(
  elements: Element[], partIds: Map<number, string>,
  assemblies: { id: number; mark?: string; name?: string; members: number[] }[],
): StepDef[] {
  const byId = new Map(elements.map((e) => [e.expressId, e]));
  const groups: { title: string; members: Element[] }[] = [];
  const grouped = new Set<number>();
  for (const a of assemblies) {
    const members = a.members.map((m) => byId.get(m)).filter((e): e is Element => Boolean(e) && !grouped.has(e!.expressId));
    if (!members.length) continue;
    members.forEach((m) => grouped.add(m.expressId));
    groups.push({ title: [a.name ?? 'Assembly', a.mark].filter(Boolean).join(' '), members });
  }
  const rest = elements.filter((e) => !grouped.has(e.expressId));
  const byKind = new Map<string, Element[]>();
  for (const e of rest) byKind.set(e.kind, [...(byKind.get(e.kind) ?? []), e]);
  for (const [kind, list] of byKind) {
    list.sort((a, b) => minY(a) - minY(b) || minX(a) - minX(b));
    for (let i = 0; i < list.length; i += STEP_SIZE) {
      const chunk = list.slice(i, i + STEP_SIZE);
      const label = KIND_LABEL[kind] ?? kind.replace(/^IFC/, '').toLowerCase();
      groups.push({ title: list.length > STEP_SIZE ? `${label}s ${i + 1}–${i + chunk.length}` : `${label}${chunk.length > 1 ? 's' : ''}`, members: chunk });
    }
  }
  const rank = (g: { members: Element[] }) => {
    const main = g.members.reduce((m, e) => (bulk(e) > bulk(m) ? e : m), g.members[0]);
    const r = ERECTION_ORDER.indexOf(main.kind);
    return FIXINGS.has(main.kind) ? ERECTION_ORDER.length + 1 : r < 0 ? ERECTION_ORDER.length : r;
  };
  groups.sort((a, b) => rank(a) - rank(b)
    || Math.min(...a.members.map(minY)) - Math.min(...b.members.map(minY))
    || Math.min(...a.members.map(minX)) - Math.min(...b.members.map(minX)));
  return groups.map((g, i) => {
    // Within a step: the main parts, then what fixes them.
    const ordered = [...g.members].sort((a, b) => Number(FIXINGS.has(a.kind)) - Number(FIXINGS.has(b.kind)));
    const fixings = ordered.filter((e) => FIXINGS.has(e.kind)).length;
    const main = ordered.length - fixings;
    return {
      id: `step-${i + 1}`,
      title: g.title,
      instruction: `Fit ${main} part${main === 1 ? '' : 's'}${fixings ? ` and ${fixings} fixing${fixings === 1 ? '' : 's'}` : ''}: ${
        ordered.filter((e) => !FIXINGS.has(e.kind)).map((e) => e.tag ?? e.name).join(', ')}.`,
      partIds: ordered.map((e) => partIds.get(e.expressId)!),
      requires: i > 0 ? [`step-${i}`] : [],
      mates: [],
    };
  });
}
const minY = (e: Element) => { let m = Infinity; for (let i = 1; i < e.positions.length; i += 3) m = Math.min(m, e.positions[i]); return m; };
const minX = (e: Element) => { let m = Infinity; for (let i = 0; i < e.positions.length; i += 3) m = Math.min(m, e.positions[i]); return m; };
const bulk = (e: Element) => volume(boxAlong(e.positions, [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)]));

/**
 * Read an IFC file into an assembly. The assembly stands on the floor at the
 * origin: its lowest structural point (not the anchor bolts below the base
 * plates) at height 0, centred across the floor.
 */
export function assemblyFromIfc(api: IfcAPI, bytes: Uint8Array, opts: IfcImportOptions = {}): AssemblyDef {
  let model: number;
  try {
    model = api.OpenModel(bytes, { COORDINATE_TO_ORIGIN: true });
  } catch (error) {
    throw new IfcImportError(`This file could not be read as IFC: ${String(error)}`);
  }
  if (model < 0) throw new IfcImportError('This file could not be read as IFC.');
  try {
    const elements = readElements(api, model);
    if (elements.length === 0) throw new IfcImportError('The IFC file has no elements with 3D geometry.');
    if (elements.length > MAX_IFC_PARTS) {
      throw new IfcImportError(`The IFC file has ${elements.length} elements; at most ${MAX_IFC_PARTS} can be guided as one assembly. Export the assembly you are building, not the whole building.`);
    }
    // Stand it on the floor, centred.
    const structural = elements.filter((e) => !FIXINGS.has(e.kind));
    const floor = Math.min(...(structural.length ? structural : elements).map(minY));
    const lo = [Infinity, Infinity]; const hi = [-Infinity, -Infinity];
    for (const e of elements) {
      for (let i = 0; i + 2 < e.positions.length; i += 3) {
        lo[0] = Math.min(lo[0], e.positions[i]); hi[0] = Math.max(hi[0], e.positions[i]);
        lo[1] = Math.min(lo[1], e.positions[i + 2]); hi[1] = Math.max(hi[1], e.positions[i + 2]);
      }
    }
    const shift = [-(lo[0] + hi[0]) / 2, -floor, -(lo[1] + hi[1]) / 2];
    for (const e of elements) for (let i = 0; i + 2 < e.positions.length; i += 3) for (let k = 0; k < 3; k++) e.positions[i + k] += shift[k];

    const used = new Set<string>();
    const partIds = new Map<number, string>();
    for (const e of elements) {
      let id = slug(e.tag ?? `${e.kind.replace(/^IFC/, '')}-${e.expressId}`);
      if (used.has(id)) id = `${id}-${e.expressId}`;
      used.add(id);
      partIds.set(e.expressId, id);
    }
    const parts = elements.map((e) => toPart(e, partIds.get(e.expressId)!));
    const steps = stepsFor(elements, partIds, readAssemblies(api, model));

    const projects = api.GetLineIDsWithType(model, api.GetTypeCodeFromName('IFCPROJECT'));
    const project = projects.size() ? api.GetLine(model, projects.get(0)) : undefined;
    const name = value(project?.Name) ?? opts.fileName?.replace(/\.ifc$/i, '') ?? 'IFC model';
    return {
      id: opts.id ?? `ifc-${slug(opts.fileName?.replace(/\.ifc$/i, '') ?? name)}`,
      name,
      revision: '1',
      ...(value(project?.GlobalId) ? { source: { system: 'ifc', itemId: value(project?.GlobalId)! } } : {}),
      defaultTolerance: { positionMm: 2, angleDeg: 1 },
      parts,
      steps,
      background: [],
    };
  } finally {
    api.CloseModel(model);
  }
}
