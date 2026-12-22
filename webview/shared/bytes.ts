const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** "512 B", "1.20 KB", "34.0 MB", as the Size column of the Variables pane shows it. */
export function formatBytes(bytes: number): string {
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < UNITS.length - 1) {
    n /= 1024;
    u++;
  }
  return `${u === 0 ? String(n) : n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)} ${UNITS[u]}`;
}
