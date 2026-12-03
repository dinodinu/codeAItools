# ADL Airport Layout Editor — Design Documentation

## 1. Purpose

A web app to visualize and interactively edit Airport Description Language
(`.adl`) files — XML documents describing an airport's surface layout
(taxiways, runways, stands, intersections, stop bars, routing points,
transitions, protected areas, etc.). The target file
(`Airportdescription_ADL.adl`, Dubai International Airport) is large:
~76,000 lines and ~60,000 `<point>` elements, so the design is driven as much
by performance and data-fidelity concerns as by editing UX.

Goals:
- Render every geometric element in the file on an interactive 2D map.
- Allow an operator to reposition, add, and remove geometry without hand
  editing XML.
- Never corrupt or silently drop data that the app doesn't specifically
  understand (unknown attributes/children must round-trip untouched).
- Keep the app a small, dependency-light Node/vanilla-JS project — no
  frontend framework, no database.

## 2. High-level architecture

```mermaid
flowchart LR
  subgraph Browser
    A[index.html] --> B[app.js]
    B -- fetch/POST --> S
    B --> C[Canvas 2D renderer]
  end
  subgraph Server [Node / Express]
    S[server.js]
    S -- fast-xml-parser --> P[XML to JSON tree]
    S -- fast-xml-parser --> Bld[JSON tree to XML]
  end
  F[(.adl file on disk)] <--> S
```

- **`server.js`** (Express): stateless HTTP API. Reads the `.adl` file,
  parses it to a JSON tree with `fast-xml-parser`, and returns it whole to
  the browser. On save, receives the (possibly mutated) JSON tree back,
  serializes it to XML, writes a timestamped backup, then overwrites the
  target file.
- **`public/app.js`**: single-file client app. Owns the in-memory JSON tree,
  derives a flat "shapes" model from it for rendering/editing, and draws
  everything on an HTML5 `<canvas>` (chosen over SVG/DOM-per-point because
  ~60k interactive elements would make the DOM unusably slow).
- **No database, no build step** — plain `<script>` tag, ES modules on the
  server side only (`"type": "module"` in `package.json`).

## 3. Data model

### 3.1 Why a generic tree instead of a typed schema

The ADL schema has ~30 distinct element types (`taxiway`, `runway`, `stand`,
`intersection`, `stopBar`, `routingPoint`, `pushbackRoutingPoint`,
`transition`, `coreArea`, `exitArea`, `arrivalArea`, `departureArea`,
`localizerSafetyArea`, `responsibilityArea`, `logicalRunway`, ...). Modeling
each one explicitly would be a large, brittle effort and risks losing data
the app doesn't know about. Instead the app parses the file into a **fully
generic JSON tree** and only interprets the small set of primitives that
actually carry coordinates:

| XML shape                                   | Meaning                          |
|----------------------------------------------|-----------------------------------|
| `<polyline><point .../>...</polyline>`        | Open path (centerlines)          |
| `<polygon><point .../>...</polygon>`          | Closed path (areas, stand outlines) |
| `<line fromX= fromY= toX= toY= />`            | Two-point segment (stop bars)    |
| a lone `<point x= y= />` under any element    | Marker (routing points, references) |

Everything else (attributes, scalar child elements like
`<isVirtual>false</isVirtual>`, reference lists like
`<stopBarReference>...</stopBarReference>`) passes through untouched because
the whole subtree is retained in memory and re-serialized as-is.

### 3.2 Parsing rules (`server.js`)

`fast-xml-parser` is configured with:
- `attributeNamePrefix: '@_'` — attributes become `@_id`, `@_x`, etc.
- `isArray: (tag, path, leaf, isAttribute) => !isAttribute` — **every
  element** (not attributes) is forced into an array, even if there's only
  one. This is the key trick that makes the tree shape *uniform*: code never
  has to branch on "is this a single object or an array?" — it's always an
  array. Without this, `fast-xml-parser` would produce a bare object for a
  singleton child and an array for a repeated one, and any XML edit that
  changes a count from 1 → 2 (or vice versa) would silently break
  serialization.
- `ignoreDeclaration: true` — the `<?xml ...?>` prolog and `<!DOCTYPE adl>`
  are dropped on parse and re-added literally as a fixed string on save
  (`fast-xml-parser`'s builder doesn't reliably round-trip the DOCTYPE).

Leaf text elements (`<isVirtual>false</isVirtual>`) parse to a plain string
inside the forced array (`isVirtual: ["false"]`), which the client's
`summarizeRaw()` uses to render human-readable object info.

### 3.3 Shape extraction (`app.js: extractShapes`)

On load, the client recursively walks the JSON tree once and flattens it
into a `shapes: []` array. Each shape is:

