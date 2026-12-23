const fs = require('node:fs');
const path = require('node:path');

const dotenv = require('dotenv');
const { Client, EmbedBuilder, GatewayIntentBits, MessageFlags, PermissionsBitField } = require('discord.js');
const { status: statusJava } = require('minecraft-server-util');
const { wakeMinecraftServer } = require('./wake');
const { SlashCommandBuilder } = require('discord.js');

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
        { id: 'java-1', prefix: 'JAVA_1', enabledEnv: 'SERVER_1_ENABLED', fallbackName: 'Java Server 1' },
        { id: 'java-2', prefix: 'JAVA_2', enabledEnv: 'SERVER_2_ENABLED', fallbackName: 'Java Server 2' }
    ];

    const servers = definitions.map(({ id, prefix, enabledEnv, fallbackName }) => {
        const host = requiredEnv(`${prefix}_HOST`);
        const port = Number(process.env[`${prefix}_PORT`] || 25565);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`${prefix}_PORT must be an integer from 1 to 65535.`);
        }

        return {
            id,
            enabled: booleanEnv(enabledEnv, true),
            name: process.env[`${prefix}_NAME`]?.trim() || fallbackName,
            host,
            port,
            type: 'java',
            showPlayers: booleanEnv(`${prefix}_SHOW_PLAYERS`, true),
            showMotd: booleanEnv(`${prefix}_SHOW_MOTD`, true),
            iconUrl: process.env[`${prefix}_ICON_URL`]?.trim() || null
        };
    });

    return servers;
}

const TOKEN = requiredEnv('DISCORD_TOKEN');
const CHANNEL_ID = requiredEnv('STATUS_CHANNEL_ID');
const UPDATE_INTERVAL_MS = Math.max(1, positiveNumberEnv('UPDATE_INTERVAL_MINUTES', 5)) * 60_000;
const CHECK_TIMEOUT_MS = positiveNumberEnv('CHECK_TIMEOUT_MS', 5_000);
const WAKE_ENABLED = booleanEnv('WAKE_ENABLED', false);
const WAKE_GUILD_ID = WAKE_ENABLED ? requiredEnv('WAKE_GUILD_ID') : null;
const WAKE_HOST = WAKE_ENABLED ? requiredEnv('WAKE_HOST') : null;
const WAKE_PORT = WAKE_ENABLED ? Number(process.env.WAKE_PORT || 25565) : null;
const WAKE_PROTOCOL_VERSION = WAKE_ENABLED ? Number(process.env.WAKE_PROTOCOL_VERSION || 767) : null;
if (WAKE_ENABLED && (!Number.isInteger(WAKE_PORT) || WAKE_PORT < 1 || WAKE_PORT > 65535)) {
    throw new Error('WAKE_PORT must be an integer from 1 to 65535.');
}
if (WAKE_ENABLED && (!Number.isInteger(WAKE_PROTOCOL_VERSION) || WAKE_PROTOCOL_VERSION < 0)) {
    throw new Error('WAKE_PROTOCOL_VERSION must be a non-negative integer.');
}
const WAKE_COOLDOWN_MS = 60_000;
let lastWakeAt = 0;
let wakeInProgress = false;
const SERVERS = buildServers();
const SERVER_BY_ID = new Map(SERVERS.map((server) => [server.id, server]));
const VOICE_STATUS_CHANNEL_ID = process.env.STATUS_VOICE_CHANNEL_ID?.trim() || null;
const VOICE_PLAYERS_CHANNEL_ID = process.env.PLAYERS_VOICE_CHANNEL_ID?.trim() || null;
const VOICE_STATUS_SERVER_ID = (process.env.STATUS_VOICE_SERVER || 'java-1').trim();
const VOICE_PLAYERS_SERVER_ID = (process.env.PLAYERS_VOICE_SERVER || 'java-1').trim();
for (const [setting, serverId] of [['STATUS_VOICE_SERVER', VOICE_STATUS_SERVER_ID], ['PLAYERS_VOICE_SERVER', VOICE_PLAYERS_SERVER_ID]]) {
    if (!SERVER_BY_ID.has(serverId)) throw new Error(`${setting} must be one of: ${[...SERVER_BY_ID.keys()].join(', ')}.`);
}
const FOOTERS = new Map(SERVERS.map((server) => [server.id, `mcstatusbot:${server.id}`]));
const LEGACY_FOOTERS = new Map(SERVERS.map((server) => [server.id, `kodari-minecraft-status:${server.id}`]));

const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages]
});

const statusMessages = new Map();
const lastSuccessfulChecks = new Map();
const lastOnlineStates = new Map();
const latestStatuses = new Map();
const voiceChannels = new Map();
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
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

