const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 1245;
const ROOT = path.join(__dirname, 'melosik');
fs.mkdirSync(ROOT, { recursive: true });

const MIME = {
    '.json': 'application/json; charset=utf-8',
    '.zip': 'application/zip',
    '.exe': 'application/octet-stream',
    '.msi': 'application/octet-stream'
};

const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    if (!cleanUrl.startsWith('/melosik/')) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found. Use /melosik/update.json');
        return;
    }
    const rel = path.normalize(cleanUrl.slice('/melosik/'.length)).replace(/^(\.\.[/\\])+/, '');
    const filePath = path.join(ROOT, rel);
    if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('File not found');
        return;
    }
    const stat = fs.statSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': 'no-cache'
    });
    fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`Melosik Pro Update Server running on http://0.0.0.0:${PORT}/melosik/`);
});
