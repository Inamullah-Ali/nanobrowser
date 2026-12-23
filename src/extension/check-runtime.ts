import './panel';
import { listenForPanels } from './panel-port';
import { RunManager } from './run-manager';
import { listenForSelections } from './selection';

export const runManager = new RunManager();
listenForPanels(runManager);
listenForSelections(runManager);
void runManager.restore().catch(error => console.error('[runs] restore failed', error));