async function checkServer(server) {
    if (!server.enabled) return null;

    try {
        const options = { timeout: CHECK_TIMEOUT_MS };
        const result = await statusJava(server.host, server.port, { ...options, enableSRV: false });

        if (!result || !result.players) throw new Error('Invalid status response.');
        const maxPlayers = numericValue(result.players.max);
        return { online: true, sleeping: maxPlayers === 0, result };
    } catch (error) {
        console.warn(`[${server.name}] Status check failed: ${error.message}`);
        return { online: false, error };
    }
}

function formatCheckTime(date) {
    return new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).format(date).replace(/\b(am|pm)\b/i, (m) => m.toUpperCase()) + ' IST';
}

function parseCheckTime(value) {
    if (!value) return null;
    const iso = new Date(value);
    if (/^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(iso.getTime())) return iso;
    const m = String(value).match(/^(\d{2}) ([A-Za-z]{3}) (\d{4}), (\d{2}):(\d{2}) (AM|PM) IST$/i);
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
    const match = favicon.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/i);
    if (!match) return { url: null, file: null };
    return { url: 'attachment://server-icon.png', file: { attachment: Buffer.from(match[1], 'base64'), name: 'server-icon.png' } };
}
function makeEmbed(server, status, checkedAt) {
    const online = status.online;
    const sleeping = online && status.sleeping === true;
    const result = status.result;
    const lastCheck = online ? checkedAt : lastSuccessfulChecks.get(server.id);
    const count = online ? numericValue(result.players.online) : null;
    const max = online ? numericValue(result.players.max) : null;
    const version = online ? ((typeof result.version === 'string' ? result.version : result.version?.name) || 'Unknown') : 'Unavailable';
    const names = online ? readPlayerNames(result) : [];
    const playerText = !server.showPlayers ? 'Player list hidden' : !online ? 'Unavailable while offline' : sleeping ? 'Not available while sleeping' : names.length ? truncate(names.join(', '), 1024) : 'Not provided by server';
    const icon = getServerIcon(server, status);
    const iconUrl = icon.url;
    const embed = new EmbedBuilder()
        .setColor(sleeping ? 0xf0b232 : online ? 0x35b56a : 0xe05252)
        .setAuthor({ name: '☕ JAVA EDITION  •  📡 SERVER STATUS', ...(iconUrl ? { iconURL: iconUrl } : {}) })
        .setTitle('🎮  ' + truncate(server.name, 250))
        .setDescription((sleeping ? '🟡 **SLEEPING**' : online ? '🟢 **ONLINE**' : '🔴 **OFFLINE**') + '\n' + '🌐  `' + server.host + ':' + server.port + '`')
        .addFields(
            { name: '👥  PLAYER COUNT', value: !online || sleeping ? 'N/A' : count !== null && max !== null ? '**' + count + '** / ' + max : '—', inline: true },
            { name: '🧩  VERSION', value: truncate(version, 1024), inline: true }
        );
    if (server.showPlayers) embed.addFields({ name: '🧑‍🤝‍🧑  ONLINE PLAYERS', value: playerText, inline: false });
    if (server.showMotd) {
        const motd = online ? readableMotd(result.motd) : '';
        embed.addFields({ name: '💬  SERVER MESSAGE', value: truncate(motd || (online ? 'No server message provided' : 'Server is unreachable'), 1024), inline: false });
    }
    embed.addFields({ name: '🕒  LAST SUCCESSFUL CHECK', value: lastCheck ? formatCheckTime(lastCheck) : 'No successful check yet', inline: false });
    if (sleeping) embed.addFields({ name: '💤  SERVER SLEEPING', value: 'Join to wake it up!', inline: false });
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
        const savedDescription = current.embeds?.[0]?.description || '';
        if (savedDescription) {
            const savedState = savedDescription.includes('🟡 **SLEEPING**')
                ? 'sleeping'
                : savedDescription.includes('🟢 **ONLINE**')
                    ? 'online'
                    : 'offline';
            lastOnlineStates.set(server.id, savedState);
        }

        await Promise.allSettled(duplicates.map((duplicate) => duplicate.delete()));
        if (duplicates.length > 0) {
            console.warn(`[${server.name}] Removed ${duplicates.length} duplicate status message(s).`);
        }
    }

    messagesDiscovered = true;
    const recoveredCount = [...statusMessages.keys()].length;
    if (recoveredCount > 0) {
        console.log(`Recovered ${recoveredCount} existing status message(s) from the configured channel.`);
    } else {
        console.log('No existing status messages found. New status messages will be created.');
    }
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
    if (!server.enabled) {
        latestStatuses.set(server.id, null);
        return;
    }

    const status = await checkServer(server);
    if (!status) return;
    latestStatuses.set(server.id, status);
    const checkedAt = new Date();

    if (status.online) lastSuccessfulChecks.set(server.id, checkedAt);

    const currentState = !status.online ? 'offline' : status.sleeping ? 'sleeping' : 'online';
    const previousState = lastOnlineStates.get(server.id);
    if (previousState !== undefined && previousState !== currentState) {
        console.log(`[${server.name}] State changed: ${previousState} -> ${currentState}.`);
    }
    lastOnlineStates.set(server.id, currentState);

    const built = makeEmbed(server, status, checkedAt);
    await upsertMessage(server, built.embed, built.files);
}

