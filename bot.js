const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const REQUIRED_PACKAGES = ['discord.js', 'minecraft-server-util', 'dotenv'];

function ensureDependencies() {
    const missing = REQUIRED_PACKAGES.filter((name) => {
        try {
            require.resolve(name, { paths: [__dirname] });
            return false;
        } catch {
            return true;
        }
    });

    if (missing.length === 0) return;

    console.log(`Installing required dependencies: ${missing.join(', ')}`);
    const install = spawnSync('npm', [
        'install', '--no-save', '--no-package-lock', '--no-audit', '--no-fund',
        ...REQUIRED_PACKAGES
    ], { cwd: __dirname, stdio: 'inherit' });

    if (install.error || install.status !== 0) {
        console.error('Dependency installation failed.', install.error || '');
        process.exit(1);
    }

    console.log('Dependencies installed; restarting the bot.');
    const child = spawn(process.execPath, [__filename, ...process.argv.slice(2)], {
        cwd: __dirname,
        stdio: 'inherit',
        env: process.env
    });
    child.on('error', (error) => {
        console.error('Could not restart the bot:', error);
        process.exit(1);
    });
    process.exit(0);
}

ensureDependencies();

const dotenv = require('dotenv');
const { Client, EmbedBuilder, GatewayIntentBits, PermissionsBitField } = require('discord.js');
const { status: statusJava, statusBedrock } = require('minecraft-server-util');

const ENV_PATH = path.join(__dirname, '.env');
if (!fs.existsSync(ENV_PATH)) {
    throw new Error(`Missing .env file: ${ENV_PATH}`);
}
dotenv.config({ path: ENV_PATH });

