'use strict';

const net = require('node:net');

function encodeVarInt(value) {
    const bytes = [];
    let number = value >>> 0;
    do {
        let byte = number & 0x7f;
        number >>>= 7;
        if (number !== 0) byte |= 0x80;
        bytes.push(byte);
    } while (number !== 0);
    return Buffer.from(bytes);
}

function encodeString(value) {
    const data = Buffer.from(value, 'utf8');
    return Buffer.concat([encodeVarInt(data.length), data]);
}

function framePacket(payload) {
    return Buffer.concat([encodeVarInt(payload.length), payload]);
}

function buildHandshake(host, port, protocolVersion) {
    const payload = Buffer.concat([
        encodeVarInt(0x00),
        encodeVarInt(protocolVersion),
        encodeString(host),
        Buffer.from([(port >>> 8) & 0xff, port & 0xff]),
        encodeVarInt(2) // Login state
    ]);
    return framePacket(payload);
}

function buildLoginStart(username = 'WakeBot') {
    const zeroUuid = Buffer.alloc(16);
    const payload = Buffer.concat([
        encodeVarInt(0x00),
        encodeString(username),
        zeroUuid
    ]);
    return framePacket(payload);
}

function wakeMinecraftServer({
    host,
    port,
    protocolVersion = 767,
    username = 'WakeBot',
    holdMs = 15_000,
    connectTimeoutMs = 8_000
}) {
    if (!host || typeof host !== 'string') throw new TypeError('A Minecraft hostname is required.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('Port must be between 1 and 65535.');
    if (!Number.isInteger(protocolVersion) || protocolVersion < 0) throw new RangeError('Protocol version must be a non-negative integer.');

    return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host, port });
        let settled = false;
        let holdTimer;
        let connectTimer;
        let connected = false;

        const cleanupTimers = () => {
            clearTimeout(holdTimer);
            clearTimeout(connectTimer);
        };

        const fail = (error) => {
            if (settled) return;
            settled = true;
            cleanupTimers();
            socket.destroy();
            reject(error);
        };

        socket.setNoDelay(true);
        socket.once('error', fail);

        connectTimer = setTimeout(() => {
            const error = new Error('Minecraft wake connection timed out.');
            error.code = 'ETIMEDOUT';
            fail(error);
        }, connectTimeoutMs);

        socket.once('connect', () => {
            connected = true;
            clearTimeout(connectTimer);

            const packets = Buffer.concat([
                buildHandshake(host, port, protocolVersion),
                buildLoginStart(username)
            ]);

            socket.write(packets, (error) => {
                if (error) return fail(error);
                holdTimer = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    cleanupTimers();
                    socket.end();
                    resolve({ connected: true, heldMs: holdMs });
                }, holdMs);
            });
        });

        socket.once('close', () => {
            if (settled) return;
            cleanupTimers();
            settled = true;
            if (connected) {
                // Some wake proxies close the login socket themselves; the
                // initial TCP connection and packet write were still accepted.
                resolve({ connected: true, closedByRemote: true, heldMs: 0 });
            } else {
                reject(new Error('Socket closed before connecting.'));
            }
        });
    });
}

module.exports = { wakeMinecraftServer };
