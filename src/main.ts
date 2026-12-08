import { Roster } from './http/identity.js';
import { makeServer } from './http/server.js';
import { Desk } from './state/journal.js';

const rosterPath = process.env.FLEX_ROSTER;
if (!rosterPath) throw new Error('请通过 FLEX_ROSTER 指定本地演练名册');
const roster = Roster.fromFile(rosterPath);
const port = Number(process.env.PORT ?? 7200);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 须为有效端口');
const desk = new Desk(process.env.FLEX_DATABASE ?? 'flex-office.sqlite');
const server = makeServer(desk,roster);
server.listen(port,'127.0.0.1',() => console.log('演练工作台已在本地监听，端口 ' + port));

function shutdown() {
  server.close(error => {
    desk.close();
    if (error) { console.error(error.message); process.exitCode=1; }
  });
}

process.once('SIGINT',shutdown);
process.once('SIGTERM',shutdown);
