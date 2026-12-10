// Pulls the live transcript from the devin-ssh local API into data.js for snap.html
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const sess = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.devin/devin-ssh/session.json'), 'utf8'));
const chars = Number(process.argv[2] || 30000);

http.get({
  host: '127.0.0.1', port: sess.port, path: `/transcript?chars=${chars}`,
  headers: { Authorization: `Bearer ${sess.token}` },
}, (res) => {
  let body = '';
  res.on('data', (d) => (body += d));
  res.on('end', () => {
    const text = JSON.parse(body).result.text;
    fs.writeFileSync(
      path.join(__dirname, 'data.js'),
      'window.TRANSCRIPT = ' + JSON.stringify(text) + ';\n',
    );
    console.log(`data.js written: ${text.length} chars`);
  });
}).on('error', (e) => { console.error(e.message); process.exit(1); });
