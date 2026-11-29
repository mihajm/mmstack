#!/usr/bin/env node
import { main } from './lib/why';

process.exitCode = await main(process.argv.slice(2), process.cwd());