```js
{
  id,               // synthetic sequential id
  kind,             // 'open' | 'closed' | 'segment' | 'marker'
  category,         // nearest meaningful ancestor tag, e.g. 'taxiway', 'stopBar'
  label,            // that ancestor's @_id, for display
  points,           // [{x, y}] — see "point proxies" below
  rawPointArray,    // the actual XML point array (for insert/remove vertex)
  categoryFrame,    // { tag, id, parentArray, obj } — see below
  raw               // the raw XML node this shape was derived from
}
```

`categoryFrame` is what makes "delete this whole element" and "show object
info" possible: while walking, whenever the current tag is in
`CATEGORY_TAGS` (the ~17 tags meaningful enough to select/delete as a unit —
`taxiway`, `stand`, `intersection`, `stopBar`, `routingPoint`, area types,
etc.), the walker records `{ tag, id, parentArray, obj }`, where
`parentArray` is the literal JS array the element lives in (e.g.
`airport.taxiway`) and `obj` is the element itself. A shape's
`categoryFrame` is simply the *innermost* such ancestor, so:
- deleting an `arrivalArea` shape (nested inside `runway > logicalRunway`)
  only removes that one `arrivalArea`, not the whole runway;
- deleting a `stand`'s polygon deletes the whole `<stand>` (centerline +
  polygon + reference position together), since `stand` itself is the
  category tag and nothing more specific exists underneath.

This is a deliberate trade-off: granularity of delete/select is only as
fine as the nearest `CATEGORY_TAGS` ancestor. A `referencePosition` marker
that's a direct, non-tagged child of `stand` will delete the *entire stand*
if removed — the UI mitigates this with an explicit confirmation dialog
naming the element and stating "and all of its geometry" before deleting.

### 3.4 Point proxies — editing without a "path" system

Rather than tracking JSON-path strings to mutate the tree, each point in a
shape is wrapped in a small object with `x`/`y` **getters and setters** that
read/write the underlying raw XML node's attributes directly:

```js
function makePointProxy(raw) {
  return {
    raw,
    get x() { return parseFloat(raw['@_x']); },
    set x(v) { raw['@_x'] = v.toFixed(2); },
    get y() { return parseFloat(raw['@_y']); },
    set y(v) { raw['@_y'] = v.toFixed(2); },
  };
}
```

Because `raw` is a reference into the same tree object that gets sent back
to the server on save, **dragging a point is just `proxy.x = newX`** — no
separate "apply changes to tree" step is ever needed. The same pattern
(`makeLineEndProxy`) adapts a `<line fromX= fromY= toX= toY= />` segment's
two named endpoints to the same `{x, y}` interface, so the renderer and
drag/hit-testing code never need to know whether a shape is a `point` list
or a `line`'s attributes.

## 4. Rendering pipeline

- Single `<canvas>`, 2D context, redrawn on every camera/edit change (no
  virtual DOM, no diffing).
- **Batched drawing for performance**: shapes are grouped by `category`
  first; for each category, all its open/closed paths are appended into one
  `Path2D` and drawn with a single `stroke()` call, rather than one
  `stroke()` per shape. With ~1,300 taxiway/runway centerlines, ~350
  polygons and ~60k points, per-shape draw calls would be far too slow;
  batching per category keeps redraws responsive during pan/zoom/drag.
- Markers are drawn as small `fillRect` squares (cheaper than `arc()` for
  thousands of instances).
- Vertex handles (small circles) are only drawn while **Edit mode** is on.
- A layer sidebar lets each `category` be toggled on/off — hidden
  categories are skipped entirely during drawing *and* hit-testing.

### 4.1 Camera model

```js
view = { centerX, centerY, scale, rotation }
```

`worldToScreen`/`screenToWorld` apply, in order: translate to view center →
rotate by `view.rotation` (screen-space clockwise) → scale → flip the Y axis
(world Y increases "north/up", canvas Y increases downward) → offset to
canvas center. Rotation is implemented as a real coordinate transform (not a
canvas-level `ctx.rotate()`) so that hit-testing math and world-space edits
stay simple and rotation-agnostic — `screenToWorld` is just the algebraic
inverse of `worldToScreen`.

Panning and zooming both use a **"world point under the cursor before vs.
after" technique** rather than deriving delta formulas by hand:
```js
const before = screenToWorld(sx, sy);
// ...mutate view.scale or view.centerX/Y...
const after = screenToWorld(sx, sy);
view.centerX += before.x - after.x;
```
This keeps the zoom/pan math correct and simple even after rotation was
added later — no special-casing needed for the rotated case.

## 5. Interaction model (edit mode)

All editing requires **Edit mode** to be checked (a global toggle), except
selection (click-to-inspect), which always works, and pan/zoom/rotate,
which are view-only operations always available.

