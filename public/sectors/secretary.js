/* The Secretary sector: Today, Calendar, Briefs and the Secretary sector page, on real data.
   Port of the approved prototype (design/secretary/index.html v4.1). Routes:
     #/secretary/today                    Today
     #/secretary/mail/<id>                Today with that email's sheet open (notification links)
     #/secretary/task/<id>                Today with that to-do's sheet open
     #/secretary/calendar[/day|week|month][?date=YYYY-MM-DD]
     #/secretary/calendar/event/<id>      that event's sheet;  /ask/<id>: the "Going to …?" card
     #/secretary/briefs                   the list;  /briefs/<id|latest>: one brief
     #/secretary/sector                   the Secretary sector page (thread, board, tiles)
     #/secretary/thread                   the sector page with the conversation open (search links)
     #/secretary/board/<id>               the sector page with that board item open
     #/secretary/today?task=<id>          Today with that to-do open (brief and search links) */
import { renderToday, openItemByKey } from './secretary/today.js';
import { renderCalendar } from './secretary/calendar.js';
import { renderBriefs, renderBrief } from './secretary/briefs.js';
import { renderSector } from './secretary/sector.js';

export const SECRETARY = { thread: 'secretary', name: 'Secretary', chip: 'SE', lead: true, sector: 'secretary' };

export default {
  id: 'secretary',
  title: 'Secretary',
  nav: async ctx => [
    { path: 'secretary/today', label: 'Today', icon: 'list' },
    { path: 'secretary/calendar', label: 'Calendar', icon: 'cal' },
    { path: 'secretary/briefs', label: 'Briefs', icon: 'doc' },
    { path: 'secretary/sector', label: `${ctx.sectorName('secretary')} sector`, icon: 'people' },
  ],
  tab: { path: 'secretary/today', label: 'Today', icon: 'list' },
  render(el, path, ctx) {
    const [page, a, b] = path;
    if (page === 'calendar') return renderCalendar(el, ctx, a, b);
    if (page === 'briefs') return a ? renderBrief(el, ctx, a) : renderBriefs(el, ctx);
    if (page === 'sector' || page === 'thread' || page === 'board') return renderSector(el, ctx, { openThread: page === 'thread', boardId: page === 'board' ? a : null });
    const stop = renderToday(el, ctx);
    const task = page === 'task' ? a : ctx.route.query.get('task');
    if (page === 'mail' && a) openItemByKey(ctx, 'm:' + a);
    if (task) openItemByKey(ctx, 't:' + task);
    return stop;
  },
  talk: () => SECRETARY,
};
