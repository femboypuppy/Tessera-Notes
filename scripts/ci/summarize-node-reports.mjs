import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';

const reportDirectory = 'reports';
const summaryDirectory = 'diagnostic-summary';
const [serverExitCode, fullSuiteExitCode] = process.argv.slice(2).map(Number);
const reports = [];

try {
  for (const filename of await readdir(reportDirectory)) {
    if (!filename.endsWith('.json')) continue;

    try {
      const report = JSON.parse(await readFile(`${reportDirectory}/${filename}`, 'utf8'));
      const header = report.header ?? {};
      reports.push({
        event: typeof header.event === 'string' ? header.event : null,
        nodeVersion: typeof header.nodejsVersion === 'string' ? header.nodejsVersion : null,
        arch: typeof header.arch === 'string' ? header.arch : null,
        platform: typeof header.platform === 'string' ? header.platform : null,
        moduleAbi: typeof header.componentVersions?.modules === 'string'
          ? header.componentVersions.modules
          : null,
        fatalErrorPresent: Boolean(report.javascriptStack?.message || report.nativeStack),
      });
    } catch {
      reports.push({ parseError: true });
    }
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

await mkdir(summaryDirectory, { recursive: true });
await writeFile(
  `${summaryDirectory}/summary.json`,
  `${JSON.stringify({ serverExitCode, fullSuiteExitCode, reports }, null, 2)}\n`,
);
await rm(reportDirectory, { recursive: true, force: true });
