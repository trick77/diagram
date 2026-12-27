/**
 * What a diagram says, read out of the mermaid renderer's own parse, in the
 * shape the drawing (../draw.ts) takes.
 *
 * The model writes mermaid and that stays the stored form; only the picture
 * is ours. Reading the renderer's parse rather than the text means the
 * fence is accepted exactly as far as it was before: what mermaid.parse
 * takes, this reads, and there is no second grammar to drift from the first.
 *
 * This is the one file that knows the renderer's models (prepare()'s
 * parse.model, which the renderer types as unknown: no promise between
 * versions), so a renderer bump that moves them breaks here and in the
 * corpus test, never on screen. It degrades per element: an unknown shape
 * draws as a step, an edge to an undeclared node is dropped. What it cannot
 * draw honestly at all is null, and the renderer draws that as it always
 * did.
 */
import { asSwimlane, laneFlow } from "../swimlane";
import { limits } from "../fits";
import type {
  Card,
  ClassDiagramIR,
  ClassIR,
  ClassMemberIR,
  ClassRelIR,
  ClassRelKind,
  SwimlaneIR,
  DiagramIR,
  ERIR,
  EntityIR,
  FlowEdgeIR,
  FlowIR,
  FlowNodeIR,
  FlowShape,
  MindNodeIR,
  MindmapIR,
  PeriodIR,
  QuadrantIR,
  QuadrantPointIR,
  RelIR,
  SeqHead,
  SeqLine,
  SeqRow,
  SequenceIR,
  TimelineIR,
} from "../ir";

/** toIR reads the model of a parsed diagram, or returns null for a kind or
 * a construct the drawing does not cover. */
export function toIR(type: string, model: unknown): DiagramIR | null {
  try {
    if (type === "flowchart-v2" || type === "flowchart")
      return lanes(flowIR(model as FlowModel));
    if (type === "sequence") return sequenceIR(model as SequenceModel);
    if (type === "stateDiagram" || type === "state")
      return stateIR(model as StateModel);
    if (type === "er") return erIR(model as ErModel);
    if (type === "mindmap") return mindmapIR(model as MindmapModel);
    if (type === "timeline") return timelineIR(model as TimelineModel);
    if (type === "quadrantChart") return quadrantIR(model as QuadrantModel);
    if (type === "classDiagram" || type === "class")
      return classIR(model as ClassModel);
  } catch {
    // A model missing a field this reads is a renderer that moved on; the
    // renderer then draws the source itself.
  }
  return null;
}

type FlowModel = {
  direction: string;
  vertices: {
    id: string;
    text: string;
    labelType?: string;
    type?: string;
    classes: string[];
  }[];
  edges: {
    start: string;
    end: string;
    type: string;
    stroke: string;
    text: string;
    labelType?: string;
  }[];
  subgraphs: {
    id: string;
    title: string;
    labelType?: string;
    nodes: string[];
  }[];
};

/** Pills are where a flow starts or stops; a diamond is a decision; every
 * other mermaid shape is a step, because shape carries type and the
 * drawing's flows have only those three. */
const pills = new Set(["stadium", "circle", "doublecircle", "ellipse"]);

