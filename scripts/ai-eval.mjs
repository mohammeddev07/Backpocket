// A Node that can't run TypeScript rejects ai-eval.ts before any line of it
// runs, so the version check has to sit in plain JavaScript.
if (process.features.typescript) {
  await (await import('./ai-eval.ts')).main();
} else {
  console.log(`This needs Node 22.18 or newer, and you have ${process.version}.`);
  process.exitCode = 1;
}
