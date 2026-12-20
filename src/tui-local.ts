// The foreground TUI owns a framework and a message store. A client attached
// over IPC receives formatted history and forwards commands to the resident.
export { continuesBody } from '@animalabs/context-manager';
export { audienceOf, storedInjectionMarkOf } from '@animalabs/agent-framework';
export { failureHint } from './failure-hint.js';
export { handleCommand, resetBranchState } from './commands.js';
export { recipeModel } from './recipe.js';
export { effectiveContextBudgetTokens } from './recipe-fit.js';
export { storedInjectionLabel } from './stored-injection.js';
export { speakerOf } from './speaker.js';
