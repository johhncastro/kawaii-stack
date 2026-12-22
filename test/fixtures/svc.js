// Dummy service for tests, driven by argv flags.

import http from 'node:http';

const flag = name => {
  const i = process.argv.indexOf('--' + name);
  return i < 0 ? null : process.argv[i + 1];
};

if (flag('print') !== null) console.log(flag('print'));

if (flag('http') !== null) {
  const skip = Number(flag('skip-request'));
  let requests = 0;
  http.createServer((req, res) => {
    if (++requests !== skip) res.end('ok');
  }).listen(Number(flag('http')), '127.0.0.1');
}

if (flag('spam') !== null) {
  const perTick = Number(flag('spam'));
  const pad = flag('pad') === null ? '' : ' '.padEnd(Number(flag('pad')), 'x');
  let n = 0;
  setInterval(() => {
    for (let i = 0; i < perTick; i++) console.log('line ' + ++n + pad);
  }, 10);
}

if (flag('exit-after') !== null) setTimeout(() => process.exit(1), Number(flag('exit-after')));

setInterval(() => {}, 1 << 30); // otherwise stay alive
