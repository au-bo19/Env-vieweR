/**
 * The `fail <CODE>` control of the mock: for each error code, the message and the detail that a real agent
 * sends with it (agents/python, agents/julia). The integration checks also use this file: they calculate the
 * sentence that the grid must show from the same message (webview/shared/errorText.ts).
 */
import type { ErrorCode, ErrorDetail } from '../../protocol/types.ts';

export const AGENT_ERRORS: Partial<Record<ErrorCode, { message: string; detail?: ErrorDetail }>> = {
  TOO_LARGE: { message: 'The page is too large; ask for fewer rows or columns.', detail: { needed_bytes: 480_000_000, available_bytes: 300_000_000 } },
  TOO_SLOW: { message: 'That entry is too far into the collection to reach quickly.', detail: { estimated_ms: 45_000 } },
  BUSY: { message: 'The session is running code.' },
  CANCELLED: { message: 'Cancelled.' },
  STALE: { message: 'The table changed while it was being read; reopen it.' },
  NOT_FOUND: { message: 'No view v99.' },
  UNSUPPORTED: { message: 'A dict cannot be shown as a table.' },
  BAD_REQUEST: { message: 'Invalid params: no column 99.' },
  QUERY_FAILED: { message: 'The query failed: ColumnNotFoundError: unable to find column "b".' },
  INTERNAL: { message: 'The agent failed: KeyError.' },
};