function flowIR(m: FlowModel): FlowIR | null {
  // Bottom-up and right-to-left are orders the layouts do not draw; read as
  // their mirror, a stack would come out upside down.
  const dir = m.direction;
  if (dir !== "TB" && dir !== "LR") return null;
  const text = (s: string, labelType?: string) =>
    plain(s, labelType === "markdown");
  const zoneIds = new Set(m.subgraphs.map((s) => s.id));
  const zoneOf = new Map<string, string>();
  for (const s of m.subgraphs) {
    for (const n of s.nodes) {
      // A subgraph listing another one nests, and nesting is a picture this
      // does not draw.
      if (zoneIds.has(n)) return null;
      if (!zoneOf.has(n)) zoneOf.set(n, s.id);
    }
  }
  const nodes: FlowNodeIR[] = [];
  const known = new Set<string>();
  for (const v of m.vertices) {
    // A diagram inside the node (`mermaid a["Title"] { … }`): drawn as a
    // box, its content would be left out and nothing said.
    if (v.type === "embed") return null;
    if (v.id === "" || known.has(v.id)) continue;
    known.add(v.id);
    const node: FlowNodeIR = {
      id: v.id,
      label: text(v.text, v.labelType) || v.id,
      shape:
        v.type === "diamond"
          ? "decision"
          : pills.has(v.type ?? "")
            ? "pill"
            : "step",
    };
    const zone = zoneOf.get(v.id);
    if (zone !== undefined) node.zone = zone;
    if (v.classes.includes("focus")) node.focus = true;
    nodes.push(node);
  }
  const edges: FlowEdgeIR[] = [];
  for (const e of m.edges) {
    // An edge to a subgraph lands on its frame, which the layout cannot
    // route to as it routes to a node.
    if (zoneIds.has(e.start) || zoneIds.has(e.end)) return null;
    if (!known.has(e.start) || !known.has(e.end)) continue;
    // `~~~` is a layout hint, not a connection.
    if (e.stroke === "invisible") continue;
    edges.push({
      from: e.start,
      to: e.end,
      label: text(e.text, e.labelType),
      dashed: e.stroke === "dotted",
      head: headOf(e.type),
    });
  }
  if (nodes.length === 0) return null;
  return {
    kind: "flow",
    direction: dir,
    nodes,
    edges,
    // A subgraph holding no node is no zone: drawn, it is an empty frame,
    // and counted, it would keep the flow from the layouts built for it.
    zones: m.subgraphs
      .filter((s) => nodes.some((n) => n.zone === s.id))
      .map((s) => ({ id: s.id, title: text(s.title, s.labelType) })),
  };
}

type SequenceStatement =
  | {
      kind: "message";
      from: string;
      to: string;
      text: string;
      arrow: string;
      central?: string;
    }
  | {
      kind: "note";
      placement: "left" | "right" | "over";
      participants: string[];
      text: string;
    }
  | {
      kind: "fragment";
      fragment: string;
      sections: { label: string; statements: SequenceStatement[] }[];
    }
  | { kind: "autonumber"; visible: boolean }
  | { kind: "activation" }
  | { kind: "rect" };

type SequenceModel = {
  participants: {
    id: string;
    label: string;
    createdBy?: string;
    createAst?: string;
    destroyedBy?: string;
    destroyAst?: string;
  }[];
  boxes: unknown[];
  statements: SequenceStatement[];
  title?: string;
};

/** The renderer's arrows, the ones drawn. The half arrows are not. */
const arrows: Record<string, [SeqLine, SeqHead]> = {
  solid: ["solid", "filled"],
  dotted: ["dashed", "filled"],
  solid_cross: ["solid", "cross"],
  dotted_cross: ["dashed", "cross"],
  solid_open: ["solid", "none"],
  dotted_open: ["dashed", "none"],
  solid_point: ["solid", "open"],
  dotted_point: ["dashed", "open"],
  bidirectional_solid: ["solid", "both"],
  bidirectional_dotted: ["dashed", "both"],
};
/** The frames drawn, each with the keyword of its dividers. `par_over` is
 * not one. */
const frames: Record<string, string> = {
  loop: "",
  alt: "else",
  opt: "",
  par: "and",
  critical: "option",
  break: "",
};
/** How deep frames may sit inside one another. */
const maxDepth = 3;

