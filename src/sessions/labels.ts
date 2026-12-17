/**
 * Session labels. The extension makes them from the data that it has. The agents only suggest a label
 * (hello.label). This module does not import vscode.
 *
 * | Session            | Label                                                              |
 * | Notebook kernel    | "<file name> · <agent label>": "analysis.ipynb · Python 3.12"      |
 * | Interactive Window | "Interactive · <file name of its newest cell>", else "Interactive <n>" |
 * | REPLs              | the label of the agent, without change: "Python 3.14", "Julia REPL" |
 *
 * The registry adds " 2", " 3" to labels that are the same.
 */
import type { Hello } from '../../protocol/types.ts';

const INTERACTIVE = /^untitled:\/?Interactive-(\d+)\.interactive$/i;

/** The last path segment of a URI or path, with percent-decoding. Undefined when there is no segment. */
export function fileNameOf(uriOrPath: string): string | undefined {
  let p = uriOrPath;
  const q = p.search(/[?#]/);
  if (q >= 0) p = p.slice(0, q);
  const seg = p.split(/[/\\]/).filter((s) => s.length > 0).pop();
  if (!seg) return undefined;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/** The number of the Interactive Window, from its URI (`untitled:/Interactive-1.interactive`). */
export function interactiveNumber(linkId: string): number | undefined {
  const m = INTERACTIVE.exec(linkId);
  return m ? Number(m[1]) : undefined;
}

export function isInteractiveLink(linkId: string | undefined): boolean {
  return !!linkId && (INTERACTIVE.test(linkId) || linkId.endsWith('.interactive'));
}

/**
 * The label for a session. `linkId` is the current link of the session (it follows a notebook that gets a
 * new name). `interactiveSource` is the source file of the newest cell of the Interactive Window, when it is known.
 */
export function sessionLabel(hello: Hello, linkId: string | undefined, interactiveSource?: string): string {
  const agent = hello.label || `${hello.language} ${hello.kind}`;
  if (hello.kind !== 'kernel' || !linkId) return agent;
  if (isInteractiveLink(linkId)) {
    const src = interactiveSource ? fileNameOf(interactiveSource) : undefined;
    if (src) return `Interactive · ${src}`;
    const n = interactiveNumber(linkId);
    return n !== undefined ? `Interactive ${n}` : 'Interactive';
  }
  const name = fileNameOf(linkId);
  return name ? `${name} · ${agent}` : agent;
}
