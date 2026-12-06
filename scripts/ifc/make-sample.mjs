/**
 * Write the sample steel frame as IFC: `public/samples/steel-frame.ifc`.
 *
 *   node scripts/ifc/make-sample.mjs
 *
 * A small portal frame, drawn the way a steel detailing package (Tekla,
 * Advance Steel, SDS2) exports one: millimetres, Z up, profiles extruded along
 * each member, and parts grouped into element assemblies, each with its mark.
 *
 *   A1, A2  a column (HEA200, 3 m) on a base plate (400 × 400 × 20) with four
 *           M20 anchor bolts
 *   B1      the beam (IPE300, 4.2 m) across the column heads
 *   K1      two knee braces (80 × 80 solid) from the columns up to the beam
 *
 * Written here rather than downloaded, so the file is ours to ship, and its
 * every dimension is known to the tests that read it back
 * (`src/import/ifc.test.ts`).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = join(ROOT, 'public/samples/steel-frame.ifc');

const lines = [];
let next = 1;
const add = (entity) => { const id = next++; lines.push(`#${id}=${entity};`); return `#${id}`; };

/** A deterministic 22-character IFC GlobalId (IFC's base-64 alphabet). */
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$';
let guidSeed = 0x2f6a91c3;
const guid = () => {
  let s = '';
  for (let i = 0; i < 22; i++) {
    guidSeed = (guidSeed * 1103515245 + 12345) >>> 0;
    s += ALPHABET[(guidSeed >>> 8) % (i === 0 ? 4 : 64)];
  }
  return `'${s}'`;
};
const str = (s) => `'${s}'`;
const num = (v) => (Number.isInteger(v) ? `${v}.` : `${v}`);
const pt = (x, y, z) => add(`IFCCARTESIANPOINT((${num(x)},${num(y)},${num(z)}))`);
const dir = (x, y, z) => add(`IFCDIRECTION((${num(x)},${num(y)},${num(z)}))`);

// --- Project, units, context. ---------------------------------------------------
const owner = '$';
const units = add(`IFCUNITASSIGNMENT((${[
  add('IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.)'),
  add('IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.)'),
].join(',')}))`);
const world = add(`IFCAXIS2PLACEMENT3D(${pt(0, 0, 0)},$,$)`);
const context = add(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,${world},$)`);
const project = add(`IFCPROJECT(${guid()},${owner},'Sample steel frame',$,$,$,$,(${context}),${units})`);
const sitePlacement = add(`IFCLOCALPLACEMENT($,${add(`IFCAXIS2PLACEMENT3D(${pt(0, 0, 0)},$,$)`)})`);
const site = add(`IFCSITE(${guid()},${owner},'Site',$,$,${sitePlacement},$,$,.ELEMENT.,$,$,$,$,$)`);
const buildingPlacement = add(`IFCLOCALPLACEMENT(${sitePlacement},${add(`IFCAXIS2PLACEMENT3D(${pt(0, 0, 0)},$,$)`)})`);
const building = add(`IFCBUILDING(${guid()},${owner},'Workshop',$,$,${buildingPlacement},$,$,.ELEMENT.,$,$,$)`);
const storeyPlacement = add(`IFCLOCALPLACEMENT(${buildingPlacement},${add(`IFCAXIS2PLACEMENT3D(${pt(0, 0, 0)},$,$)`)})`);
const storey = add(`IFCBUILDINGSTOREY(${guid()},${owner},'Floor',$,$,${storeyPlacement},$,$,.ELEMENT.,0.)`);
add(`IFCRELAGGREGATES(${guid()},${owner},$,$,${project},(${site}))`);
add(`IFCRELAGGREGATES(${guid()},${owner},$,$,${site},(${building}))`);
add(`IFCRELAGGREGATES(${guid()},${owner},$,$,${building},(${storey}))`);

// --- Profiles. --------------------------------------------------------------------
const origin2d = () => add(`IFCAXIS2PLACEMENT2D(${add('IFCCARTESIANPOINT((0.,0.))')},$)`);
const HEA200 = add(`IFCISHAPEPROFILEDEF(.AREA.,'HEA200',${origin2d()},200.,190.,6.5,10.,18.,$,$)`);
const IPE300 = add(`IFCISHAPEPROFILEDEF(.AREA.,'IPE300',${origin2d()},150.,300.,7.1,10.7,15.,$,$)`);
const PLATE = add(`IFCRECTANGLEPROFILEDEF(.AREA.,'PL20',${origin2d()},400.,400.)`);
const BRACE = add(`IFCRECTANGLEPROFILEDEF(.AREA.,'SQ80',${origin2d()},80.,80.)`);
const BOLT = add(`IFCCIRCLEPROFILEDEF(.AREA.,'M20',${origin2d()},10.)`);

/**
 * A member: its profile extruded `length` mm along `axis` from `at`, with the
 * profile's x along `ref`. Placed relative to the storey, as exporters do.
 */
function body(profile, at, axis, ref, length) {
  const placement = add(`IFCLOCALPLACEMENT(${storeyPlacement},${add(`IFCAXIS2PLACEMENT3D(${pt(...at)},${dir(...axis)},${dir(...ref)})`)})`);
  const solid = add(`IFCEXTRUDEDAREASOLID(${profile},${add(`IFCAXIS2PLACEMENT3D(${pt(0, 0, 0)},$,$)`)},${dir(0, 0, 1)},${num(length)})`);
  const shape = add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${add(`IFCSHAPEREPRESENTATION(${context},'Body','SweptSolid',(${solid}))`)}))`);
  return { placement, shape };
}

