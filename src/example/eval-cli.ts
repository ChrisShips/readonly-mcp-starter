// `npm run eval`: with no --url, the cases run against the example in this process.
import { runCli } from '../eval/cli';
import { exampleTarget } from './eval-target';

process.exitCode = await runCli(process.argv.slice(2), { local: exampleTarget });
