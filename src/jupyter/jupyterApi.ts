/**
 * The part of the API of the Jupyter extension (ms-toolsai.jupyter) that Env vieweR uses. The types are
 * written by hand from `@vscode/jupyter-extension`: `kernels.getKernel(uri)` and the `language`,
 * `status`, `onDidChangeStatus` and `executeCode` of the kernel. No other part is open to extensions from
 * other publishers (`kernels.onDidStart` throws, and `getKernelService()` returns undefined).
 *
 * Never use JSON.stringify or the spread operator on a kernel object: its `onDidReceiveDisplayUpdate` getter throws.
 */

/** The kernel states that the Jupyter extension reports. */
export type KernelStatus = 'unknown' | 'starting' | 'idle' | 'busy' | 'terminating' | 'restarting' | 'autorestarting' | 'dead';

export interface DisposableLike {
  dispose(): unknown;
}

export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
}

/** One output of executeCode: items with a MIME type and bytes. */
export interface KernelOutput {
  items: { mime: string; data: Uint8Array }[];
}

export interface JupyterKernel {
  readonly language: string;
  readonly status: KernelStatus;
  readonly onDidChangeStatus: (listener: (status: KernelStatus) => unknown) => DisposableLike;
  /** Goes into the cell queue of the notebook. The outputs go only to the caller. */
  executeCode(code: string, token: CancellationTokenLike): AsyncIterable<KernelOutput>;
}

export interface JupyterKernels {
  /** Undefined until the user ran code in that notebook or Interactive Window. */
  getKernel(uri: unknown): Thenable<JupyterKernel | undefined>;
}

export interface JupyterExports {
  kernels: JupyterKernels;
}

export const JUPYTER_EXTENSION_ID = 'ms-toolsai.jupyter';

/** The error that executeCode throws when the user denied access, or in an untrusted workspace. */
export function isAccessDenied(e: unknown): boolean {
  const o = e as { name?: unknown; message?: unknown; code?: unknown } | undefined;
  const text = `${String(o?.name ?? '')} ${String(o?.code ?? '')} ${String(o?.message ?? e ?? '')}`;
  return /apiAccessRevoked|access (?:to (?:jupyter )?kernels? )?(?:was |has been )?(?:revoked|denied)/i.test(text);
}
