/* First-run setup: shown once, before the app, while the owner profile has no name yet
   (settings.setup_done is false). It asks for the owner's name and, optionally, a few lines
   about them for the agents and mail triage, and shows which optional services this box has
   (GET /api/features). Saving PATCHes /api/settings/app; the name and the "about" text can be
   changed later in Settings. */
import { h } from './dom.js';
import { api } from './api.js';

const SERVICES = [
  ['claude', 'Claude Code', 'Builder projects and the sector leads. Install Claude Code and sign in as the user the hub runs as.'],
  ['llm', 'Language model', 'Briefs, mail sorting and dates found in mail. Set HUB_LLM_URL (a local server or a hosted, OpenAI-compatible one).'],
  ['voice', 'Voice', 'Talk to the app. Needs HUB_STT_URL, HUB_LLM_URL and HUB_TTS_URL.'],
  ['mail', 'Mail', 'Gmail or IMAP, read-only, drafts only. Set HUB_MAIL=on and add an account (docs/mail.md).'],
];

/** Resolves once setup is done (at once if it already was). */
export function runSetup(settings, features) {
  if (settings.setup_done !== false) return Promise.resolve(settings);
  return new Promise(resolve => {
    const name = h('input', { class: 'f-in setup-in', maxlength: 40, autocomplete: 'given-name', placeholder: 'Your first name', 'aria-label': 'Your name' });
    const about = h('textarea', { class: 'f-in setup-ta', maxlength: 2000, rows: 4, 'aria-label': 'About you',
      placeholder: 'Optional. A few lines that help the agents, e.g. "I run a small bakery. Customer orders come in by email and matter most."' });
    const err = h('div', { class: 'setup-err', role: 'alert' });
    const go = h('button', { class: 'btn fill setup-go', type: 'submit' }, 'Start');
    const svc = h('ul', { class: 'setup-svc' }, SERVICES.map(([k, title, hint]) =>
      h('li', { class: features[k] ? 'on' : 'off' },
        h('b', { text: `${title}: ${features[k] ? 'ready' : 'off'}` }),
        features[k] ? null : h('span', { class: 'sub', text: hint }))));
    const form = h('form', { class: 'setup-card' },
      h('h1', { text: `Welcome to ${settings.box_name || 'Argos'}` }),
      h('p', { class: 'sub', text: 'Your own hub: tasks, calendar, files and Claude agents, on your own computer. First, who is it for?' }),
      h('label', { class: 'setup-l' }, 'Your name', name),
      h('label', { class: 'setup-l' }, 'About you', about),
      h('div', { class: 'setup-sec', text: 'On this box' }), svc,
      h('p', { class: 'sub', text: 'Optional services can be turned on later in ~/.config/argos/hub.env; then restart the hub.' }),
      err, go);
    const wrap = h('div', { class: 'setup', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Set up' }, form);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const n = name.value.trim();
      if (!n) { err.textContent = 'Please enter a name.'; name.focus(); return; }
      go.disabled = true; err.textContent = '';
      try {
        const s = await api('/api/settings/app', { method: 'PATCH', body: { user_name: n, user_about: about.value.trim() } });
        wrap.remove();
        resolve(s);
      } catch (x) {
        err.textContent = `Couldn’t save (${x.message}). Try again.`;
        go.disabled = false;
      }
    });
    document.body.append(wrap);
    name.focus();
  });
}
