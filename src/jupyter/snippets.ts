/**
 * The injection snippets of the Jupyter bridge. This module does not import vscode: Node tests cover it, and
 * test/support/kernel_client.py makes the same text (a test compares both).
 *
 * A snippet contains no token and no socket path: a local kernel gets VARPANE_* from the environment of
 * the extension host (`envViewer.nativeRepl.injectProcessEnv`, on by default). Without these variables, the
 * snippet does nothing. It contains only the lookup of the agent folder and the URI of the notebook (the link ID).
 * These are visible on IOPub and in the Jupyter log at the Trace level (docs/SECURITY.md).
 */

/**
 * A string literal that is valid in Python and in Julia (JSON escapes are valid in both languages, and `$` is escaped
 * for Julia).
 */
function literal(s: string, julia: boolean): string {
  const j = JSON.stringify(s);
  return julia ? j.replaceAll('$', '\\$') : j;
}

/**
 * Python: one `exec` with its own globals, so that it defines nothing in user_ns and shows nothing. The
 * snippet adds the agent folder to the end of sys.path (so that it never hides a user module), as the shim does.
 */
export function pythonSnippet(linkId: string): string {
  const body = "try:\\n import os, sys\\n d = os.environ.get('VARPANE_AGENT_DIR')\\n if d and os.environ.get('VARPANE_IPC'):\\n"
    + "  p = os.path.join(d, 'python')\\n  if p not in sys.path: sys.path.append(p)\\n  import varpane_agent\\n"
    + '  varpane_agent.start_kernel(L)\\nexcept BaseException:\\n pass';
  return `exec("${body}", {'L': ${literal(linkId, false)}})`;
}

/**
 * Julia: the snippet includes agents/julia/kernel.jl into a temporary module (nothing goes into Main) and calls
 * it with the link ID. kernel.jl puts back the execution count of IJulia. The value is `nothing`, so nothing shows.
 */
export function juliaSnippet(linkId: string): string {
  return 'let f = joinpath(get(ENV, "VARPANE_AGENT_DIR", ""), "julia", "kernel.jl"); haskey(ENV, "VARPANE_IPC") && isfile(f) && '
    + `try; Base.invokelatest(Base.include(Module(), f), ${literal(linkId, true)}); catch; end; end; nothing`;
}

/** The snippet for the language of a kernel, or undefined for languages that have no Env vieweR agent. */
export function snippetFor(language: string | undefined, linkId: string): string | undefined {
  const l = (language ?? '').toLowerCase();
  if (l === 'python') return pythonSnippet(linkId);
  if (l === 'julia') return juliaSnippet(linkId);
  return undefined;
}

/** The line that Attach types into a terminal: only the path of the attach file, never the token. */
export function attachLine(language: 'python' | 'julia', agentsDir: string, attachFile: string): string {
  if (language === 'python') {
    const py = rawPy(`${agentsDir}${sep(agentsDir)}python`);
    return `import sys; sys.path.append(${py}); import varpane_agent; varpane_agent.attach(${rawPy(attachFile)})`;
  }
  // invokelatest: the function that attach.jl defines is newer than the REPL statement that calls it (world age).
  return `Base.invokelatest(include(${rawJl(`${agentsDir}${sep(agentsDir)}julia${sep(agentsDir)}attach.jl`)}), ${rawJl(attachFile)})`;
}

const sep = (p: string) => (p.includes('\\') && !p.includes('/') ? '\\' : '/');

/** A Python raw string literal. In this module, a path never ends with a backslash and never contains a double quote. */
function rawPy(s: string): string {
  return /["\r\n]|\\$/.test(s) ? JSON.stringify(s) : `r"${s}"`;
}

/** A Julia raw string literal (raw"…": backslashes stay, and `$` does not interpolate). */
function rawJl(s: string): string {
  return /["\r\n]|\\$/.test(s) ? literal(s, true) : `raw"${s}"`;
}