const parts = [];
function element(kind, name, profileName, tag, profile, at, axis, ref, length) {
  const { placement, shape } = body(profile, at, axis, ref, length);
  const id = kind === 'IFCMECHANICALFASTENER'
    ? add(`${kind}(${guid()},${owner},${str(name)},$,${str(profileName)},${placement},${shape},${str(tag)},20.,${num(length)},.ANCHORBOLT.)`)
    : add(`${kind}(${guid()},${owner},${str(name)},$,${str(profileName)},${placement},${shape},${str(tag)},.NOTDEFINED.)`);
  parts.push(id);
  return id;
}

function assembly(mark, name, members) {
  const placement = add(`IFCLOCALPLACEMENT(${storeyPlacement},${add(`IFCAXIS2PLACEMENT3D(${pt(0, 0, 0)},$,$)`)})`);
  const id = add(`IFCELEMENTASSEMBLY(${guid()},${owner},${str(name)},$,$,${placement},$,${str(mark)},.FACTORY.,.NOTDEFINED.)`);
  add(`IFCRELAGGREGATES(${guid()},${owner},$,$,${id},(${members.join(',')}))`);
  return id;
}

const UP = [0, 0, 1]; const X = [1, 0, 0]; const Y = [0, 1, 0];
const assemblies = [];
for (const [i, x] of [[1, 0], [2, 4000]]) {
  const plate = element('IFCPLATE', 'Base plate', 'PL20*400', `P${i}`, PLATE, [x, 0, 0], UP, X, 20);
  const column = element('IFCCOLUMN', 'Column', 'HEA200', `C${i}`, HEA200, [x, 0, 20], UP, X, 3000);
  const bolts = [[-150, -150], [150, -150], [150, 150], [-150, 150]].map(([dx, dy], b) =>
    element('IFCMECHANICALFASTENER', 'Anchor bolt', 'M20', `M${i}.${b + 1}`, BOLT, [x + dx, dy, -20], UP, X, 80));
  assemblies.push(assembly(`A${i}`, 'Column', [column, plate, ...bolts]));
}
// The beam on the column heads, its web vertical: profile x along Y, profile y (depth) up.
const beam = element('IFCBEAM', 'Beam', 'IPE300', 'B1', IPE300, [-100, 0, 3020 + 150], X, Y, 4200);
assemblies.push(assembly('B1', 'Beam', [beam]));
// Knee braces: from 600 mm below the column head to 700 mm along the beam.
const braces = [[100, 1], [3900, -1]].map(([x, s], i) => {
  const from = [x, 0, 2420]; const to = [x + s * 700, 0, 3020];
  const d = to.map((v, k) => v - from[k]); const len = Math.hypot(...d);
  return element('IFCMEMBER', 'Knee brace', 'SQ80', `K${i + 1}`, BRACE, from, d.map((v) => v / len), Y, Math.round(len));
});
assemblies.push(assembly('K1', 'Knee braces', braces));
add(`IFCRELCONTAINEDINSPATIALSTRUCTURE(${guid()},${owner},$,$,(${assemblies.join(',')}),${storey})`);

const header = [
  'ISO-10303-21;',
  'HEADER;',
  "FILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1');",
  "FILE_NAME('steel-frame.ifc','2026-01-01T00:00:00',('Spatial AR Viewer'),('Outthinkx'),'make-sample.mjs','scripts/ifc/make-sample.mjs','');",
  "FILE_SCHEMA(('IFC4'));",
  'ENDSEC;',
  'DATA;',
];
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, `${[...header, ...lines, 'ENDSEC;', 'END-ISO-10303-21;'].join('\n')}\n`);
console.log(`${OUT}: ${parts.length} parts in ${assemblies.length} assemblies`);
