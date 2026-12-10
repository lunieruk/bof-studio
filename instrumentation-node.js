// Node runtime only (see instrumentation.js): start the paid-render sweep at server start.
import { ensureSweeper } from './lib/bof/providers.js';

ensureSweeper();
