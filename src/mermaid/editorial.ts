import { toIR } from "./ir";
import { fits, type Limits } from "../fits";
import { drawIR, type Room } from "../render";
import type { DiagramIR } from "../ir";
import { checkIR } from "../check/ir";
import { frontMatter } from "./kind";

/**
 * The package's own drawing of a mermaid source, or null when it has none
 * and the renderer should draw the source as it always did. Loaded by
 * draw.ts on the first fence, as its own chunk. The layout engine is a
 * chunk of its own again (../render.ts engine), loaded on the first flow
 * or entity model that needs it: it is large, and a sequence never uses it.
 */

/** The part of the renderer this reads: its parse, as a type and a model. */
export type Parser = {
  prepare(
    src: string,
    options?: { config?: { deterministic?: boolean } },
  ): Promise<{ diagramType: string; parse: { model: unknown } }>;
};

/** room is where the drawing is shown (../render.ts Room). */
export async function editorial(
  mermaid: Parser,
  src: string,
  ids: string,
  limits?: Partial<Limits>,
  room: Room = {},
): Promise<string | null> {
  const ir = await readIR(mermaid, src);
  if (ir === null || !fits(ir, limits)) return null;
  const { svg, laid } = await drawIR(ir, ids, { width: room.width });
  // A drawing that breaks the package's own rules (edges crossing, a line
  // behind a box) is not handed out: the renderer draws the source, as for
  // one past the caps. Dense state graphs did, 2 to 5 crossings each, with
  // every layout the engine offered. Checked as drawn: a timeline the way
  // its room laid it, nothing laid out a second time.
  const broken = await checkIR(ir, { layout: laid });
  return broken.length === 0 ? svg : null;
}

/** readIR parses a mermaid source and reads what it says, or null for a
 * kind or a construct the package does not draw. It throws what the parse
 * throws. A consumer's tests read their diagrams through this, never through
 * the renderer's parse: that has changed shape under them once.
 *
 * deterministic, because prepare() readies a render too and would hold the
 * parse back for the page's web fonts, up to 3 s; nothing here measures. */
export async function readIR(
  mermaid: Parser,
  src: string,
): Promise<DiagramIR | null> {
  // Front matter emptied, line for line: its title is the card's
  // (diagramTitle), and the model does not tell it from a `title` line, which
  // a sequence is declined for.
  const lines = src.split("\n");
  const head = frontMatter(src).lines;
  const body = lines.map((l, i) => (i < head ? "" : l)).join("\n");
  const d = await mermaid.prepare(body, { config: { deterministic: true } });
  return toIR(d.diagramType, d.parse.model);
}