function sequenceIR(m: SequenceModel): SequenceIR | null {
  // Groups of participants, participants arriving or leaving mid-way and a
  // title above the picture are things this does not draw; the renderer
  // does.
  if (
    (m.title ?? "") !== "" ||
    m.boxes.length > 0 ||
    m.participants.some(
      (p) => p.createAst ?? p.createdBy ?? p.destroyAst ?? p.destroyedBy,
    )
  )
    return null;
  const actors = m.participants
    .filter((p) => p.id !== "")
    .map((p) => ({ id: p.id, label: plain(p.label) || p.id }));
  if (actors.length === 0) return null;
  const known = new Set(actors.map((a) => a.id));
  const rows: SeqRow[] = [];
  /** read adds the rows of statements depth frames down, or says that one
   * of them is not drawn. */
  const read = (statements: SequenceStatement[], depth: number): boolean => {
    for (const s of statements) {
      if (s.kind === "message") {
        // `A->>()B` ends on a dot on the lifeline, which this does not draw.
        const arrow = arrows[s.arrow];
        if (arrow === undefined || s.central !== undefined) return false;
        if (!known.has(s.from) || !known.has(s.to)) continue;
        rows.push({
          type: "message",
          from: s.from,
          to: s.to,
          label: plain(s.text),
          line: arrow[0],
          head: arrow[1],
        });
      } else if (s.kind === "note") {
        const from = s.participants[0];
        const to = s.participants[1] ?? from;
        if (!known.has(from) || !known.has(to)) continue;
        rows.push({
          type: "note",
          from,
          to,
          side: s.placement,
          label: plain(s.text),
        });
      } else if (s.kind === "fragment") {
        const divider = frames[s.fragment];
        // A frame inside a frame is drawn inset in it. Deeper than a few the
        // insets eat the columns, and the renderer's drawing is no worse.
        if (divider === undefined || depth === maxDepth) return false;
        for (const [i, section] of s.sections.entries()) {
          const label = plain(section.label);
          rows.push(
            i === 0
              ? { type: "frame", keyword: s.fragment, label }
              : { type: "divider", keyword: divider, label },
          );
          if (!read(section.statements, depth + 1)) return false;
        }
        rows.push({ type: "end" });
      } else if (s.kind === "autonumber") {
        // Numbering is declined, `autonumber off` is nothing.
        if (s.visible) return false;
      } else if (s.kind !== "activation") {
        // rect, and whatever a later renderer adds. An activation is a bar
        // on the lifeline, which this does not draw, and nothing else
        // changes.
        return false;
      }
    }
    return true;
  };
  if (!read(m.statements, 0)) return null;
  return { kind: "sequence", actors, rows };
}

type StateModel = {
  direction: string;
  states: {
    id: string;
    kind: string;
    descriptions: string[];
    markdown?: number[];
    parent?: string;
    classes: string[];
  }[];
  regions: unknown[];
  transitions: { from: string; to: string; label: string }[];
  notes: unknown[];
};

/** The states drawn, as the flow shape they draw as. A choice is a
 * decision with no text: the condition is on the transitions out of it. */
const stateShapes: Record<string, FlowShape> = {
  plain: "step",
  start: "start",
  end: "stop",
  choice: "decision",
};

/** stateIR reads a state diagram as a flow: a state is a step, `[*]` a
 * start or a stop, a transition an arrow with its event as the label.
 * Composite states, notes, forks and joins, concurrent regions and a state
 * described in several lines (a title over its text) are pictures this does
 * not draw; the renderer does. */
function stateIR(m: StateModel): FlowIR | null {
  const dir = m.direction;
  if (dir !== "TB" && dir !== "LR") return null;
  if (m.regions.length > 0 || m.notes.length > 0) return null;
  const nodes: FlowNodeIR[] = [];
  const known = new Set<string>();
  for (const s of m.states) {
    const shape = stateShapes[s.kind];
    if (
      shape === undefined ||
      s.parent !== undefined ||
      s.descriptions.length > 1
    )
      return null;
    if (s.id === "" || known.has(s.id)) continue;
    known.add(s.id);
    const label =
      shape === "step"
        ? unquote(
            plain(s.descriptions[0] ?? "", s.markdown?.includes(0) === true),
          ) || s.id
        : "";
    const node: FlowNodeIR = { id: s.id, label, shape };
    if (s.classes.includes("focus")) node.focus = true;
    nodes.push(node);
  }
  if (nodes.length === 0) return null;
  const edges: FlowEdgeIR[] = [];
  for (const t of m.transitions) {
    if (!known.has(t.from) || !known.has(t.to)) continue;
    edges.push({
      from: t.from,
      to: t.to,
      label: unquote(plain(t.label)),
      dashed: false,
      head: "end",
    });
  }
  return { kind: "flow", direction: dir, nodes, edges, zones: [] };
}

/** unquote drops a pair of double quotes around a whole state or transition
 * label. The prompt asks for every flowchart label in quotes, where they are
 * syntax, and a model carries the habit into a state diagram, where the
 * grammar takes them as text: every transition read `"URL provided"`. */
