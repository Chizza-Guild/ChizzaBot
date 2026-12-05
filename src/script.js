require("dotenv").config();
const fetch = require("node-fetch");
const { Client, GatewayIntentBits } = require("discord.js");
const { checkWordleResults, parseWordleMessage } = require("./wordle.js");
const { loadEnvFromSupabase, loadBannedPlayers, addChangelogEntry, getAllPlayerCredentials, getMostRecentStats, getRecentSkillStatistics, insertPlayerStatistics, upsertPlayerCredentials, updatePlayerIgn, updatePlayerStatus } = require("./supabase.js");
const { getDataFromPlayer, getCatacombsBracket, getSkyblockBracket, getNetworthBracket } = require("./datafetch.js");
const { hypixelFetch, mojangFetch, logRequestStats, readJson } = require("./hypixel.js");
const { buildXpAlerts, sendXpAlerts, todayUtc, offsetDay } = require("./xpcheck.js");

let apiKey = process.env.HYPIXEL_API_KEY;
const codeRunner = process.env.CODE_RUNNER_NAME;
const dryRun = process.argv.slice(2).includes("--dry-run");
const SKYBLOCK_ROLES = ["480+", "440 - 479", "400 - 439", "360 - 399", "320 - 359", "280 - 319", "240 - 279", "200 - 239", "160 - 199", "120 - 159", "80 - 119", "40 - 79", "0 - 39"];
const CATACOMBS_ROLES = ["Cata 30+", "Cata 35+", "Cata 40+", "Cata 45+", "Cata 50+"];
const NETWORTH_ROLES = ["1B+", "5B+", "10B+", "25B+", "100B+"];
let GUILD_ROLES = [];
const client = new Client({
	intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

let channel;
let wordleChannel;
let discordGuild;
let dcToken;
let guildNames;
let botTextSendChannelId;
let wordleChannelId;
let serverId;
let apiKeyChannelId;
let secretChannelId;
let secretChannel;

async function logChange(message) {
	console.log(message);
	const timestamp = new Date().toISOString();
	await addChangelogEntry(message, timestamp);
	if (channel) await channel.send(message);
}

async function ensureSecretChannel() {
	if (secretChannel) return secretChannel;
	if (!secretChannelId) return null;

	try {
		secretChannel = await client.channels.fetch(secretChannelId);
		console.log("Connected to secret channel.");
		return secretChannel;
	} catch (error) {
		console.error("Error setting up secret channel:", error);
		return null;
	}
}

async function sendSecretMessage(message) {
	console.log(`[secret] ${message}`);
	if (dryRun) return true;

	const secret = await ensureSecretChannel();
	if (!secret) {
		console.warn("Secret channel not available; message was not sent.");
		return false;
	}

	try {
		await secret.send({ content: message, allowedMentions: { parse: [] } });
		return true;
	} catch (error) {
		console.error("Failed to send secret message:", error);
		return false;
	}
}

async function checkSkillXpGains(referenceDay, members, bannedUuids) {
	const fromDay = offsetDay(referenceDay, -6);
	const rows = await getRecentSkillStatistics(fromDay, referenceDay);

	if (!rows.some(row => row.day === referenceDay)) {
		console.log(`No skill statistics found for ${referenceDay}; skipping XP alerts.`);
		return;
	}

	const alerts = buildXpAlerts(rows, members, { bannedUuids, referenceDay });
	if (alerts.length === 0) {
		console.log(`No skill XP gains over the limits for ${referenceDay}.`);
		return;
	}

	const secret = dryRun ? secretChannel : await ensureSecretChannel();
	const processed = await sendXpAlerts(secret, alerts, { dryRun });

	if (dryRun) {
		console.log(`Dry run: ${processed} skill XP alert(s) would be sent for ${referenceDay}.`);
	} else {
		console.log(`Skill XP alerts: ${processed}/${alerts.length} sent for ${referenceDay}.`);
	}
}

function warnWithBigText(message) {
	console.log("##############################################");
	console.log("##############################################");
	console.log("##############################################");
	console.log(message);
	console.log("##############################################");
	process.exit(1);
}

async function manageUserRoles(discordMember, skyblockBracket, catacombsBracket, networthBracket, guildRole) {
	if (!discordMember) return;

	const allRoles = discordGuild.roles.cache;
	const notInGuildRole = allRoles.find(role => role.name == "Not in guild");

	try {
		const desiredRoles = new Set();

		if (!guildRole) {
			if (notInGuildRole) desiredRoles.add(notInGuildRole.id);
		} else {
			const sbRole = allRoles.find(role => role.name == skyblockBracket);
			const cataRole = allRoles.find(role => role.name == catacombsBracket);
			const nwRole = allRoles.find(role => role.name == networthBracket);
			const gRole = allRoles.find(role => role.name == guildRole);

			if (sbRole) desiredRoles.add(sbRole.id);
			if (cataRole) desiredRoles.add(cataRole.id);
			if (nwRole) desiredRoles.add(nwRole.id);
			if (gRole) desiredRoles.add(gRole.id);
		}

		const managedRoles = [...Object.values(SKYBLOCK_ROLES), ...Object.values(CATACOMBS_ROLES), ...Object.values(NETWORTH_ROLES), ...GUILD_ROLES, "Not in guild"];

		for (const roleName of managedRoles) {
			const role = allRoles.find(role => role.name == roleName);
			if (!role) continue;

			const hasRole = discordMember.roles.cache.has(role.id);
			const shouldHave = desiredRoles.has(role.id);

			if (hasRole && !shouldHave) await discordMember.roles.remove(role);
			if (!hasRole && shouldHave) await discordMember.roles.add(role);
		}
	} catch (error) {
		console.error(`Error managing roles for ${discordMember.displayName}:`, error);
	}
}

async function fetchGuildMembers(name, label) {
	const guildRes = await hypixelFetch(`https://api.hypixel.net/v2/guild?key=${apiKey}&name=${encodeURIComponent(name)}`);
	if (!guildRes) warnWithBigText("Invalid API Key");

	const guildJson = await guildRes.json().catch(() => null);
	if (guildJson?.cause === "Invalid API key") warnWithBigText("Invalid API Key");
	if (!guildJson?.success || !guildJson?.guild) warnWithBigText(`Failed to fetch guild data: ${label}`);

	return guildJson.guild.members ?? [];
}

async function testApiKey(key) {
	try {
		const res = await hypixelFetch(`https://api.hypixel.net/v2/guild?key=${key}&name=test`);
		if (!res) return false;
		const json = await res.json().catch(() => null);
		if (!json) return false;
		return !json.cause;
	} catch {
		return false;
	}
}

async function fetchApiKeyFromChannel(channelId) {
	const apiKeyChannel = await client.channels.fetch(channelId);
	const messages = await apiKeyChannel.messages.fetch({ limit: 50 });
	const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

	for (const [, msg] of messages) {
		const match = msg.content.match(uuidRegex);
		if (match) return match[0];
	}
	return null;
}

(async () => {
	if (!codeRunner) return console.log("No code runner found. Please add it in the .env file.");
	console.log("Fetching .env from supabase...");
	const env = await loadEnvFromSupabase();

	dcToken = env.dcToken;
	guildNames = env.guildNames;
	botTextSendChannelId = env.botTextSendChannelId;
	wordleChannelId = env.wordleChannelId;
	serverId = env.serverId;
	apiKeyChannelId = env.apiKeyId;
	secretChannelId = env.secretChannelId;
	GUILD_ROLES = guildNames;

	client.login(dcToken);
	client.once("ready", async () => {
		try {
			channel = await client.channels.fetch(botTextSendChannelId);
			discordGuild = await client.guilds.fetch(serverId);

			if (wordleChannelId) {
				try {
					wordleChannel = await client.channels.fetch(wordleChannelId);
					console.log(`Connected to Wordle channel: ${wordleChannel.name}`);
				} catch (error) {
					console.error("Error setting up Wordle channel:", error);
					console.log("Make sure WORDLE_CHANNEL is correct in your .env file");
				}
			} else {
				console.log("WORDLE_CHANNEL not configured in .env file");
			}

			if (secretChannelId) {
				await ensureSecretChannel();
			} else {
				console.log("SECRET_CHANNEL not configured in misc_settings");
			}

			console.log(`Connected to Discord server: ${discordGuild.name}`);
		} catch (error) {
			console.error("Error setting up Discord connection:", error);
			console.log("Make sure GUILD_ID and CHANNEL_ID are correct in your .env file");
		}
	});

	console.log("Waiting for Discord client to be ready...");
	await new Promise(resolve => {
		if (client.isReady()) {
			resolve();
		} else {
			client.once("ready", resolve);
		}
	});

	await new Promise(resolve => setTimeout(resolve, 2000));

	if (apiKey) {
		const valid = await testApiKey(apiKey);
		if (!valid) {
			console.log("Env API key invalid, trying channel...");
			apiKey = null;
		}
	}
	
    // return channel.send("funny message here");

	if (!apiKey && apiKeyChannelId) {
		const apiKeyChannel = await client.channels.fetch(apiKeyChannelId);
		const channelKey = await fetchApiKeyFromChannel(apiKeyChannelId);
		if (channelKey) {
			const valid = await testApiKey(channelKey);
			if (valid) {
				apiKey = channelKey;
			} else {
				console.log("Channel API key invalid.");
				await apiKeyChannel.send("This key no work???? Give me working key you lazy bum");
				if (client) client.destroy();
				process.exit(1);
			}
		} else {
			await apiKeyChannel.send("This key no work???? Give me working key you lazy bum");
			if (client) client.destroy();
			process.exit(1);
		}
	}

	if (!apiKey) warnWithBigText("No API key available.");

	await checkWordleResults(wordleChannel);

	if (process.argv.slice(2).includes("wordle")) {
		console.log("Wordle-only mode complete.");
		if (client) client.destroy();
		process.exit(1);
		return;
	}

	const bannedSet = await loadBannedPlayers();

	console.log("Loading player credentials from Supabase...");
	const credentialsMap = await getAllPlayerCredentials();
	const previouslyInGuild = new Set(credentialsMap.keys());
	console.log(`Loaded ${credentialsMap.size} player credentials from Supabase`);

	console.log("Loading most recent stats from Supabase...");
	const previousStatsMap = await getMostRecentStats();
	console.log(`Loaded stats for ${previousStatsMap.size} players from Supabase`);

	if (!discordGuild) warnWithBigText("Discord server information missing.");

	const guildMembersResults = await Promise.all(guildNames.map((name, i) => fetchGuildMembers(name, `Guild ${i + 1}`)));
	const allMembers = guildMembersResults.flatMap((members, i) => members.map(m => ({ ...m, guildRole: guildNames[i] })));

	let dcUsersByNickname = new Map();
	let dcUsersById = new Map();
	const dcUsersByUsername = new Map();

	try {
		console.log("Fetching Discord server members...");
		await discordGuild.members.fetch();
		const discordMembers = discordGuild.members.cache;

		discordMembers.forEach(member => {
			const discordId = member.user.id;
			const nickname = member.displayName;

			dcUsersById.set(discordId, member);
			dcUsersByNickname.set(nickname, member);
			dcUsersByUsername.set(member.user.username.toLowerCase(), member);
		});

		console.log(`Loaded ${dcUsersById.size} Discord members by ID`);
	} catch (error) {
		console.error("Error fetching Discord members:", error);
	}

	const currentCredentials = {};
	const newStatsToInsert = [];
	const claimedDiscordIds = new Set();
	const skippedMembers = new Set();
	const bannedReported = new Set();
	const newDuplicateDiscordIdLog = [];
	const discordLinkConflictLog = [];
	const staleDiscordHandleLog = [];
	let count = 0;

	for (const member of allMembers) {
		try {
			member.uuid = member.uuid.replace(/-/g, "");
			count++;
			console.log(`Processing ${count}/${allMembers.length}: ${member.uuid}`);

			const [mojangRes, profileApi, hypixelPlayerRes] = await Promise.all([
				mojangFetch(`https://sessionserver.mojang.com/session/minecraft/profile/${member.uuid}`),
				hypixelFetch(`https://api.hypixel.net/v2/skyblock/profiles?key=${apiKey}&uuid=${member.uuid}`),
				hypixelFetch(`https://api.hypixel.net/v2/player?key=${apiKey}&uuid=${member.uuid}`),
			]);

			let username = "undefined";
			if (mojangRes) {
				try {
					username = JSON.parse(await mojangRes.text())?.name ?? "undefined";
				} catch {
					username = "undefined";
				}
			}

			let discordHandle = null;
			if (hypixelPlayerRes) {
				try {
					discordHandle = JSON.parse(await hypixelPlayerRes.text())?.player?.socialMedia?.links?.DISCORD ?? null;
				} catch {
					discordHandle = null;
				}
			}

			if (bannedSet.has(member.uuid) && !bannedReported.has(member.uuid)) {
				bannedReported.add(member.uuid);
				await sendSecretMessage(`Banned player detected in guild: ${username} (${member.uuid})`);
			}

			let allData = null;
			let fetchFailed = false;

			if (!profileApi) {
				console.warn(`Skipping stats for ${username} — Hypixel API failed after retries.`);
				fetchFailed = true;
			} else {
				const profileApiJson = await readJson(profileApi);
				if (!profileApiJson) {
					console.warn(`Skipping stats for ${username} — could not read Hypixel profile response.`);
					fetchFailed = true;
				} else {
					allData = await getDataFromPlayer(profileApiJson, member.uuid, apiKey);
					if (!allData) {
						console.warn(`Skipping stats for ${username} — unexpected Skyblock profile shape.`);
						fetchFailed = true;
					}
				}
			}

			let discordMember = null;
			const existingCredentials = credentialsMap.get(member.uuid);

			if (existingCredentials) {
				const discordId = existingCredentials.discord_id ?? null;

				if (discordId && discordId != "undefined") {
					discordMember = dcUsersById.get(discordId) ?? null;
				}

				if (existingCredentials.ign != username && username != "undefined") {
					await logChange(`${existingCredentials.ign} changed their Minecraft username to ${username}.`);
					await updatePlayerIgn(member.uuid, username);
				}
			}

			const handleMember = discordHandle ? dcUsersByUsername.get(discordHandle.toLowerCase()) ?? null : null;
			const storedDiscordId = existingCredentials?.discord_id && existingCredentials.discord_id != "undefined" ? existingCredentials.discord_id : null;

			if (handleMember && storedDiscordId && handleMember.user.id != storedDiscordId) {
				discordLinkConflictLog.push({ username, handle: discordHandle, storedDiscordId, handleDiscordId: handleMember.user.id });
			}

			if (!discordMember) {
				if (handleMember) {
					discordMember = handleMember;
				} else if (discordHandle && !storedDiscordId) {
					staleDiscordHandleLog.push({ username, handle: discordHandle });
				}
			}

			if (!discordMember) {
				discordMember = dcUsersByNickname.get(username) ?? null;
			}

			if (discordMember) {
				if (claimedDiscordIds.has(discordMember.user.id)) {
					discordMember = null;
				} else {
					claimedDiscordIds.add(discordMember.user.id);

					if (discordMember.nickname != username && username != "undefined") {
						try {
							const oldDisplayName = discordMember.displayName;
							await logChange(`Updated Discord nickname for ${discordMember.nickname || discordMember.user.username} to ${username}.`);
							await discordMember.setNickname(username);
							dcUsersByNickname.delete(oldDisplayName);
							dcUsersByNickname.set(username, discordMember);
						} catch (error) {
							if (error.code == 50013) {
								console.error("Bot lacks permissions to manage nicknames.");
							} else {
								console.error(`Error updating nickname for ${discordMember.user.username}:`, error);
							}
						}
					}
				}
			}

			const discordIdFromMember = discordMember ? discordMember.user.id : null;

			if (discordIdFromMember) {
				for (const [otherUuid, otherCredentials] of credentialsMap.entries()) {
					if (otherUuid != member.uuid && otherCredentials.discord_id == discordIdFromMember) {
						newDuplicateDiscordIdLog.push({ discordId: discordIdFromMember, uuids: [otherUuid, member.uuid], igns: [otherCredentials.ign, username] });
					}
				}
			}

			await upsertPlayerCredentials(member.uuid, username, discordIdFromMember, member.guildRole);

			credentialsMap.set(member.uuid, {
				ign: username,
				discord_id: discordIdFromMember,
			});

			if (username != "undefined" && !discordMember) {
				console.log(`Discord member not found for Minecraft user: ${username}`);
			}

			currentCredentials[member.uuid] = {
				username,
				discordIdFromMember,
				guildRole: member.guildRole,
			};

			if (fetchFailed) {
				skippedMembers.add(member.uuid);
			} else if (!newStatsToInsert.find(s => s.uuid == member.uuid)) {
				newStatsToInsert.push({
					uuid: member.uuid,
					experiences: allData.experiences,
					money: allData.money,
					mining: allData.mining,
					completions: allData.completions,
					dungeon: allData.dungeon,
					slayers: allData.slayers,
					misc: allData.misc,
					selections: allData.selections,
				});
			}
		} catch (error) {
			console.log(error);
		}
	}

	logRequestStats();
	console.log("Managing Discord roles for all members...");

	const discordIdToUUID = new Map();
	const duplicateDiscordIdLog = [];

	for (const [uuid, credentials] of credentialsMap.entries()) {
		const discordId = credentials.discord_id;
		if (!discordId || discordId == "undefined") continue;

		if (discordIdToUUID.has(discordId)) {
			duplicateDiscordIdLog.push({ discordId, uuids: [discordIdToUUID.get(discordId), uuid] });
		} else {
			discordIdToUUID.set(discordId, uuid);
		}
	}

	for (const [discordId, discordMember] of dcUsersById.entries()) {
		const linkedUUID = discordIdToUUID.get(discordId) ?? null;

		if (linkedUUID && currentCredentials[linkedUUID]) {
			const stats = newStatsToInsert.find(item => item.uuid == linkedUUID);
			const guildRole = currentCredentials[linkedUUID].guildRole;

			if (!stats) {
				if (skippedMembers.has(linkedUUID) && previousStatsMap.has(linkedUUID)) {
					const previousStats = previousStatsMap.get(linkedUUID);
					const skyBracket = getSkyblockBracket(previousStats.skyblockLevel);
					const cataBracket = getCatacombsBracket(previousStats.catacombsLevel);
					const networthBracket = getNetworthBracket(previousStats.networth);
					await manageUserRoles(discordMember, skyBracket, cataBracket, networthBracket, guildRole);
				}
				continue;
			}

			const skyBracket = getSkyblockBracket(stats.experiences[0]);
			const cataBracket = getCatacombsBracket(stats.experiences[3]);
			const networthBracket = getNetworthBracket(stats.money[0]);
			await manageUserRoles(discordMember, skyBracket, cataBracket, networthBracket, guildRole);
		} else {
			await manageUserRoles(discordMember, null, null, null, null);
		}
	}

	if (duplicateDiscordIdLog.length > 0) {
		console.log("##############################################");
		console.log("DUPLICATE DISCORD_ID ENTRIES FOUND IN credentialsMap:");
		duplicateDiscordIdLog.forEach(entry => {
			console.log(`  discord_id ${entry.discordId} is linked to multiple uuids: ${entry.uuids.join(", ")}`);
		});
		console.log("Only the first uuid found for each discord_id was used for role assignment this run.");
		console.log("Please check the player_credentials table and clear the stale discord_id manually.");
		console.log("##############################################");
	}

	if (newDuplicateDiscordIdLog.length > 0) {
		console.log("##############################################");
		console.log("NEW DUPLICATE DISCORD_ID ASSIGNMENTS DETECTED THIS RUN:");
		newDuplicateDiscordIdLog.forEach(entry => {
			console.log(`  discord_id ${entry.discordId}: uuid ${entry.uuids[0]} (ign: ${entry.igns[0]}) already had it, uuid ${entry.uuids[1]} (ign: ${entry.igns[1]}) was just assigned the same discord_id.`);
		});
		console.log("Please check the player_credentials table and clear the stale discord_id manually.");
		console.log("##############################################");
	}

	if (discordLinkConflictLog.length > 0) {
		console.log("##############################################");
		console.log("HYPIXEL-LINKED DISCORD ACCOUNTS DISAGREE WITH STORED LINKS:");
		discordLinkConflictLog.forEach(entry => {
			console.log(`  ${entry.username} links Discord "${entry.handle}" (${entry.handleDiscordId}) on Hypixel but is stored as ${entry.storedDiscordId}.`);
		});
		console.log("The stored link was kept this run. Clear the stale discord_id in player_credentials if it is wrong.");
		console.log("##############################################");
	}

	if (staleDiscordHandleLog.length > 0) {
		console.log("##############################################");
		console.log(`LINKED DISCORD HANDLES WITH NO MATCHING MEMBER (${staleDiscordHandleLog.length}):`);
		staleDiscordHandleLog.forEach(entry => {
			console.log(`  ${entry.username} links Discord "${entry.handle}" but no member of this server has that username.`);
		});
		console.log("Usually means they changed their Discord username or left the server.");
		console.log("##############################################");
	}

	let statsInserted = true;
	if (newStatsToInsert.length > 0) {
		console.log(`Inserting ${newStatsToInsert.length} player stats to Supabase...`);
		statsInserted = await insertPlayerStatistics(newStatsToInsert);
	}

	if (statsInserted) {
		try {
			await checkSkillXpGains(todayUtc(), currentCredentials, bannedSet);
		} catch (error) {
			console.error("Failed to check skill XP gains:", error);
		}
	} else {
		console.warn("Skipping skill XP alerts because the statistics insert failed.");
	}

	const currentUUIDs = new Set(Object.keys(currentCredentials));

	const joined = [];
	const left = [];

	for (const uuid of currentUUIDs) {
		if (!previouslyInGuild.has(uuid)) {
			joined.push(currentCredentials[uuid].username);
		}
		updatePlayerStatus(uuid, currentCredentials[uuid].guildRole);
	}

	for (const uuid of previouslyInGuild) {
		if (!currentUUIDs.has(uuid)) {
			const credentials = credentialsMap.get(uuid);
			if (credentials) left.push(credentials.ign);
			updatePlayerStatus(uuid, "Not in guild");
		}
	}

	if (joined.length) await logChange(`Welcome to our guild: ${joined.join(", ")}!`);
	if (left.length) await logChange(`Members left: ${left.join(", ")}.`);

	if (previousStatsMap.size === 0) {
		console.log("No previous stats found, skipping level change detection.");
	} else {
		for (const uuid of currentUUIDs) {
			const previousStats = previousStatsMap.get(uuid);
			if (!previousStats) continue;

			const currentStats = currentCredentials[uuid];

			const previousSBBracket = getSkyblockBracket(previousStats.skyblockLevel);
			const currentSBBracket = getSkyblockBracket(newStatsToInsert.find(item => item.uuid == uuid)?.experiences?.[0]);

			if (currentSBBracket && previousSBBracket != currentSBBracket) {
				await logChange(`Congratulations ${currentStats.username} on reaching Skyblock level bracket ${currentSBBracket}! Enjoy your new role!`);
			}

			const previousCataBracket = getCatacombsBracket(previousStats.catacombsLevel);
			const currentCataBracket = getCatacombsBracket(newStatsToInsert.find(item => item.uuid == uuid)?.experiences?.[3]);

			if (currentCataBracket && previousCataBracket != currentCataBracket) {
				await logChange(`Congratulations ${currentStats.username} on reaching Catacombs level bracket ${currentCataBracket}! Enjoy your new role!`);
			}

			const previousNWBracket = getNetworthBracket(previousStats.networth);
			const currentNWBracket = getNetworthBracket(newStatsToInsert.find(item => item.uuid == uuid)?.money?.[0]);

			if (currentNWBracket && previousNWBracket != currentNWBracket) {
				await logChange(`Congratulations ${currentStats.username} on reaching Networth bracket ${currentNWBracket}! Enjoy your new role!`);
			}
		}
	}

	await logChange("Code running completed by " + codeRunner + ".");
	if (client) client.destroy();
	process.exit(0);
})();
