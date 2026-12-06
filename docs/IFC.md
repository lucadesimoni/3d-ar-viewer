# Opening IFC files

Steel detailing software (Tekla Structures, Advance Steel, SDS2) exports IFC.
The app opens an IFC file as an assembly it can guide in AR: pick **Open an
IFC file…** in the assembly picker at the top of the step guide. Or try the
sample steel frame, either from the same picker or with `?assembly=steel-frame`.

## What comes across

| In the IFC file | In the app |
|---|---|
| Each physical element: `IfcColumn`, `IfcBeam`, `IfcMember`, `IfcPlate`, `IfcMechanicalFastener`, and any other element with 3D geometry | A part, with the element's own triangles |
| `Tag` (the part mark), `Name`, `ObjectType` (the profile) | The part's name, "Column C1 (HEA200)", and its `sku` |
| `GlobalId` | `source: { system: "ifc", itemId }` |
| Placement and geometry, in the file's units, Z up | Metres, y up, the viewer's left-handed frame |
| Element assemblies (`IfcElementAssembly`, the shop's assembly marks) | One step each |
| Surface colours, where the file has them | The part's colour; steel grey otherwise |

Each part gets its own frame. For a column or a beam along a grid line, that
is the world's axes. For a diagonal brace, the frame follows the member, so
the box the app checks against fits it closely.

The assembly stands on the floor at the origin. Its lowest structural point is
at height 0 (anchor bolts below the base plates don't count), and it is
centred across the floor. A model placed kilometres from the origin in
georeferenced coordinates opens the same way.

## What has to be added by hand

An IFC model describes what is built, not how. So two things come out generic:

- **The order of work.** Steps are the model's element assemblies, in the
  order steel goes up: columns first, then beams, then bracing, then plates.
  Within that, lower before higher. Within a step, the main parts come before
  their bolts. A model without element assemblies is grouped by kind instead,
  at most six parts to a step. Each step requires the one before it.
- **Joints.** Parts have no connectors, so the app does not snap them or
  measure their fit. Step guidance, the camera's step check and aligning the
  overlay with the real object need none of that.

An imported assembly can be saved and edited like any other: it is ordinary
assembly JSON (see the README's assembly format), with each part's mesh as
`{ "type": "mesh", "positions": [...], "indices": [...] }`.

## Limits

- **At most 2,000 elements.** That is an assembly or a frame, not a building:
  export the part of the model being built. Each part has at most 200,000
  vertices.
- **IFC2x3 and IFC4.** Older and preview schemas are read best-effort by
  web-ifc.
- **Not in the Mendix widget.** Mendix passes the widget its assembly as JSON.
  Converting there is the host's job, and web-ifc would nearly double the
  widget's size.
- **STEP (ISO 10303-21 CAD, not IFC) is not read.** See the roadmap's asset
  pipeline.

## How it works

`src/import/ifc.ts` does the conversion. `src/import/ifcApi.ts` loads the
reader, [web-ifc](https://github.com/ThatOpen/engine_web-ifc) 0.0.80, only when
the first IFC file is opened:

- web-ifc's script, about 420 KB compressed, and its 1.7 MB geometry engine
  come from the app's own origin, like OpenCV and ONNX Runtime;
- it runs single-threaded, because the multi-threaded build needs
  cross-origin isolation, which the app's host does not set.

web-ifc is licensed under the **Mozilla Public License 2.0**. It covers only
web-ifc's own files: the app may stay under its own licence, provided
web-ifc's licence text ships with it and recipients are told where web-ifc's
source is. `THIRD_PARTY_NOTICES.txt` does both. web-ifc is used unmodified. The
build's licence check accepts MPL-2.0 only for a package that names its source
repository (`scripts/third-party-notices.mjs`).

## How it is tested

- `src/import/ifc.test.ts` reads the sample with web-ifc's Node build and
  checks:
  - the sizes and floor position of every part, against the dimensions the
    sample was written with;
  - the z mirror into the viewer's frame;
  - triangle winding, through each part's signed volume;
  - the diagonal brace's frame;
  - the order of the steps;
  - that the result round-trips through the assembly JSON import.
- `scripts/runtime-check.mjs` opens the sample in the built app and checks
  that every part is drawn, with web-ifc fetched from the app's own origin.
- The recognition benchmark (`npm run recognition:bench`) includes the sample.
  It is read through the same import, rendered, and lined up with its own
  pictures (see [RECOGNITION.md](./RECOGNITION.md)).

The sample, `public/samples/steel-frame.ifc`, is written by
`scripts/ifc/make-sample.mjs`, not downloaded, so it is ours to ship. It is a
portal frame in millimetres:

- two HEA200 columns, 3 m tall, on base plates with four M20 anchor bolts
  each;
- an IPE300 beam;
- two knee braces;
- four element assemblies (A1, A2, B1, K1).

It has **not been tried on a real Tekla, Advance Steel or SDS2 export.** Those
use more kinds of geometry than the sample: boolean cuts for holes and copes,
and faceted breps. web-ifc reads them, but how this import handles them is
unmeasured until a real file has been opened.