function unquote(s: string): string {
  const m = /^"(.*)"$/s.exec(s);
  return m ? m[1] : s;
}

type ErEnd = { name: string; cardinality: string };
type ErModel = {
  direction: string;
  entities: {
    name: string;
    alias: string;
    classes: string[];
    attributes: {
      type: string;
      name: string;
      keys: string[];
      comment: string;
    }[];
  }[];
  relationships: {
    from: ErEnd;
    to: ErEnd;
    identifying: boolean;
    label: string;
  }[];
  subgraphs: unknown[];
};

const cards: Record<string, Card> = {
  onlyOne: "one",
  zeroOrOne: "zeroOrOne",
  oneOrMore: "oneOrMore",
  zeroOrMore: "zeroOrMore",
};

/** erIR reads an entity model: each entity with its fields, each
 * relationship with its role and the cardinality at either end. An entity
 * related to itself, an unknown cardinality, a direction other than down or
 * right and a subgraph grouping tables are pictures this does not draw. So
 * is a relationship naming anything but an entity: dropped, the picture
 * would leave a relationship out and say nothing. */
function erIR(m: ErModel): ERIR | null {
  const dir = m.direction;
  if (dir !== "TB" && dir !== "LR") return null;
  if (m.subgraphs.length > 0) return null;
  const entities: EntityIR[] = [];
  const known = new Set<string>();
  for (const e of m.entities) {
    if (e.name === "") continue;
    known.add(e.name);
    const entity: EntityIR = {
      id: e.name,
      label: plain(e.alias) || plain(e.name) || e.name,
      attrs: e.attributes.map((a) => ({
        type: plain(a.type),
        name: plain(a.name),
        keys: a.keys,
        comment: plain(a.comment),
      })),
    };
    if (e.classes.includes("focus")) entity.focus = true;
    entities.push(entity);
  }
  if (entities.length === 0) return null;
  const rels: RelIR[] = [];
  for (const r of m.relationships) {
    const from = r.from.name;
    const to = r.to.name;
    if (!known.has(from) || !known.has(to) || from === to) return null;
    const fromCard = cards[r.from.cardinality];
    const toCard = cards[r.to.cardinality];
    if (toCard === undefined || fromCard === undefined) return null;
    rels.push({
      from,
      to,
      label: plain(r.label),
      fromCard,
      toCard,
      dashed: !r.identifying,
    });
  }
  return { kind: "er", direction: dir, entities, rels };
}

/** A mindmap's nodes in the order written, the root first, each naming its
 * children by their place in the list. A node's shape and icon are not
 * read: the level says how a node is drawn, and an icon is a font the
 * drawing does not load. */
type MindmapModel = {
  nodes: {
    label: string;
    markdown?: boolean;
    classes: string[];
    children: number[];
  }[];
};

/** mindmapIR reads a mindmap's tree as written. How deep and how wide it
 * may be is fits()'s question, not this one's. */
function mindmapIR(m: MindmapModel): MindmapIR | null {
  if (m.nodes.length === 0) return null;
  const read = (i: number): MindNodeIR => {
    const n = m.nodes[i];
    const node: MindNodeIR = {
      label: plain(n.label, n.markdown === true),
      children: n.children.map(read),
    };
    if (n.classes.includes("focus")) node.focus = true;
    return node;
  };
  const root = read(0);
  if (root.label === "") return null;
  return { kind: "mindmap", root };
}

type TimelineModel = {
  title?: string;
  sections: { text: string }[];
  periods: { text: string; section?: number; events: { text: string }[] }[];
};

/** timelineIR reads a timeline: each period with its events, under its
 * section. The source's direction is not read: which way it lies is the
 * width's to say (../timeline.ts). */
function timelineIR(m: TimelineModel): TimelineIR | null {
  const periods = m.periods.map((t) => {
    const p: PeriodIR = {
      label: plain(t.text),
      events: t.events.map((e) => plain(e.text)).filter((e) => e !== ""),
    };
    const section =
      t.section === undefined ? "" : plain(m.sections[t.section].text);
    if (section !== "") p.section = section;
    return p;
  });
  if (periods.length === 0) return null;
  return { kind: "timeline", title: plain(m.title ?? ""), periods };
}