| Gesture                                   | Action                                   |
|--------------------------------------------|-------------------------------------------|
| Click (no movement)                        | Select nearest point/shape/marker, show info panel |
| Drag from a vertex                         | Move that single vertex                  |
| `Ctrl`/`Cmd` + drag from a shape's outline  | Translate the whole shape                |
| `Alt` + click a vertex                     | Delete that vertex (blocked below 3/2 pts for polygon/polyline) |
| Double-click a shape's outline             | Insert a new vertex at that position     |
| `Shift` + drag anywhere                    | Rotate the whole view around its center  |
| Plain drag (no modifier, no vertex/shape hit) | Pan                                    |
| Mouse wheel                                 | Zoom, centered on the cursor             |

**Click vs. drag disambiguation**: `mousedown` always sets up a
`dragState` optimistically (e.g. `type: 'vertex'`), but the actual mutation
(and the undo snapshot taken for it) is only *kept* if the pointer actually
moved past a small pixel threshold before `mouseup`. If it didn't move, the
speculative undo snapshot is popped back off and the gesture is
reinterpreted as a selection click instead. This lets one code path serve
both "click to select" and "drag to move" without duplicating hit-testing.

### 5.1 Add shape (drawing mode)

Rather than modeling every ADL element type as creatable, the app exposes
exactly the three geometric primitives it understands:

| Add type   | Created element                                             |
|------------|--------------------------------------------------------------|
| Polygon    | new `<intersection>` containing a `<polygon>`                |
| Polyline   | new `<taxiway>` containing `<centerline><polyline>`           |
| Marker     | new `<routingPoint>` containing a single `<point>`             |

Clicking "Start drawing" enters a modal draft state (`drawState`) rendered
as a dashed green preview; each canvas click appends a draft point; "Finish"
(or `Enter`) prompts for an element id and commits the new node onto
`airport.<containerTag>` (creating the array if it's the first of its
kind); "Cancel" (or `Esc`) discards the draft. This is a deliberate scope
limitation — it covers the three fundamental shape kinds (open/closed/point)
without needing UI for every ADL schema element, at the cost of not being
able to add e.g. a new `stand` (centerline + polygon + reference position)
as a single guided flow.

## 6. Undo / discard changes

- **Undo**: before any mutating action (vertex/shape drag *that actually
  moved*, vertex insert/delete, shape add/delete), the entire tree is
  deep-cloned via `structuredClone(tree)` and pushed onto `undoStack`
  (capped at 50 entries). `Undo` pops the last snapshot and replaces `tree`
  wholesale, then re-runs `extractShapes` to rebuild the derived shape list.
  Snapshotting the whole ~3 MB tree per action is deliberately simple (vs. a
  proper command/diff pattern) and is fast enough in practice because it
  only happens once per discrete user action, never per animation frame.
- **Discard changes**: reloads the file fresh from disk (`loadFile`),
  discarding the in-memory tree, the undo stack, and the dirty flag
  entirely. This is simpler and more trustworthy than trying to restore an
  in-memory "original" snapshot, since it guarantees the app's state matches
  exactly what's on disk.

## 7. Persistence / save path

`POST /api/save` receives `{ tree, path }`. Before writing, the server
copies the existing file to `<path>.bak-<timestamp>` (never overwritten,
so every save leaves a recoverable prior version), then serializes `tree`
back to XML with `fast-xml-parser`'s `XMLBuilder` and prepends a fixed
`<?xml version="1.0" encoding="UTF-8"?>` + `<!DOCTYPE adl>` header (since
these were stripped on parse).

Round-trip fidelity was verified manually against the real 76,027-line
Dubai file: after a no-op load→save cycle, point count (60,280),
attribute values, and element structure were all identical; only
whitespace/indentation differed (the builder re-indents with tabs).

## 8. Known limitations / trade-offs

- **Coordinate system**: `x`/`y` are treated as plain Cartesian meters (they
  are projected-CRS values in the source data, not lat/lon) — there is no
  geographic reprojection or basemap.
- **Delete granularity** is bounded by `CATEGORY_TAGS`; deleting a shape
  whose nearest tagged ancestor is broader than the shape itself (e.g. a
  stand's reference-position marker) removes the whole ancestor element.
  The confirmation dialog is the only safeguard.
- **"Add shape" only supports 3 generic primitives** (intersection polygon,
  taxiway polyline, routing point marker), not the full ADL element
  catalog (no guided flow to add a new runway, stand, or stop bar with all
  their required sub-elements).
- **No multi-file / multi-user support** — single file path, no locking; two
  browser tabs editing the same file can race on save.
- **No schema validation** against the referenced XSD
  (`ADL_Schema.xsd`) — the app trusts that whatever it writes is
  structurally valid ADL as long as it round-trips the original shape.
- Undo history is memory-only and lost on page reload; there is no redo.

## 9. File layout

```
adlEditor/
  server.js            Express API: GET /api/tree, POST /api/save
  package.json          express + fast-xml-parser, "type": "module"
  public/
    index.html          Toolbar + sidebar + <canvas> shell
    style.css            Dark theme styling
    app.js                Entire client app: parsing, rendering, editing, undo
```