function isRetryableDiscordError(error) {
    const code = error?.code ?? error?.rawError?.code;
    const status = Number(error?.status ?? error?.httpStatus);
    return ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'].includes(code) ||
        [429, 500, 502, 503, 504].includes(status);
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameVoiceChannel(cacheKey, channelId, desiredName) {
    if (!channelId) return { changed: false, name: null };

    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            // Fetch fresh data so a stale discord.js cache cannot hide a missed rename.
            const voiceChannel = await client.channels.fetch(channelId, { force: true });
            if (!voiceChannel?.isVoiceBased?.()) {
                throw new Error(`${cacheKey} must point to an accessible Discord voice channel.`);
            }

            if (voiceChannel.name === desiredName) {
                return { changed: false, name: voiceChannel.name };
            }

            await voiceChannel.setName(desiredName, 'Minecraft server status bot update');

            // Confirm the rename against Discord rather than trusting the local object.
            const confirmedChannel = await client.channels.fetch(channelId, { force: true });
            if (confirmedChannel?.name === desiredName) {
                return { changed: true, name: confirmedChannel.name };
            }

            if (attempt < 3) {
                console.warn(`[${cacheKey}] Discord did not confirm the requested name (attempt ${attempt}/3); checking again.`);
                await wait(attempt * 1_000);
                continue;
            }

            throw new Error(`Rename was accepted but verification still returned "${confirmedChannel?.name ?? 'unknown'}".`);
        } catch (error) {
            if (attempt < 3 && isRetryableDiscordError(error)) {
                const delay = attempt * 1_000;
                console.warn(`[${cacheKey}] Temporary Discord failure (attempt ${attempt}/3); retrying in ${delay}ms:`, error?.message ?? error);
                await wait(delay);
                continue;
            }
            throw error;
        }
    }

    throw new Error('Voice channel update exhausted its retry attempts.');
}

async function updateVoiceChannels() {
    // Take one snapshot so both names always represent the same completed status cycle.
    const statusServer = SERVER_BY_ID.get(VOICE_STATUS_SERVER_ID);
    const playersServer = SERVER_BY_ID.get(VOICE_PLAYERS_SERVER_ID);
    const status = latestStatuses.get(statusServer.id);
    const playersStatus = latestStatuses.get(playersServer.id);
    const targets = [];

    if (VOICE_STATUS_CHANNEL_ID) {
        const label = !statusServer.enabled ? '⚪ Disabled' : !status ? '⚪ Checking' : !status.online ? '🔴 Offline' : status.sleeping ? '🟡 Sleeping' : '🟢 Online';
        targets.push({
            key: 'Status voice channel',
            id: VOICE_STATUS_CHANNEL_ID,
            name: `Status: ${label}`
        });
    }

    if (VOICE_PLAYERS_CHANNEL_ID) {
        let label = '—';
        if (playersServer.enabled && playersStatus) {
            if (!playersStatus.online || playersStatus.sleeping) label = 'N/A';
            else {
                const count = numericValue(playersStatus.result?.players?.online);
                label = count === null ? '—' : String(count);
            }
        }
        targets.push({
            key: 'Players voice channel',
            id: VOICE_PLAYERS_CHANNEL_ID,
            name: `Players: ${label}`
        });
    }

    // Start both REST updates together. A failure in one never blocks the other.
    const results = await Promise.allSettled(
        targets.map((target) => renameVoiceChannel(target.key, target.id, target.name))
    );

    results.forEach((result, index) => {
        const target = targets[index];
        if (result.status === 'fulfilled') {
            const action = result.value.changed ? 'Updated and verified' : 'Already current';
            console.log(`[${target.key}] ${action}: ${target.name}`);
            return;
        }

        const error = result.reason;
        console.error(`[${target.key}] Failed to apply "${target.name}":`, error?.message ?? error);
        if (error?.code || error?.rawError?.code) {
            console.error(`[${target.key}] Discord/API code:`, error.code ?? error.rawError.code);
        }
    });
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
        await Promise.all(SERVERS.map(async (server) => {
            try {
                if (server.enabled) {
                    await updateOneServer(server);
                } else {
                    latestStatuses.set(server.id, null);
                    await removeDisabledStatusMessage(server);
                }
            } catch (error) {
                console.error(`[${server.name}] Could not update its Discord status message:`, error?.message ?? error);
                if (error?.code || error?.rawError?.code) {
                    console.error(`[${server.name}] Discord/API code:`, error.code ?? error.rawError.code);
                }
            }
        }));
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
        // Keep voice-channel refresh independent from text-channel/status-message failures.
        await updateVoiceChannels();
        cycleRunning = false;
    }
}