type QuadrantText = { text: string; markdown?: boolean };
type QuadrantAxis = { start?: QuadrantText; end?: QuadrantText };
type QuadrantModel = {
  title?: string;
  /** quadrant-1 (top right) first, then counter-clockwise. */
  quadrants: (QuadrantText | null | undefined)[];
  xAxis?: QuadrantAxis;
  yAxis?: QuadrantAxis;
  points: { label: QuadrantText; className?: string; x: string; y: string }[];
};

/** quadrantIR reads a quadrant chart. Each axis gives the name at its tip
 * (axisName); an axis whose ends name it no way short enough is a picture
 * this does not draw. So is a point off the chart: the parse lets `0x5`
 * through, the renderer leaves it out and says so. */
function quadrantIR(m: QuadrantModel): QuadrantIR | null {
  const text = (t: QuadrantText | null | undefined) =>
    t ? plain(t.text, t.markdown === true) : "";
  const at = (s: string) => Math.round(Number(s) * 1000) / 1000;
  const points = m.points.map((p) => {
    const point: QuadrantPointIR = {
      label: text(p.label),
      x: at(p.x),
      y: at(p.y),
    };
    if (p.className === "focus") point.focus = true;
    return point;
  });
  const on = (v: number) => v >= 0 && v <= 1;
  if (!points.every((p) => on(p.x) && on(p.y))) return null;
  const xAxis = axisName([text(m.xAxis?.start), text(m.xAxis?.end)]);
  const yAxis = axisName([text(m.yAxis?.start), text(m.yAxis?.end)]);
  if (xAxis === null || yAxis === null) return null;
  const q = m.quadrants;
  return {
    kind: "quadrant",
    title: plain(m.title ?? ""),
    xAxis,
    yAxis,
    quadrants: [text(q[0]), text(q[1]), text(q[2]), text(q[3])],
    points,
  };
}

/** axisName is the one name an axis takes at its arrow tip, from the texts
 * the source gives its ends (`x-axis Low effort --> High effort`), low end
 * first. A word at the tip, never a phrase and never both ends: the
 * reference draws an axis that way, and a phrase at the tip crowds the
 * frame.
 *
 * - One text names the axis: `x-axis Effort` is "Effort".
 * - Two that differ only in their first word name it by the rest:
 *   `Low effort --> High effort` is "Effort".
 * - Otherwise the high end's text, when it is one concept, at most two
 *   words: `Cheap --> Costly` is "Costly", `Low --> High` is "High".
 * - Otherwise there is no name short enough: null, and the renderer draws
 *   the chart with both ends written out.
 *
 * No text at all is an axis without a name, "". */
export function axisName(ends: string[]): string | null {
  const texts = ends.filter((t) => t !== "");
  if (texts.length === 0) return "";
  if (texts.length === 1) return texts[0];
  const [low, high] = texts;
  const lw = low.split(" ");
  const hw = high.split(" ");
  const rest = hw.slice(1).join(" ");
  if (
    lw.length === hw.length &&
    lw.length > 1 &&
    lw.slice(1).join(" ").toLowerCase() === rest.toLowerCase()
  )
    return rest.charAt(0).toUpperCase() + rest.slice(1);
  return hw.length <= 2 ? high : null;
}

/** lanes reads a flowchart as a swimlane where it is one: left to right,
 * two or more subgraphs, every step in one of them (the renderer's model puts
 * a step in the first subgraph naming it, and only there), and no arrow
 * from a step to itself. Two zones with every arrow from the first into the
 * second are the trigger-to-target mapping instead, which has a layout of
 * its own (isMapping): that is asked first, so a mapping never turns into
 * lanes. Nesting was declined in flowIR already.
 *
 * Subgraphs of one title are one role written twice (a model opening the
 * role's subgraph again for a step late in the flow): one lane, where the
 * role was first written. Drawn apart, the role had two bands and its
 * steps read as two people's.
 *
 * Top-down, the same shape is lanes as bands down the page (bands.ts), if
 * an arrow hands over from one subgraph to another: zones nothing hands
 * between are flows drawn side by side, each in its frame, as they were.
 * So is a top-down flow of more roles than the caps' lanes: as lanes it
 * went to the renderer, as zones it was drawn. Read by laneFlow
 * (../swimlane.ts), as a JSON IR asking for lanes is. */
