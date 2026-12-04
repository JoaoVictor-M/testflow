// Servidor SMTP sintético em memória e certificados gerados na hora (nenhuma chave no repositório).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');

// CA própria e certificado de servidor para 127.0.0.1 assinado por ela. `caFile` vale até `cleanup`.
const createCertificates = () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'smtp-tls-'));
    const file = (name) => path.join(directory, name);
    const openssl = (...args) => execFileSync('openssl', args, { stdio: 'ignore' });
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=TestFlow Test CA',
        '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', file('ca.key'), '-out', file('ca.pem'));
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1',
        '-keyout', file('key.pem'), '-out', file('server.csr'));
    fs.writeFileSync(file('san.cnf'), 'subjectAltName=IP:127.0.0.1\n'); // eslint-disable-line security/detect-non-literal-fs-filename
    openssl('x509', '-req', '-days', '1', '-in', file('server.csr'), '-CA', file('ca.pem'), '-CAkey', file('ca.key'),
        '-CAcreateserial', '-extfile', file('san.cnf'), '-out', file('cert.pem'));
    return {
        key: fs.readFileSync(file('key.pem')), // eslint-disable-line security/detect-non-literal-fs-filename
        cert: fs.readFileSync(file('cert.pem')), // eslint-disable-line security/detect-non-literal-fs-filename
        caFile: file('ca.pem'),
        cleanup: () => fs.rmSync(directory, { recursive: true, force: true })
    };
};

const reply = (command, { startTls, secured, rejectAuth }) => {
    if (/^EHLO/i.test(command)) {
        const extensions = [startTls && !secured ? 'STARTTLS' : null, 'AUTH PLAIN'].filter(Boolean);
        return ['250-smtp.test', ...extensions.map((name, index) => `250${index === extensions.length - 1 ? ' ' : '-'}${name}`)].join('\r\n');
    }
    if (/^AUTH/i.test(command)) return rejectAuth ? '535 5.7.8 Authentication failed' : '235 2.7.0 Accepted';
    if (/^DATA/i.test(command)) return '354 Go ahead';
    // Só chega aqui quando o servidor não oferece STARTTLS.
    if (/^STARTTLS/i.test(command)) return '502 5.5.1 Not implemented';
    if (/^QUIT/i.test(command)) return '221 Bye';
    return '250 OK';
};

// `commands` guarda cada comando recebido e se ele chegou cifrado.
const startSmtpServer = async ({ certificates, startTls = true, rejectAuth = false }) => {
    const commands = [];
    const sockets = new Set();

    const converse = (socket, secured) => {
        let buffer = '';
        let readingData = false;
        const onData = (chunk) => {
            buffer += chunk.toString();
            let end = buffer.indexOf('\r\n');
            while (end !== -1) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 2);
                end = buffer.indexOf('\r\n');
                if (readingData) {
                    if (line === '.') {
                        readingData = false;
                        socket.write('250 Queued\r\n');
                    }
                    continue;
                }
                commands.push({ line, secured });
                if (/^STARTTLS/i.test(line) && startTls) {
                    socket.removeListener('data', onData);
                    socket.write('220 Ready\r\n');
                    const upgraded = new tls.TLSSocket(socket, { isServer: true, ...certificates });
                    upgraded.on('error', () => {});
                    converse(upgraded, true);
                    return;
                }
                readingData = /^DATA/i.test(line);
                socket.write(`${reply(line, { startTls, secured, rejectAuth })}\r\n`);
            }
        };
        socket.on('data', onData);
    };

    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        converse(socket, false);
        socket.write('220 smtp.test ESMTP\r\n');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    return {
        port: server.address().port,
        commands,
        close: () => {
            for (const socket of sockets) socket.destroy();
            return new Promise((resolve) => server.close(resolve));
        }
    };
};

module.exports = { createCertificates, startSmtpServer };
