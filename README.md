# 📡 MC Status Bot Live

**A self-hosted Discord bot for live Minecraft Java server monitoring**

![Node.js](https://img.shields.io/badge/Node.js-18.12%2B-339933?logo=node.js&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-CommonJS-F7DF1E?logo=javascript&logoColor=black)
![Discord.js](https://img.shields.io/badge/Discord.js-v14-5865F2?logo=discord&logoColor=white)
![Minecraft](https://img.shields.io/badge/Minecraft-Java%20Edition-62B47A?logo=minecraft&logoColor=white)

*A lightweight Discord bot that monitors up to two Minecraft Java Edition servers, keeps status embeds and optional voice-channel indicators updated, and can send a wake signal to a supported sleeping server.*

## ✨ Features

- **Live server monitoring** — checks up to two configurable Minecraft Java Edition servers.
- **Detailed Discord embeds** — displays server state, address, player count, version, MOTD, available player names, and last successful check time.
- **Sleeping-state detection** — the status display treats a response with a maximum-player count of `0` as sleeping. The `/wake` command uses a stricter check and sends a wake signal only when the response is exactly `0/0`.
- **Optional voice-channel indicators** — displays server state and player count in separate Discord voice-channel names.
- **Synchronized voice updates** — both configured voice channels are updated from the same completed status cycle, concurrently, with retries and verification.
- **Message recovery** — finds existing status messages after a restart, avoids creating duplicates, and recreates a message if it was deleted.
- **Optional `/wake` command** — a guild-only command that checks the server before sending a wake signal, with a cooldown to prevent repeated requests.
- **Environment-based configuration** — credentials and server settings are kept outside the source code.

## 🧰 Requirements

- Node.js 18.12 or newer.
- npm.
- A Discord application and bot token.
- A Discord server where you can add the bot.
- One or two Minecraft Java Edition servers that the bot can reach.

The bot uses Discord.js v14 and `minecraft-server-util` for Java server status checks.

## 🚀 Setup

### 1. Clone the repository

```bash
git clone https://github.com/MinecadeXD/MC-Status-Bot-Live.git
cd MC-Status-Bot-Live
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure the environment

Create a `.env` file in the project root by copying the example:

**Linux / macOS**
```bash
cp .env.example .env
```

**Windows PowerShell**
```powershell
Copy-Item .env.example .env
```

Edit `.env` and provide your Discord bot token, status text-channel ID, and Java server details. See the [Configuration](#-configuration) section below.

> Keep your real `.env` file private. Never commit your Discord bot token or other credentials.

### 4. Invite and configure the Discord bot

In the Discord Developer Portal, create an application, add a bot, and copy its token into `DISCORD_TOKEN`.

Invite the bot to your Discord server with the `bot` and `applications.commands` OAuth scopes. Grant the permissions it needs:

**Status text channel**
- View Channel
- Send Messages
- Embed Links
- Read Message History

**Optional voice-channel status**
- View Channel
- Manage Channels

The bot does not require privileged message-content or member intents for the features implemented here.

### 5. Start the bot

```bash
npm start
```

The bot performs a status cycle when it connects, then repeats at the configured interval. Keep the process running for continuous updates.

## ⚙️ Configuration

All settings are read from the root `.env` file. The names below match the current `.env.example` and implementation.

### Required settings

| Variable | Description |
| --- | --- |
| `DISCORD_TOKEN` | Discord bot token. |
| `STATUS_CHANNEL_ID` | ID of the Discord text channel where status embeds are posted. |
| `JAVA_1_HOST` | Hostname or IP address of the first Java server. |
| `JAVA_2_HOST` | Hostname or IP address of the second Java server. |

Both Java host variables are currently required during startup, even if you set one server's enabled flag to `false`.

### Java server settings

| Variable | Default | Description |
| --- | --- | --- |
| `JAVA_1_PORT` | `25565` | First Java server port. |
| `JAVA_1_NAME` | `Java Server 1` | Display name for the first server. |
| `SERVER_1_ENABLED` | `true` | Enables or disables monitoring for the first server. |
| `JAVA_1_SHOW_PLAYERS` | `true` | Shows the available player sample in the embed. |
| `JAVA_1_SHOW_MOTD` | `true` | Shows the server MOTD in the embed. |
| `JAVA_1_ICON_URL` | — | Optional image URL used as the server icon. |
| `JAVA_2_PORT` | `25565` | Second Java server port. |
| `JAVA_2_NAME` | `Java Server 2` | Display name for the second server. |
| `SERVER_2_ENABLED` | `true` | Enables or disables monitoring for the second server. |
| `JAVA_2_SHOW_PLAYERS` | `true` | Shows the available player sample in the embed. |
| `JAVA_2_SHOW_MOTD` | `true` | Shows the server MOTD in the embed. |
| `JAVA_2_ICON_URL` | — | Optional image URL used as the server icon. |

### Monitoring settings

| Variable | Default | Description |
| --- | --- | --- |
| `UPDATE_INTERVAL_MINUTES` | `5` | Time between monitoring cycles, in minutes. |
| `CHECK_TIMEOUT_MS` | `5000` | Timeout for a Minecraft status check, in milliseconds. |

### Optional voice-channel settings

| Variable | Default | Description |
| --- | --- | --- |
| `STATUS_VOICE_CHANNEL_ID` | — | ID of the voice channel that displays server state. |
| `STATUS_VOICE_SERVER` | `java-1` | Server shown in the status voice channel. |
| `PLAYERS_VOICE_CHANNEL_ID` | — | ID of the voice channel that displays the player count. |
| `PLAYERS_VOICE_SERVER` | `java-1` | Server shown in the player-count voice channel. |

The server selectors accept `java-1` or `java-2`. Leave the channel IDs unset to disable the corresponding voice-channel display.

### Optional wake-command settings

| Variable | Default | Description |
| --- | --- | --- |
| `WAKE_ENABLED` | `false` | Enables registration and handling of the `/wake` command. |
| `WAKE_GUILD_ID` | — | Discord server ID where the guild-only command is registered. Required when wake is enabled. |
| `WAKE_HOST` | — | Hostname or IP address used for the wake connection. Required when wake is enabled. |
| `WAKE_PORT` | `25565` | Port used for the wake connection. |
| `WAKE_PROTOCOL_VERSION` | `767` | Minecraft protocol version sent in the wake handshake. Set this to the protocol expected by your server or proxy. |

When enabled, `/wake` first checks the configured server:
- A valid `0/0` response is treated as sleeping, and the bot attempts the wake connection.
- A valid player count with a maximum greater than zero is treated as online; no wake signal is sent.
- A failed or invalid status check is treated as unreachable; no wake signal is sent.

Wake requests have a 60-second in-process cooldown. The wake connection is held for up to 15 seconds. This is intended for compatible server-hosting wake proxies; it is not a general-purpose server start mechanism.

## 🧭 How status updates work

1. The bot checks each enabled Java server.
2. It builds or edits one Discord embed per enabled server.
3. It updates configured voice-channel names using the results from that same monitoring cycle.
4. It repeats after the configured interval.

On startup, the bot searches the latest 100 messages in the configured text channel for its existing status embeds. It reuses the newest matching message for each server and removes duplicate matching messages.

The player list depends on the sample supplied by the Minecraft server. Some servers do not provide a player sample, even when players are online.

## 📁 Project structure

```text
MC-Status-Bot-Live/
├── .env.example   # Example environment configuration
├── .gitignore     # Excludes local secrets, dependencies, logs, and editor files
├── LICENSE        # MIT License
├── README.md      # Setup, configuration, and usage documentation
├── bot.js         # Discord client, monitoring, embeds, voice updates, /wake
├── package.json   # Dependencies and npm start script
└── wake.js        # Minecraft TCP handshake and wake connection
```

## 🛠️ Development

Start the bot with:

```bash
npm start
```

The current project does not define a test, lint, or build script in `package.json`.

## 🔐 Security and privacy

- Store the real Discord token and configuration in `.env`, not in source files.
- Do not share your `.env` file or paste its contents into public issues.
- The bot sends server status information and any available player sample/MOTD to the configured Discord channel.
- No database or external web dashboard is implemented in the current source.

## 📄 License

This project is licensed under the [MIT License](LICENSE). You may use, modify, and distribute the software under the terms of that license.

---

Made with ♥️ by [Minecade](https://github.com/MinecadeXD)