function requiredEnv(name) {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Set ${name} in .env.`);
    return value;
}

function positiveNumberEnv(name, fallback) {
    const parsed = Number(process.env[name]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function booleanEnv(name, fallback) {
    const value = process.env[name];
    if (value === undefined || value.trim() === '') return fallback;
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes'].includes(normalized)) return true;
    if (['false', '0', 'no'].includes(normalized)) return false;
    throw new Error(`${name} must be true or false.`);
}

function buildServers() {
    const definitions = [
        { id: 'java-1', prefix: 'JAVA_1', enabledEnv: 'SERVER_1_ENABLED', fallbackName: 'Java Server 1', fallbackType: 'java' },
        { id: 'java-2', prefix: 'JAVA_2', enabledEnv: 'SERVER_2_ENABLED', fallbackName: 'Java Server 2', fallbackType: 'java' },
        { id: 'bedrock-1', prefix: 'BEDROCK_1', enabledEnv: 'SERVER_3_ENABLED', fallbackName: 'Bedrock Server', fallbackType: 'bedrock' }
    ];

    const servers = definitions.map(({ id, prefix, enabledEnv, fallbackName, fallbackType }) => {
        const type = (process.env[`${prefix}_TYPE`] || fallbackType).trim().toLowerCase();
        if (type !== 'java' && type !== 'bedrock') {
            throw new Error(`${prefix}_TYPE must be java or bedrock.`);
        }

        const host = requiredEnv(`${prefix}_HOST`);
        const port = Number(process.env[`${prefix}_PORT`] || (type === 'java' ? 25565 : 19132));
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`${prefix}_PORT must be an integer from 1 to 65535.`);
        }

        return {
            id,
            enabled: booleanEnv(enabledEnv, true),
            name: process.env[`${prefix}_NAME`]?.trim() || fallbackName,
            host,
            port,
            type,
            showPlayers: booleanEnv(`${prefix}_SHOW_PLAYERS`, true),
            showMotd: booleanEnv(`${prefix}_SHOW_MOTD`, true),
            iconUrl: process.env[`${prefix}_ICON_URL`]?.trim() || null
        };
    });

    const javaCount = servers.filter((server) => server.type === 'java').length;
    const bedrockCount = servers.filter((server) => server.type === 'bedrock').length;
    if (javaCount !== 2 || bedrockCount !== 1) {
        throw new Error('Configure exactly two Java servers and one Bedrock server.');
    }
    return servers;
}

const TOKEN = requiredEnv('DISCORD_TOKEN');
const CHANNEL_ID = requiredEnv('STATUS_CHANNEL_ID');
const UPDATE_INTERVAL_MS = Math.max(1, positiveNumberEnv('UPDATE_INTERVAL_MINUTES', 5)) * 60_000;
const CHECK_TIMEOUT_MS = positiveNumberEnv('CHECK_TIMEOUT_MS', 5_000);
const SERVERS = buildServers();
const FOOTERS = new Map(SERVERS.map((server) => [server.id, `mcstatusbot:${server.id}`]));
const LEGACY_FOOTERS = new Map(SERVERS.map((server) => [server.id, `kodari-minecraft-status:${server.id}`]));

const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages]
});

const statusMessages = new Map();
const lastSuccessfulChecks = new Map();
const lastOnlineStates = new Map();
let channel;
let messagesDiscovered = false;
let cycleRunning = false;
let updateTimer;

function truncate(value, maxLength) {
    const text = String(value ?? '');
    return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function readableMotd(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value.trim();
    if (typeof value.clean === 'string' && value.clean.trim()) return value.clean.trim();
    if (typeof value.raw === 'string') return value.raw.trim();
    return '';
}

function readPlayerNames(result) {
    const sample = result?.players?.sample;
    if (!Array.isArray(sample)) return [];
    return sample
        .map((player) => typeof player === 'string' ? player : player?.name)
        .filter((name) => typeof name === 'string' && name.trim())
        .map((name) => name.trim());
}

function numericValue(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

async function checkServer(server) {
    if (!server.enabled) return null;

    const startedAt = Date.now();
    try {
        const options = { timeout: CHECK_TIMEOUT_MS };
        const result = server.type === 'java'
            ? await statusJava(server.host, server.port, { ...options, enableSRV: false })
            : await statusBedrock(server.host, server.port, options);

        if (!result || !result.players) throw new Error('Invalid status response.');
        return {
            online: true,
            result,
            latency: numericValue(result.roundTripLatency) ?? (Date.now() - startedAt)
        };
    } catch (error) {
        console.warn(`[${server.name}] Status check failed: ${error.message}`);
        return { online: false, error };
    }
}

function formatCheckTime(date) {
    return new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).format(date).replace(/\\b(am|pm)\\b/i, (m) => m.toUpperCase()) + ' IST';
}

function parseCheckTime(value) {
    if (!value) return null;
    const iso = new Date(value);
    if (/^\\d{4}-\\d{2}-\\d{2}T/.test(value) && Number.isFinite(iso.getTime())) return iso;
    const m = String(value).match(/^(\\d{2}) ([A-Za-z]{3}) (\\d{4}), (\\d{2}):(\\d{2}) (AM|PM) IST$/i);
    if (!m) return null;
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const month = months.findIndex((v) => v.toLowerCase() === m[2].toLowerCase());
    if (month < 0) return null;
    let hour = Number(m[4]) % 12; if (m[6].toUpperCase() === 'PM') hour += 12;
    return new Date(Date.UTC(Number(m[3]), month, Number(m[1]), hour, Number(m[5])) - 330 * 60000);
}

function getServerIcon(server, status) {
    if (server.iconUrl) return { url: server.iconUrl, file: null };
    const favicon = status?.result?.favicon;
    if (typeof favicon !== 'string') return { url: null, file: null };
    const match = favicon.match(/^data:image\\/png;base64,([A-Za-z0-9+/=]+)$/i);
    if (!match) return { url: null, file: null };
    return { url: 'attachment://server-icon.png', file: { attachment: Buffer.from(match[1], 'base64'), name: 'server-icon.png' } };
}
function makeEmbed(server, status, checkedAt) {
    const online = status.online;
    const result = status.result;
    const lastCheck = online ? checkedAt : lastSuccessfulChecks.get(server.id);
    const count = online ? numericValue(result.players.online) : null;
    const max = online ? numericValue(result.players.max) : null;
    const version = online ? ((typeof result.version === 'string' ? result.version : result.version?.name) || 'Unknown') : 'Unavailable';
    const names = online ? readPlayerNames(result) : [];
    const playerText = !server.showPlayers ? 'Player list hidden' : !online ? 'Unavailable while offline' : names.length ? truncate(names.join(', '), 1024) : 'Not provided by server';
    const icon = getServerIcon(server, status);
    const iconUrl = icon.url;
    const embed = new EmbedBuilder()
        .setColor(online ? 0x35b56a : 0xe05252)
        .setAuthor({ name: (server.type === 'java' ? 'JAVA EDITION' : 'BEDROCK EDITION') + '  •  SERVER STATUS', ...(iconUrl ? { iconURL: iconUrl } : {}) })
        .setTitle(truncate(server.name, 256))
        .setDescription((online ? '🟢 **ONLINE**' : '🔴 **OFFLINE**') + '\\n' + '`' + server.host + ':' + server.port + '`')
        .addFields(
            { name: '👥  PLAYERS', value: online && count !== null && max !== null ? '**' + count + '** / ' + max : '—', inline: true },
            { name: '🧩  VERSION', value: truncate(version, 1024), inline: true }
        );
    if (server.showPlayers) embed.addFields({ name: 'ONLINE PLAYERS', value: playerText, inline: false });
    if (server.showMotd) {
        const motd = online ? readableMotd(result.motd) : '';
        embed.addFields({ name: 'SERVER MESSAGE', value: truncate(motd || (online ? 'No server message provided' : 'Server is unreachable'), 1024), inline: false });
    }
    embed.addFields({ name: 'LAST SUCCESSFUL CHECK', value: lastCheck ? formatCheckTime(lastCheck) : 'No successful check yet', inline: false });
    if (iconUrl) embed.setThumbnail(iconUrl);
    embed.setFooter({ text: FOOTERS.get(server.id) });
    return { embed: embed, files: icon.file ? [icon.file] : [] };
}
function footerId(message) {
    for (const server of SERVERS) {
        if (message.embeds?.some((embed) => (embed.footer?.text === FOOTERS.get(server.id) || embed.footer?.text === LEGACY_FOOTERS.get(server.id)))) {
            return server.id;
        }
    }
    return null;
}

function embedField(message, name) {
    const embed = message.embeds?.find((item) => footerId({ embeds: [item] }));
    return embed?.fields?.find((field) => field.name === name)?.value;
}

async function discoverStatusMessages() {
    const found = new Map(SERVERS.map((server) => [server.id, []]));

    // The status channel is dedicated to these embeds. Checking the newest
    // messages is enough for recovery and avoids paging through years of history.
    const page = await channel.messages.fetch({ limit: 100 });

    for (const message of page.values()) {
        if (message.author?.id !== client.user.id) continue;
        const id = footerId(message);
        if (id) found.get(id).push(message);
    }

    for (const server of SERVERS) {
        const matches = found.get(server.id).sort((a, b) => b.createdTimestamp - a.createdTimestamp);
        if (matches.length === 0) continue;

        const [current, ...duplicates] = matches;
        statusMessages.set(server.id, current);
        const lastSuccessText = embedField(current, 'LAST SUCCESSFUL CHECK') || embedField(current, 'Last successful check (UTC)');
        const lastSuccessDate = parseCheckTime(lastSuccessText);
        if (lastSuccessDate) lastSuccessfulChecks.set(server.id, lastSuccessDate);
        const savedStatus = embedField(current, 'Status');
        if (savedStatus) lastOnlineStates.set(server.id, savedStatus.includes('Online'));

        await Promise.allSettled(duplicates.map((duplicate) => duplicate.delete()));
        if (duplicates.length > 0) {
            console.warn(`[${server.name}] Removed ${duplicates.length} duplicate status message(s).`);
        }
    }

    messagesDiscovered = true;
    console.log('Recovered existing status messages from the configured channel.');
}

function isUnknownMessage(error) {
    return Number(error?.code ?? error?.rawError?.code) === 10008;
}

async function upsertMessage(server, embed, files = []) {
    if (!server.enabled) return;

    const existing = statusMessages.get(server.id);
    if (!existing) {
        const created = await channel.send({ embeds: [embed], files });
        statusMessages.set(server.id, created);
        console.log(`[${server.name}] Created status message.`);
        return;
    }

    const currentEmbed = existing.embeds?.[0];
    if (existing.embeds?.length === 1 && currentEmbed &&
        JSON.stringify(currentEmbed.toJSON()) === JSON.stringify(embed.toJSON())) {
        return;
    }

    try {
        const updated = await existing.edit({ embeds: [embed], files, attachments: [] });
        statusMessages.set(server.id, updated);
    } catch (error) {
        if (!isUnknownMessage(error)) throw error;
        statusMessages.delete(server.id);
        const recreated = await channel.send({ embeds: [embed], files });
        statusMessages.set(server.id, recreated);
        console.log(`[${server.name}] Recreated its deleted status message.`);
    }
}

async function updateOneServer(server) {
    if (!server.enabled) return;

    const status = await checkServer(server);
    if (!status) return;
    const checkedAt = new Date();

    if (status.online) lastSuccessfulChecks.set(server.id, checkedAt);

    const previousState = lastOnlineStates.get(server.id);
    if (previousState !== undefined && previousState !== status.online) {
        console.log(`[${server.name}] ${status.online ? 'Recovered and is online.' : 'Went offline.'}`);
    }
    lastOnlineStates.set(server.id, status.online);

    const built = makeEmbed(server, status, checkedAt);
    await upsertMessage(server, built.embed, built.files);
}

async function removeDisabledStatusMessage(server) {
    const existing = statusMessages.get(server.id);
    if (!existing) return;

    try {
        await existing.delete();
        console.log(`[${server.name}] Deleted status message because monitoring is disabled.`);
    } catch (error) {
        if (!isUnknownMessage(error)) throw error;
    }
    statusMessages.delete(server.id);
}

async function runStatusCycle() {
    if (cycleRunning) return;
    cycleRunning = true;

    try {
        if (!channel) {
            console.log(`Fetching configured Discord status channel ${CHANNEL_ID}...`);
            channel = await client.channels.fetch(CHANNEL_ID);

            if (!channel?.isTextBased() || !channel.messages) {
                throw new Error('STATUS_CHANNEL_ID must point to an accessible Discord text channel.');
            }

            if (channel.guild && typeof channel.permissionsFor === 'function') {
                const permissions = channel.permissionsFor(client.user);
                const requiredPermissions = [
                    ['ViewChannel', PermissionsBitField.Flags.ViewChannel],
                    ['SendMessages', PermissionsBitField.Flags.SendMessages],
                    ['EmbedLinks', PermissionsBitField.Flags.EmbedLinks],
                    ['ReadMessageHistory', PermissionsBitField.Flags.ReadMessageHistory]
                ];
                const missing = requiredPermissions
                    .filter(([, flag]) => !permissions?.has(flag))
                    .map(([name]) => name);

                if (missing.length > 0) {
                    throw new Error(
                        `The bot is missing channel permissions: ${missing.join(', ')}. ` +
                        'Grant these permissions to the bot in the configured status channel. ' +
                        'ReadMessageHistory is required to recover existing status messages without duplicates.'
                    );
                }
            }

            console.log(`Status channel found: #${channel.name ?? 'unknown'} (${CHANNEL_ID}).`);
        }

        if (!messagesDiscovered) {
            console.log('Checking recent channel history for existing status messages...');
            await discoverStatusMessages();
        }
        await Promise.allSettled(SERVERS.map((server) => server.enabled
            ? updateOneServer(server)
            : removeDisabledStatusMessage(server)));
    } catch (error) {
        const code = error?.code ?? error?.rawError?.code;
        const status = error?.status ?? error?.httpStatus;
        console.error(
            'Status update cycle failed:',
            error?.message ?? error,
            code ? `(Discord/API code: ${code})` : '',
            status ? `(HTTP status: ${status})` : ''
        );
    } finally {
        cycleRunning = false;
    }
}

client.once('clientReady', () => {
    console.log(`Connected as ${client.user.tag}.`);
    console.log(`Monitoring ${SERVERS.filter((server) => server.enabled).length} enabled server(s); update interval: ${UPDATE_INTERVAL_MS / 60_000} minute(s).`);
    console.log('KODARI_READY');
    void runStatusCycle();
    updateTimer = setInterval(() => void runStatusCycle(), UPDATE_INTERVAL_MS);
});

client.on('messageDelete', (message) => {
    for (const [id, tracked] of statusMessages) {
        if (tracked.id === message.id) {
            statusMessages.delete(id);
            console.log(`[${id}] Status message was deleted; it will be recreated on the next check.`);
            break;
        }
    }
});

client.on('error', (error) => console.error('Discord client error:', error));
client.on('shardError', (error) => console.error('Discord gateway shard error:', error));
process.on('unhandledRejection', (error) => console.error('Unhandled promise rejection:', error));

function shutdown(signal) {
    console.log(`Received ${signal}; shutting down.`);
    if (updateTimer) clearInterval(updateTimer);
    client.destroy();
    process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

client.login(TOKEN).catch((error) => {
    console.error('Discord login failed:', error);
    process.exitCode = 1;
});