client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'wake') return;

    // Discord requires an initial acknowledgement within 3 seconds.
    // Defer before status checks, cooldown checks, or other asynchronous work.
    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } catch (error) {
        console.warn('[Wake] Could not acknowledge interaction:', error?.code || '', error?.message || error);
        return;
    }

    const reply = async (content) => {
        try {
            await interaction.editReply({ content });
        } catch (error) {
            console.warn('[Wake] Could not edit interaction reply:', error?.code || '', error?.message || error);
        }
    };

    if (!WAKE_ENABLED) {
        await reply('Wake command is disabled by the bot owner.');
        return;
    }

    if (wakeInProgress) {
        await reply('⏳ A wake request is already being processed. Please wait.');
        return;
    }

    wakeInProgress = true;

    try {
        let status;
        try {
            status = await statusJava(WAKE_HOST, WAKE_PORT, {
                timeout: CHECK_TIMEOUT_MS,
                enableSRV: false
            });
        } catch (error) {
            console.warn('[Wake] Live status check failed:', error?.code || '', error?.message || error);
            await reply('🔴 The Minecraft server did not respond to the status check. It appears to be offline and cannot be started with this command. Please ask the server owner to start it manually.');
            return;
        }

        const onlinePlayers = numericValue(status?.players?.online);
        const maxPlayers = numericValue(status?.players?.max);

        if (onlinePlayers === 0 && maxPlayers === 0) {
            // FreeGameHost's 0/0 response indicates its sleeping state.
        } else if (onlinePlayers !== null && onlinePlayers >= 0 &&
            maxPlayers !== null && maxPlayers > 0 && onlinePlayers <= maxPlayers) {
            await reply(`🟢 The Minecraft server is already online (**${onlinePlayers}/${maxPlayers}** players). No wake signal was sent.`);
            return;
        } else {
            await reply('🔴 The server did not return a valid player-count status. It appears to be offline and cannot be started with this command. Please ask the server owner to start it manually.');
            return;
        }

        const remaining = WAKE_COOLDOWN_MS - (Date.now() - lastWakeAt);
        if (remaining > 0) {
            await reply(`⏳ The server is sleeping (**0/0**), but the wake command is cooling down. Try again in about ${Math.ceil(remaining / 1000)}s.`);
            return;
        }

        lastWakeAt = Date.now();
        const result = await wakeMinecraftServer({
            host: WAKE_HOST,
            port: WAKE_PORT,
            protocolVersion: WAKE_PROTOCOL_VERSION,
            username: 'WakeBot',
            holdMs: 15_000
        });
        const detail = result.closedByRemote
            ? 'The proxy accepted the connection and closed it.'
            : 'The wake connection was held for 15 seconds and closed.';
        await reply(`✅ The server responded with **0/0**, so it appears to be sleeping. Wake signal sent. ${detail} Give it around 20–30 seconds to boot, then check its status.`);
    } catch (error) {
        console.error('[Wake] Request failed:', error?.code || '', error?.message || error);
        await reply(`⚠️ Could not send the wake signal (${error?.code || 'connection error'}). The server may be offline, expired, or the address/port may be wrong. Please ask the server owner to check it.`);
    } finally {
        wakeInProgress = false;
    }
});

async function registerWakeCommand() {
    if (!WAKE_ENABLED) {
        console.log('Wake command disabled (set WAKE_ENABLED=true in .env to enable it).');
        return;
    }

    const command = new SlashCommandBuilder()
        .setName('wake')
        .setDescription('Send a wake signal to the configured Minecraft Java server.');

    const globalCommands = await client.application.commands.fetch();
    const oldGlobalWake = globalCommands.find((item) => item.name === 'wake');
    if (oldGlobalWake) await client.application.commands.delete(oldGlobalWake.id);

    const registered = await client.application.commands.fetch({ guildId: WAKE_GUILD_ID });
    const existing = registered.find((item) => item.name === 'wake');
    if (existing) {
        await existing.edit(command.toJSON());
    } else {
        await client.application.commands.create(command, WAKE_GUILD_ID);
    }
    console.log(`Registered server-only /wake command in guild ${WAKE_GUILD_ID}.`);
}

client.once('clientReady', () => {
    console.log(`Connected as ${client.user.tag}.`);
    void registerWakeCommand().catch((error) => console.error('Could not register /wake:', error));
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