// Runs once when the Next.js server starts. Starts the background sweep that collects paid renders
// (kie Omni and fal) whose page was closed or whose server restarted, so they are saved even when
// nobody opens the studio after a restart. fal keeps a finished result for only about an hour.
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { ensureSweeper } = await import('./lib/bof/providers.js');
  ensureSweeper();
}