function lanes(f: FlowIR | null): FlowIR | SwimlaneIR | null {
  if (f === null) return f;
  const l = laneFlow(f, {
    everyZoned: true,
    ...(f.direction === "TB" ? { maxLanes: limits.lanes } : {}),
  });
  // Lanes it cannot make are the flow it was, drawn with zones: never null,
  // which hands the source to the renderer.
  return (l === null ? null : asSwimlane(l)) ?? f;
}

type ClassMember = {
  kind: string;
  visibility: string;
  name: string;
  parameters: string;
  returnType: string;
  classifier: string;
};
type ClassEnd = { id: string; type: string; multiplicity?: string };
type ClassModel = {
  direction: string;
  title?: string;
  classes: {
    id: string;
    label: string;
    /** The parameter of a generic class, `T` of `Repo~T~`. */
    type: string;
    classes: string[];
    annotations: string[];
    attributes: ClassMember[];
    methods: ClassMember[];
  }[];
  relations: {
    start: ClassEnd;
    end: ClassEnd;
    line: string;
    label?: string;
  }[];
  namespaces: unknown[];
  notes: unknown[];
};

/** The relationships drawn, by the mark the renderer names at their end. A
 * lollipop is drawn nowhere here. */
const classMarks: Record<string, ClassRelKind> = {
  aggregation: "aggregation",
  extension: "inheritance",
  composition: "composition",
  dependency: "association",
};

/** generics writes a type's tildes as the brackets they stand for,
 * `List~List~int~~` as `List<List<int>>`, the way the renderer's own drawing
 * does (its parseGenericTypes, in no package a consumer installs by name):
 * the tildes between two commas pair from both ends inwards, a single one on
 * either side of a comma pairs across it (`Map~K, V~`). */
function generics(s: string): string {
  const tildes = (t: string) => t.split("~").length - 1;
  const pair = (t: string): string => {
    const n = tildes(t);
    if (n < 2) return t;
    // An odd one at the start is package visibility, not a bracket.
    const lead = n % 2 === 1 && t.startsWith("~") ? "~" : "";
    const parts = t.slice(lead.length).split("~");
    const last = parts.length - 2;
    return (
      lead +
      parts
        .map((p, i) => {
          if (i > last) return p;
          const twin = last - i;
          return p + (i < twin ? "<" : i > twin ? ">" : "~");
        })
        .join("")
    );
  };
  const sets = s.split(",");
  const out: string[] = [];
  for (let i = 0; i < sets.length; i++) {
    const next = sets[i + 1];
    if (next !== undefined && tildes(sets[i]) === 1 && tildes(next) === 1) {
      out.push(pair(`${sets[i]},${next}`));
      i++;
    } else out.push(pair(sets[i]));
  }
  return out.join(",");
}

/** member is a field or method as the renderer's own drawing writes it:
 * visibility, name, a method's parameters and ` : return`, generics as
 * `<T>`. A static member, `$`, is underlined and an abstract one, `*`, set
 * in italics, as UML has them; the mark itself is not text. */
function member(m: ClassMember): ClassMemberIR {
  let text = m.visibility + generics(m.name);
  if (m.kind === "method") {
    text += `(${generics(m.parameters)})`;
    if (m.returnType !== "") text += ` : ${generics(m.returnType)}`;
  }
  const out: ClassMemberIR = { text: plain(brackets(text)) };
  if (m.classifier === "$") out.static = true;
  if (m.classifier === "*") out.abstract = true;
  return out;
}

