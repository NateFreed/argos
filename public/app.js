/* The app: one PWA, plain ES modules, no build step. The shell (core/shell.js) routes
   #/<sector>/<path…> to public/sectors/<sector>.js; see core/README.md for the contract. */
import { start } from './core/shell.js';
import { iconHtml } from './core/icons.js';

document.getElementById('fab').innerHTML = iconHtml('mic', 26, 2);
document.getElementById('side-mic').innerHTML = iconHtml('mic', 22, 2);
start().catch(e => {
  console.error(e);
  document.getElementById('content').textContent = `The app couldn’t start: ${e.message || e}`;
});
