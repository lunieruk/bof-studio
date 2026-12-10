// Runs once when the Next.js server starts. Starts the background sweep that collects paid renders
// (kie Omni and fal) whose page was closed or whose server restarted, so they are saved even when
// nobody opens the studio after a restart. fal keeps a finished result for only about an hour.
// The Node-only code sits in its own file, imported only on the Node runtime (Next.js's documented
// pattern), so the edge bundle never tries to include fs, path or child_process.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./instrumentation-node.js');
  }
}