/** brackets keeps a text's angle brackets from being read as a tag. */
function brackets(s: string): string {
  return s.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** classIR reads a class diagram: each class with its stereotype, fields
 * and methods, each relationship by the mark at one end. Notes, namespaces,
 * a title, a lollipop interface, a relationship marked at both ends or
 * from a class to itself, and a direction other than down or right are
 * pictures this does not draw; the renderer does. */
function classIR(m: ClassModel): ClassDiagramIR | null {
  const dir = m.direction;
  if (dir !== "TB" && dir !== "LR") return null;
  if (m.notes.length > 0 || m.namespaces.length > 0 || (m.title ?? "") !== "")
    return null;
  const classes: ClassIR[] = [];
  for (const c of m.classes) {
    if (c.id === "") continue;
    const type = c.type === "" ? "" : brackets(`<${generics(c.type)}>`);
    const k: ClassIR = {
      id: c.id,
      label: plain(c.label + type) || c.id,
      fields: c.attributes.map(member),
      methods: c.methods.map(member),
    };
    const stereotype = plain(c.annotations[0] ?? "");
    if (stereotype !== "") k.stereotype = stereotype;
    if (c.classes.includes("focus")) k.focus = true;
    classes.push(k);
  }
  if (classes.length === 0) return null;
  const known = new Set(classes.map((c) => c.id));
  const rels: ClassRelIR[] = [];
  for (const r of m.relations) {
    const { start, end } = r;
    if (!known.has(start.id) || !known.has(end.id) || start.id === end.id)
      return null;
    if (start.type !== "none" && end.type !== "none") return null;
    // The marked end is `to`: the parent, the whole, the class used.
    const [from, to] = start.type !== "none" ? [end, start] : [start, end];
    const kind = to.type === "none" ? "link" : classMarks[to.type];
    if (kind === undefined) return null;
    rels.push({
      from: from.id,
      to: to.id,
      kind,
      dashed: r.line === "dotted",
      label: plain(r.label ?? ""),
      fromCard: plain(from.multiplicity ?? ""),
      toCard: plain(to.multiplicity ?? ""),
    });
  }
  return { kind: "class", direction: dir, classes, rels };
}

function headOf(type: string): FlowEdgeIR["head"] {
  if (type.startsWith("double_")) return "both";
  if (type === "arrow_open") return "none";
  return "end";
}

/** plain is a label as the reader should see it, as mermaid's own drawing
 * showed it: a line break is a line break, a formatting tag is dropped (any
 * other bracket is text: `Cost < 5 and value > 3`, `<url>`), the entities the
 * parse left in are decoded, a markdown label loses its backticks and
 * emphasis, and space is collapsed.
 *
 * The parse keeps text as written, but for the source's own entity codes
 * (`#quot;`, `#35;`), which it hands over as HTML's (`&quot;`, `&#35;`).
 *
 * isMarkdown says the text is a markdown label whose backticks the parse
 * took off; most kinds leave them on. */
export function plain(s: string, isMarkdown = false): string {
  const html = s
    .replace(/<\/?br\s*\/?>/gi, "\n")
    .replace(
      /<\/?(?:b|i|u|em|strong|code|sub|sup|small|s|del|ins|mark)>|<\/?span(?:\s[^<>]*)?>/g,
      "",
    );
  return markdown(decode(html), isMarkdown)
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l !== "")
    .join("\n");
}

/** decode turns HTML entities into the characters they name. Through a
 * textarea, whose content is never parsed as elements, so nothing in a
 * label can become markup on the way. */
function decode(s: string): string {
  if (!s.includes("&") || typeof document === "undefined") return s;
  const t = document.createElement("textarea");
  t.innerHTML = s;
  return t.value;
}

/** markdown drops the markup of a markdown label (backtick-quoted, or said
 * to be one), which mermaid draws formatted and this draws as plain text. A
 * mark with a space inside it is none: `2 * 3 * 4`. */
function markdown(s: string, isMarkdown: boolean): string {
  const quoted = /^\s*`([\s\S]*)`\s*$/.exec(s);
  if (!quoted && !isMarkdown) return s;
  return (quoted ? quoted[1] : s)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1")
    .replace(/__(?=\S)(.+?)(?<=\S)__/g, "$1")
    .replace(/(?<!\*)\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?!\*)/g, "$1")
    .replace(/(^|\s)_(?=\S)(.+?)(?<=\S)_(?=\s|$)/g, "$1$2");
}
