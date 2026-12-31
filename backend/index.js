const express = require("express")
const app = express()
const path = require("path")

const axios = require("axios")
require('dotenv').config()

const session = require("express-session")
const pgSession = require("connect-pg-simple")(session)
const { Pool } = require("pg")

const cors = require('cors');

const cron = require('node-cron')

const { verifyKeyMiddleware, InteractionType, InteractionResponseType } = require('discord-interactions');
const { EmbedBuilder, Embed } = require('discord.js');

const { RegExpMatcher, englishDataset, englishRecommendedTransformers } = require('obscenity')

const matcher = new RegExpMatcher({
	...englishDataset.build(),
	...englishRecommendedTransformers,
});

const pgPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Recommended for Supabase production connections to avoid drops
  ssl: { rejectUnauthorized: false } 
});

const isProduction = process.env.IS_DEV === 'production'

const common_pg = require('./common-pg-requests.js')
const {formatPrice, formatStringPriceRange} = require('./price-formatter.js')
const { applyPublicLimits, applyUserLimits } = require('./rate-limit.js')

const MIN_EFFECTIVE_TIMESTAMP = Date.parse('2025-01-01T00:00:00.000Z')
const MOD_DEBUG = process.env.MOD_DEBUG && process.env.MOD_DEBUG == 'enabled'

function parseEffectiveTimestamp(value) {
    if (value === undefined || value === null) return { value: null }
    if (typeof value !== 'string' || !value.trim()) return { error: 'Invalid effective timestamp' }

    const timestamp = new Date(value)
    if (Number.isNaN(timestamp.getTime())) return { error: 'Invalid effective timestamp' }
    if (timestamp.getTime() < MIN_EFFECTIVE_TIMESTAMP) return { error: 'Effective timestamp cannot be before 2025-01-01' }
    if (timestamp.getTime() > Date.now()) return { error: 'Effective timestamp cannot be in the future' }

    return { value: timestamp }
}

app.post('/api/discord/interactions', verifyKeyMiddleware(process.env.IS_DEV === 'production' ? process.env.DISCORD_PUBLIC_KEY : process.env.TEST_PUBLIC_KEY), async (req, res) => {
        const interaction = req.body

        if (interaction.type === InteractionType.PING) {
            return res.send({type: InteractionResponseType.PONG})
        }

        if (interaction.type === InteractionType.APPLICATION_COMMAND) {
            const { name } = interaction.data;

            switch (name) {
                case 'ping': 
                return res.send({
                    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                    data: { content: 'Guh' }
                })

                case 'greet': {
                    const userOption = interaction.data.options?.find(opt => opt.name === 'user');
                    const userId = userOption?.value;

                    return res.send({
                        type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                        data: { content: `guh <@${userId}>` }
                    })
                }

                case 'get-item':
                case 'lookup': {
                    const itemOption = interaction.data.options?.find(opt => opt.name === 'item')
                    const itemId = itemOption?.value

                    const serverOption = interaction.data.options?.find(opt => opt.name === 'server')
                    const serverId = serverOption?.value

                    const itemData = await getItemData(itemId, serverId)

                    if (!itemData) return res.send({type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: {content: `Couldn't find that item.`}})

                    const unixSeconds = itemData.recom_timestamp ? Math.floor(itemData.recom_timestamp.getTime() / 1000) : 0
                    
                    const servers = ['Cherry', 'Spirit', 'Lotus', 'Tulip']

                    const embed = new EmbedBuilder()
                        .setColor(0xbc2bc4)
                        .setImage(`${process.env.API_URL}/static/images/Descriptions/${itemId}.png`)
                        .setFooter({ text: `Data from BlossomPricer by pichuhat.\nItem descriptions are from the Blossom Item Catalog.`})

                    if (itemData.price) {
                        embed.setDescription(`# [${itemData.item_name}](https://bc.pichuhat.dev/~/server/${serverId}/item/${itemId})\n${servers[Number(serverId)]} Price${itemData.is_range ? ` Range` : ''}: **$${Number(itemData.price).toLocaleString()}${itemData.is_range ? ` to $${Number(itemData.max_price).toLocaleString()}` : ''} **\nSubmitted: **<t:${unixSeconds}:f>**`)

                        if (itemData.avatar_hash) {
                        const avatarURL = `https://cdn.discordapp.com/avatars/${itemData.author_id}/${itemData.avatar_hash}.${itemData.avatar_hash.startsWith('a_') ? `gif` : `png`}`
                        console.log(avatarURL)
                        embed.setAuthor({name: `${itemData.username} (via BlossomPricer)`, iconURL: avatarURL})
                    } else {
                        embed.setAuthor({name: `${itemData.username} (via BlossomPricer)`})
                    }
                    
                } else {
                    embed.setDescription(`# [${itemData.item_name}](https://bc.pichuhat.dev/~/server/${serverId}/item/${itemId})\n**Couldn't find a price for this item.**`)
                }

                    return res.send({
                        type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
                        data: { embeds: [embed] }
                    })
                }
            }
        }

        if (interaction.type === InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE) {
            const focusedOption = interaction.data.options.find(opt => opt.focused);
            const searchTerm = focusedOption?.value ?? '';
            if (interaction.data.name !== 'lookup' || focusedOption?.name !== 'item') return res.send({
                type: InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
                data: { choices: [] }
            })

            const results = await pgPool.query(`SELECT id, item_name FROM items WHERE item_name ILIKE $1 ORDER BY id LIMIT 25`, [`%${searchTerm}%`])

            return res.send({
                type: InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
                data: {
                    choices: results.rows.map(row => ({
                        name: row.item_name,
                        value: String(row.id)
                    }))
                }
            })
        }
    })

app.use(
    '/src', 
    express.static(path.join(__dirname, "..", "frontend", "src"))
);

app.use(
    '/dist',
    express.static(path.join(__dirname, "..", "frontend", "dist"))
)

app.use(express.json())
app.set('trust proxy', 1)
applyPublicLimits(app)

cron.schedule('0 13 * * *', async () => {
    const today = new Date().toISOString().slice(0,10)

    const result = await pgPool.query(`
        INSERT INTO job_log (job_name, run_date)
        VALUES ('top-requested-notification', $1)
        ON CONFLICT (job_name, run_date) DO NOTHING
        RETURNING id
        `, [today])

    if (result.rowCount === 0) {
        console.log('Detected job already done today, skipping')
        return
    }

    const final = await notifyTopRequested()
    if (final) {
        console.log("Successful ping")
    } else {
        console.error("Ping may have failed")
    }
})

cron.schedule('5 13 * * MON,THU', () => itemSyncHandler(false))

async function itemSyncHandler(isManual) {
    const today = new Date().toISOString().slice(0,10)

    const result = await pgPool.query(`
        INSERT INTO job_log (job_name, run_date)
        VALUES ('${isManual ? 'item-sync-manual' : 'item-sync'}', $1)
        ON CONFLICT (job_name, run_date) DO NOTHING
        RETURNING id
        `, [today])

    if (result.rowCount === 0) {
        console.log('Detected sync already done today, skipping')
        return false
    }

    const final = await syncItems()
    if (final) {
        console.log("Successful sync, starting ping...")

        const embed = new EmbedBuilder().setTitle('Item Sync Completed').setColor(0xbc2bc4).setTimestamp().setAuthor({name: "BCP Item Sync", iconURL: 'https://bc.pichuhat.dev/src/images/brand/main.png'}).setDescription(`Successfully synced the BlossomPricer database with the item catalog.\n-# This action was **${isManual ? 'manually' : 'automatically'} run.**`)

        try {
            const url = `https://discord.com/api/v10/channels/${isProduction ? process.env.BOT_NOTIFICATION_CHANNEL_ID : process.env.TEST_NOTIFICATION_CHANNEL_ID}/messages`

            const response = await fetch(url, {
                method: 'POST',
                headers: {
                'Authorization': `Bot ${process.env.DISCORD_BOT_TOKEN}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({embeds: [embed]})
        })

        if (response.ok) {
            console.log('Successful ping')
            return true
        } else {
            console.log(response)
            return false
        }
        } catch(e) {
            console.error(`Item Sync Notify Error: ${e}`)
            return false
        }
    } else {
        console.error("Item sync may have failed")
        return false
    }
}

async function syncItems() {
    try {
        console.log("Beginning new item update...")

        const endpointURL = `${process.env.API_URL}/api/items`
        console.log("Fetching latest item set from URL " + endpointURL)

        const response = await fetch(endpointURL, {
  method: "GET",
  headers: {
    "I-INCLUDED-INFO": "id;CrateID;TagPrimary;TagSecondary;TagTertiary;TagQuaternary;TagQuinary;TagSenary;TagSeptenary;WinPercentage;RarityHuman;ItemName;ItemHTML;ConnectedItems;ItemHuman;ItemNameHTML",
        }
    })
    const result = await response.json()
    const itemData = result.data

    console.log("Fetched, started filter...")

    itemData.forEach(item => {
        const cleaned = String(item.WinPercentage).replace('%', '');
        item.WinPercentage = isNaN(Number(cleaned)) ? null : Number(cleaned);
    })

    const final = itemData.filter(item => !common_pg.ITEM_ID_BLACKLIST.includes(item.id))

    console.log("Fetched, sending payload...")

    const sqlQuery = `
    INSERT INTO items (
        id, crate_id, item_name, item_html, rarity_human, win_chance, tags, updated_at, item_human, item_name_html
    )
    SELECT * FROM (
        SELECT 
            (obj->>'id')::INT AS id,
            (obj->>'CrateID')::INT AS crate_id,
            obj->>'ItemName' AS item_name,
            obj->>'ItemHTML' AS item_html,
            obj->>'RarityHuman' AS rarity_human,
            (NULLIF(obj->>'WinPercentage', ''))::NUMERIC AS win_chance,
            ARRAY_REMOVE(ARRAY_REMOVE(
                ARRAY[
                    NULLIF(obj->>'TagPrimary', ''),
                    NULLIF(obj->>'TagSecondary', ''),
                    NULLIF(obj->>'TagTertiary', ''),
                    NULLIF(obj->>'TagQuaternary', ''),
                    NULLIF(obj->>'TagQuinary', ''),
                    NULLIF(obj->>'TagSenary', ''),
                    NULLIF(obj->>'TagSeptenary', '')
                ], 
                NULL), 'None'
            ) AS generated_tags,
            NOW() AS updated_at,
            COALESCE(NULLIF(obj->>'ItemHuman', ''), obj->>'ItemName') AS item_human,
            obj->>'ItemNameHTML' AS item_name_html
        FROM jsonb_array_elements($1::jsonb) AS obj
    ) subquery
    WHERE NOT ('Repeat Appearance' = ANY(subquery.generated_tags))
    ON CONFLICT (id) DO UPDATE 
    SET 
        crate_id = EXCLUDED.crate_id,
        item_name = EXCLUDED.item_name,
        item_html = EXCLUDED.item_html,
        rarity_human = EXCLUDED.rarity_human,
        win_chance = EXCLUDED.win_chance,
        tags = EXCLUDED.tags,
        updated_at = EXCLUDED.updated_at,
        item_human = EXCLUDED.item_human,
        item_name_html = EXCLUDED.item_name_html;
`;

        await pgPool.query(sqlQuery, [JSON.stringify(final)])

        console.log("Sync SUCCESS: Database updated")
        return true
    } catch(error) {
        console.error("Sync FAILED: " + error)
        return false
    } finally {
        console.log("Function complete")
    }
}

async function getItemData(id, server, user) {
    if (![0,1,2,3].includes(Number(server)) || isNaN(Number(id))) return false

    const sqlQuery = `
            SELECT DISTINCT ON (i.id)
            ${common_pg.ITEM_DATA_REQUESTS.SELECTED_COLUMNS.WITH_SERVER}${user ? `, EXISTS (SELECT 1 FROM price_change_requests r WHERE r.item_id = i.id AND r.server_id = $1 AND r.user_id = $3) AS has_price_request`: ``}
            FROM items i
            ${common_pg.PRICE_REQUESTS.ACCEPTED_PRICE_JOIN('$1')}
            WHERE i.id = $2
            ORDER BY ${common_pg.PRICE_REQUESTS.LATEST_PER_ITEM_ORDER};
        `

        const values = [server, id]
        if (user) values.push(user)

        try {
            const result = await pgPool.query(sqlQuery, values)
            return result.rows[0]
    } catch(err) {
        console.error(err)
        return false
    }
}

async function getTags() {
    try {
        const fetchURL = `${process.env.API_URL}/api/tags`
        const response = await fetch(fetchURL)
        const result = await response.json()
        result.push('spawner', 'currency', 'Step Height')
        const index = result.indexOf('Repeat Appearance')
        if (index > -1) result.splice(index, 1)
        return result
    } catch(e) {
        console.log(`ERROR: tag fetch failed: ${e}`)
    }
}

async function notifyTopRequested(doPing) {
    const sqlQuery = `
        SELECT r.item_id, i.item_name, r.server_id, r.request_count
        FROM (
            SELECT
            item_id,
            server_id,
            COUNT(*) AS request_count,
            ROW_NUMBER() OVER (PARTITION BY server_id ORDER BY COUNT(*) DESC) AS rn
            FROM price_change_requests
            GROUP BY item_id, server_id
        ) r
        JOIN items i ON i.id = r.item_id
        WHERE rn <= 5
        ORDER BY server_id, request_count DESC;`

        const embeds = [
            new EmbedBuilder().setTitle('Cherry: Top Requested Prices').setAuthor({name: 'BlossomPricer', iconURL: 'https://bc.pichuhat.dev/src/images/brand/main.png'}).setColor(0xD2042D),
            new EmbedBuilder().setTitle('Spirit: Top Requested Prices').setAuthor({name: 'BlossomPricer', iconURL: 'https://bc.pichuhat.dev/src/images/brand/main.png'}).setColor(0x3498DB),
            new EmbedBuilder().setTitle('Lotus: Top Requested Prices').setAuthor({name: 'BlossomPricer', iconURL: 'https://bc.pichuhat.dev/src/images/brand/main.png'}).setColor(0x2ECC71),
            new EmbedBuilder().setTitle('Tulip: Top Requested Prices').setAuthor({name: 'BlossomPricer', iconURL: 'https://bc.pichuhat.dev/src/images/brand/main.png'}).setColor(0xC27C0E)
        ]

    try {
        const result = await pgPool.query(sqlQuery)
        const byServer = [[],[],[],[]]

        for (const row of result.rows) {
            byServer[row.server_id].push({
                item_id: row.item_id,
                name: row.item_name,
                request_count: row.request_count
            });
        }
        
        for (let i = 0; i < 4; i++) {
            if (byServer[i].length > 0) {
                const numbersToAdd = Array.from({length: byServer[i].length}, (_, i) => i + 1);
                embeds[i].addFields(
                    {name: '#', value: numbersToAdd.join('\n'), inline: true},
                    {name: 'Item', value: byServer[i].map(row => row.name).join('\n'), inline: true},
                    {name: 'Count', value: byServer[i].map(row => row.request_count).join('\n'), inline: true}
                )
            } else {
                embeds[i].setDescription('No price requests :)')
            }
        }

        const url = `https://discord.com/api/v10/channels/${isProduction ? process.env.BOT_NOTIFICATION_CHANNEL_ID : process.env.TEST_NOTIFICATION_CHANNEL_ID}/messages`

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bot ${process.env.DISCORD_BOT_TOKEN}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                content: `${byServer[0].length > 0 ? `<@&1540819591847088270>` : ``}${byServer[1].length > 0 ? `<@&1540819810500481085>` : ``}${byServer[2].length > 0 ? `<@&1540819860186206248>` : ``}${byServer[3].length > 0 ? `<@&1540819906331811930>` : ``}`, embeds})
        })

        if (response.ok) {
            return true
        } else {
            console.log(response)
        }
    } catch(e) {
        console.log(e)
        return false
    }
}

app.use(session({
    // Tell express-session to use PostgreSQL instead of server RAM
    store: new pgSession({
        pool : pgPool,
        tableName : 'user_sessions'
    }),
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        maxAge: 30 * 24 * 60 * 60 * 1000,
        secure: isProduction,
        httpOnly: true,
        sameSite: 'lax'
    }
}));
applyUserLimits(app)

app.use("/static", express.static(path.join(__dirname, "static")));

app.get('/', (req, res) => {
    res.redirect(301, '/~')
})

app.get('/api/auth/callback', async (req, res) => {
    const code = req.query.code; // Discord sent this to you
    
    if (!code) {
        return res.status(400).send('Missing authorization code.');
    }

    let checkA = false

    try {
        const redirect = `${req.protocol}://${req.get('X-Forwarded-Host') || req.get('host')}/api/auth/callback`
        // 1. Exchange the temporary code for a permanent Access Token
        const tokenResponse = await axios.post('https://discord.com/api/oauth2/token', new URLSearchParams({
            client_id: process.env.DISCORD_CLIENT_ID,
            client_secret: process.env.DISCORD_CLIENT_SECRET,
            grant_type: 'authorization_code',
            code: code,
            redirect_uri: redirect,
        }), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });

        const accessToken = tokenResponse.data.access_token;

        checkA = true;

        const guildMemberResponse = await axios.get(
            `https://discord.com/api/users/@me/guilds/${process.env.MINECRAFT_GUILD_ID}/member`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
        );

        checkA = false;

        // Extract their verified info
        const memberData = guildMemberResponse.data;
        const minecraftUsername = memberData.nick;
        const discordId = memberData.user.id;
        const avatar_hash = memberData.user.avatar;
        const roles = memberData.roles

        if (!roles.includes("822640342335356980")) return res.redirect("/~?linkPopup=1")

        const dbresult = await pgPool.query(
            `INSERT INTO users (discord_id, username, discord_avatar_hash) 
             VALUES ($1, $2, $3) 
             ON CONFLICT (discord_id) 
             DO UPDATE SET username = EXCLUDED.username, discord_avatar_hash = EXCLUDED.discord_avatar_hash, updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [discordId, minecraftUsername, avatar_hash]
        );

        const confirmationUser = dbresult.rows[0]

        req.session.user = {
            id: discordId,
            username: minecraftUsername,
            role: confirmationUser.role,
            can_receive_notifications: confirmationUser.can_receive_notifications
        };

        try {
            await new Promise((resolve, reject) => {
                req.session.save((err) => (err ? reject(err) : resolve()));
            });
            console.log(`Saved session for ${minecraftUsername}`);
        } catch (err) {
            console.error('Session save error:', err);
            return res.status(500).send('Error saving session.');
        }

        console.log(`Verified user: ${minecraftUsername} (${discordId})`);
        
        res.redirect("/~?linkPopup=0")
} catch(error) {
    if (checkA) {
        res.redirect("/~?linkPopup=2")
    } else {
    res.send("Uh Oh! " + error)
    }
}
})

app.post('/api/auth/logout', async (req, res) => {
    if (!req.session || !req.session.user) return res.status(200).json({success: true, message: "Logged out (status type 2)"})
    
    req.session.destroy((err) => {
        if (err) next(err)
        
        res.clearCookie('connect.sid')

        res.status(200).json({success: false, message: "Logged out (status type 1)"})
    })
})

app.get('/api/ping', (req, res) => {
    res.status(200).send("guh")
})

app.get('/api/auth/me', (req, res) => {
    if (req.session && req.session.user) {
        console.log(req.session.user)
        res.json({
            loggedIn: true,
            user: req.session.user.username,
            role: req.session.user.role,
            id: req.session.user.id
        })
    } else {
        console.log("🌸 User with no auth")
        res.status(401).json({loggedIn: false, message: "Improper or nonexistent authentication"})
    }
})

app.get('/api/allitems', async (req, res) => {
    try {
    const page = parseInt(req.query.page, 10) || 1
    const limit = 20
    const offset = (page-1)*limit;

    if (req.query.selectedServer && ![0, 1, 2, 3].includes(Number(req.query.selectedServer))) return res.status(400).json({success: false, message: "invalid subserver ID"})

    const sqlQuery = `${req.query.selectedServer ? `
    SELECT DISTINCT ON (i.id)
    ${common_pg.ITEM_DATA_REQUESTS.SELECTED_COLUMNS.WITH_SERVER}
    FROM items i
    ${common_pg.PRICE_REQUESTS.ACCEPTED_PRICE_JOIN('$3')}
    ORDER BY ${common_pg.PRICE_REQUESTS.LATEST_PER_ITEM_ORDER}
    LIMIT $1 OFFSET $2
    `
    : `
    SELECT * FROM items i
    ORDER BY i.id ASC
    LIMIT $1 OFFSET $2
    `}
    `
    const values = [limit, offset]
    if (req.query.selectedServer) values.push(req.query.selectedServer)
    const result = await pgPool.query(sqlQuery, values)

    res.json({success: true, items: result.rows})
    } catch(error) {
        console.error("Allitems query failed: " + error)
        res.status(500).json({success: false, message: "Failed to fetch items", items: null})
    }
})

    app.post('/api/forceupdate', async (req, res) => {
        if (req.session && req.session.user) {
            if (req.session.user.role == "admin") {
                console.log("Forced sync starting...")
                try {
                const final = await itemSyncHandler(true)
                if (final) {
                res.status(200).json({success: true, message: "Updated"})
                } else {
                    res.status(500).json({success: false, message: "An error occurred. This function may only be used once daily."})
                }
                } catch(error) {
                    console.log(error)
                    res.status(500).json({success: false, message: "Unknown not-auth error type A"})
                }
            } else {
                res.status(403).json({success: false, message: "Improper permission"})
            }
        } else {
            res.status(401).json({success: false, message: "Not logged in"})
        }
    })

    app.get("/api/pagecount", async (req, res) => {
        const sqlQuery = `
        SELECT COUNT(*) AS total FROM items
        `

        try {
        const final = await pgPool.query(sqlQuery)
        const count = Math.ceil(parseInt(final.rows[0].total, 10)/20);
        res.status(200).json({success: true, count: count})
        } catch(error) {
            return res.status(500).json({success: false, count: null})
        }
    })

    app.get("/api/item/:serverid/:itemid", async (req, res) => {
        const serverToGet = req.params.serverid
        const idToGet = req.params.itemid
        const user = req.session && req.session?.user?.id ? req.session.user.id : null
        if (![0,1,2,3].includes(Number(serverToGet)) || isNaN(Number(idToGet))) return res.status(400).json({success: false, message: "Bad input"})

        const data = await getItemData(idToGet, serverToGet, user)

        if (data) {
            return res.status(200).json({success: true, item: data})
        } else {
            return res.status(500).json({success: true, message: "internal server error"})
        }
    })

    app.get('/api/itemhistory/:serverid/:itemid', async (req, res) => {
        const serverToGet = req.params.serverid
        const idToGet = req.params.itemid
        const sqlQuery = `
        SELECT
        i.*,
        ${common_pg.ITEM_DATA_REQUESTS.PRICE_COLUMNS},
        ${common_pg.ITEM_DATA_REQUESTS.USER_COLUMNS}
        FROM price_submissions p
        LEFT JOIN items i ON i.id = p.item_id
        AND p.status='accepted'
        AND p.server_id= $1
        LEFT JOIN users u ON p.submitted_by = u.discord_id
        WHERE i.id = $2
        ORDER BY ${common_pg.PRICE_REQUESTS.LATEST_PER_ITEM_ORDER};
        `

        try {
        const result = await pgPool.query(sqlQuery, [serverToGet, idToGet])
        res.status(200).json({success: true, history: result.rows})
        } catch(err) {
            res.status(500).json({success: false, message: `query error: ${err}`, history: null})
        }
    })

    app.post('/api/recommend', async (req, res) => {
        const input = req.body
        if (req.session?.user?.role == 'staff' || req.session?.user?.role == 'admin') {
            if (!input || typeof input !== 'object' || Array.isArray(input)) return res.status(400).json({success: false, message: "Missing, mismatched, or invalid params"})

            const isRange = Boolean(input.is_range)
            const price = Number(input.price)
            let maxPrice = isRange ? Number(input.max_price) : null
            if (!input.item_id || !req.session.user.id || !Number.isFinite(price) || (isRange && !Number.isFinite(maxPrice)) || ![0, 1, 2, 3].includes(input.server_id)) {
                return res.status(400).json({success: false, message: "Missing, mismatched, or invalid params"})
            }

            if (isRange && price === maxPrice) return res.status(400).json({success: false, message: "min and max prices must be different"})

            let normalizedPrice = price
            if (isRange && normalizedPrice > maxPrice) {
                [normalizedPrice, maxPrice] = [maxPrice, normalizedPrice]
            }

            const parsedEffectiveTimestamp = parseEffectiveTimestamp(input.effective_timestamp)
            if (parsedEffectiveTimestamp.error) {
                return res.status(400).json({success: false, message: parsedEffectiveTimestamp.error})
            }

            const customNote = req.body.custom_note || null
            if (customNote) {
                if (typeof customNote !== 'string' || customNote.length > 100) return res.status(400).json({success: false, message: "Invalid custom note. It may be too long. (max. 100 chars)"})
                if (matcher.hasMatch(customNote)) return res.status(418).json({success: false, message: "Word filter match on custom note: avoid using profanity in custom notes."})
            }

            const sqlQuery = `
            INSERT INTO price_submissions (
                item_id, server_id, submitted_by, price, status, is_range, max_price, effective_timestamp, custom_note
            )
            VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7::timestamptz, $8)
            `
            const values = [input.item_id, input.server_id, req.session.user.id, normalizedPrice, isRange, maxPrice, parsedEffectiveTimestamp.value, customNote]

            try {
                await pgPool.query(sqlQuery, values)
                res.status(200).json({success: true, message: "Uploaded"})
            } catch(err) {
                console.error("Price recommendation insert failed:", err)
                res.status(500).json({success: false, message: "Upload error"})
            }

        } else {
            res.status(403).json({success: false, message: "Role required: staff"})
        }
    })

    app.post('/api/group-recommend', async (req, res) => {
        const input = req.body
        if (req.session?.user?.role == 'staff' || req.session?.user?.role == 'admin') {
            if (!input || typeof input !== 'object' || Array.isArray(input) || !Array.isArray(input.item_id) || input.item_id.length < 1 || !req.session.user.id || ![0, 1, 2, 3].includes(input.server_id)) {
                return res.status(400).json({success: false, message: "Missing, mismatched, or invalid params"})
            }

            const itemIds = input.item_id.map(Number)
            if (itemIds.some(id => !Number.isInteger(id) || id < 1) || new Set(itemIds).size !== itemIds.length) {
                return res.status(400).json({success: false, message: "Invalid item IDs"})
            }

            const isRange = Boolean(input.is_range)
            const price = Number(input.price)
            let maxPrice = isRange ? Number(input.max_price) : null
            if (!Number.isFinite(price) || (isRange && !Number.isFinite(maxPrice))) {
                return res.status(400).json({success: false, message: "Missing, mismatched, or invalid params"})
            }
            if (isRange && price === maxPrice) {
                return res.status(400).json({success: false, message: "min and max prices must be different"})
            }

            let normalizedPrice = price
            if (isRange && normalizedPrice > maxPrice) {
                [normalizedPrice, maxPrice] = [maxPrice, normalizedPrice]
            }

            const customNote = req.body.custom_note || null
            if (customNote) {
                if (typeof customNote !== 'string' || customNote.length > 100) return res.status(400).json({success: false, message: "Invalid custom note. It may be too long. (max. 100 chars)"})
                if (matcher.hasMatch(customNote)) return res.status(418).json({success: false, message: "Word filter match on custom note: avoid using profanity in custom notes."})
            }

            const parsedEffectiveTimestamp = parseEffectiveTimestamp(input.effective_timestamp)
            if (parsedEffectiveTimestamp.error) {
                return res.status(400).json({success: false, message: parsedEffectiveTimestamp.error})
            }

            const sqlQuery = `
            INSERT INTO group_submissions (item_id, server_id, submitted_by, price, status, is_range, max_price, effective_timestamp, custom_note)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9)
            RETURNING *
            `

            const secondQuery = `
            INSERT INTO price_submissions (group_id, item_id, server_id, submitted_by, price, status, is_range, max_price, effective_timestamp, custom_note)
            SELECT
              gs.group_id,
              i.id,
              gs.server_id,
              gs.submitted_by,
              gs.price,
              gs.status,
              gs.is_range,
              gs.max_price,
              gs.effective_timestamp,
              gs.custom_note
            FROM group_submissions gs
            CROSS JOIN LATERAL unnest(gs.item_id::INT[]) AS group_items(item_id)
            JOIN items i ON i.id = group_items.item_id
            WHERE gs.group_id = $1
            `

            const altQuery = `
            INSERT INTO price_submissions (item_id, server_id, submitted_by, price, status, is_range, max_price, effective_timestamp, custom_note)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9)
            RETURNING *
            `

            const effectiveTimestamp = parsedEffectiveTimestamp.value
            const values = [itemIds, input.server_id, req.session.user.id, normalizedPrice, 'pending', isRange, maxPrice, effectiveTimestamp, customNote]
            let client
            try {
                client = await pgPool.connect()
                await client.query('BEGIN')

                if (itemIds.length > 1) {
                    const result = await client.query(sqlQuery, values)
                    const childResult = await client.query(secondQuery, [result.rows[0].group_id])
                    if (childResult.rowCount !== itemIds.length) {
                        throw new Error('Not all items in the group could be submitted')
                    }
                } else {
                    await client.query(altQuery, [itemIds[0], ...values.slice(1)])
                }

                await client.query('COMMIT')
                res.status(200).json({success: true, message: "Uploaded"})
            } catch(err) {
                if (client) await client.query('ROLLBACK').catch(rollbackError => console.error('Group recommendation rollback failed:', rollbackError))
                console.error('Group recommendation insert failed:', err)
                res.status(500).json({success: false, message: "Upload error"})
            } finally {
                client?.release()
            }

        } else {
            res.status(403).json({success: false, message: "Role required: staff"})
        }
    })

    app.get('/api/myrecoms/listrecoms/:page', async (req, res) => {
        if (req.session?.user?.role == 'staff' || req.session?.user?.role == 'admin') {
            const type = req.query.type
            const page = Number(req.params.page)
            if (type && !['accepted', 'denied', 'pending'].includes(type) || isNaN(page)) return res.status(400).json({success: false, message: "Invalid input"})
            const limit = 100
            const offset = (page-1)*limit;
            const sqlQuery = `
            SELECT
            i.*,
            ${common_pg.ITEM_DATA_REQUESTS.PRICE_COLUMNS},
            ${common_pg.ITEM_DATA_REQUESTS.USER_COLUMNS}
            FROM items i
            LEFT JOIN price_submissions p ON i.id = p.item_id
            LEFT JOIN users u ON p.submitted_by = u.discord_id
            WHERE p.submitted_by = $1
            AND p.group_id IS NULL
            ${type ? `AND status = $4` : ''}
            ORDER BY ${common_pg.PRICE_REQUESTS.SUBMISSION_TIMESTAMP_DESC}
            LIMIT $2 OFFSET $3;
            `
            const data = [req.session.user.id, limit, offset]
            if (type) data.push(type)

            try {
                const result = await pgPool.query(sqlQuery, data)
                res.status(200).json({success: true, history: result.rows})
            } catch(err) {
                res.status(500).json({success: false, message: `ERROR: ${err}`, history: null})
            }
        } else {
            res.status(403).json({success: false, message: "Role required: staff"})
        }
    })

    app.get('/api/myrecoms/pagecount', async (req, res) => {
        if (req.session?.user?.role !== 'admin' && req.session?.user?.role !== 'staff') return res.status(403).json({success: false, message: "Unauthorized"})
        const type = req.query.type
        if (type && !['accepted', 'denied', 'pending'].includes(type)) return res.status(400).json({success: false, message: "Invalid status type"})
        const sqlQuery = `
        SELECT COUNT(*) AS recommendations
        FROM price_submissions
        WHERE submitted_by = $1
        AND group_id IS NULL
        ${type ? `AND status = $2` : ''}
        `
        const values = [String(req.session.user.id)]
        if (type) values.push(type)
        try {
            const result = await pgPool.query(sqlQuery, values)
            res.status(200).json({success: true, count: Math.ceil(Number(result.rows[0].recommendations/100))})
        } catch(e) {
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.get('/api/adminpanel/recoms/:page', async (req, res) => {
        const page = Number(req.params.page)
        const type = req.query.type || false
        if ((type && !['accepted', 'pending', 'denied'].includes(type)) || isNaN(page)) return res.status(400).json({success: false, message: "Invalid input"})
        const limit = 100
        const offset = (page-1)*limit;
        if (req.session?.user?.role == 'admin') {
            const sqlQuery = `
            SELECT
            i.*,
            ${common_pg.ITEM_DATA_REQUESTS.PRICE_COLUMNS},
            ${common_pg.ITEM_DATA_REQUESTS.USER_COLUMNS}
            FROM price_submissions p
            LEFT JOIN items i ON i.id = p.item_id
            LEFT JOIN users u ON p.submitted_by = u.discord_id
            WHERE p.group_id IS NULL
            ${type ? `AND status = $3` : ''}
            ORDER BY ${common_pg.PRICE_REQUESTS.SUBMISSION_TIMESTAMP_DESC}
            LIMIT $1 OFFSET $2;
            `
            const values = [limit, offset]
            if (type) values.push(type)

            try {
                const result = await pgPool.query(sqlQuery, values)
                res.status(200).json({success: true, history: result.rows})
            } catch(err) {
                res.status(500).json({success: false, message: `ERROR: ${err}`, history: null})
            }
        } else {
            res.status(403).json({success: false, message: "Role required: admin"})
        }
    })

    app.get('/api/adminpanel/pagecount', async (req, res) => {
        if (req.session?.user?.role !== 'admin') return res.status(403).json({success: false, message: "You aren't an admin buckaroo"})
        const type = req.query.type
        if (type && !['accepted', 'denied', 'pending'].includes(type)) return res.status(400).json({success: false, message: "Invalid status type"})
        const sqlQuery = `
        SELECT COUNT(*) AS recommendations
        FROM price_submissions
        WHERE group_id IS NULL
        ${type ? `AND status = $1` : ''}
        `
        const values = []
        if (type) values.push(type)
        try {
            const result = await pgPool.query(sqlQuery, values)
            res.status(200).json({success: true, count: Math.ceil(Number(result.rows[0].recommendations/100))})
        } catch(e) {
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.post('/api/adminpanel/updatestatus', async (req, res) => {
        if (req.session?.user?.role == 'admin') {
            const input = req.body
            if (!input.type || !input.submission_id || !['accepted', 'denied', 'pending'].includes(input.type)) return res.status(400).json({success: false, message: "Missing or invalid arguments"})
            const sqlQuery = `
            UPDATE price_submissions
            SET status = $1
            WHERE submission_id = $2
            RETURNING item_id, server_id
            `

            const secondQuery = `
            DELETE FROM price_change_requests
            WHERE item_id = $1
            AND server_id = $2
            `
            const data = [input.type, input.submission_id]

            let statusPoint = 'begin'
            try {
                const result = await pgPool.query(sqlQuery, data)
                if (input.type === 'accepted') {
                    statusPoint = 'change'
                    if (result.rows[0]?.item_id) await pgPool.query(secondQuery, [result.rows[0].item_id, result.rows[0].server_id])
                }
                statusPoint = 'final'
                res.status(200).json({success: true, message: "Updated"})
            } catch(error) {
                console.error(error)
                console.log(`Status point ${statusPoint}`)
                res.status(500).json({success: false, message: `Internal server error`})
            }
        } else {
            res.status(403).json({success: false, message: "Role required: admin"})
        }
    })

    app.get('/api/spawners', async (req, res) => {
            const sqlQuery = req.query.selectedServer != null
        ? `SELECT DISTINCT ON (i.id)
           ${common_pg.ITEM_DATA_REQUESTS.SELECTED_COLUMNS.WITH_SERVER}
           FROM items i
           ${common_pg.PRICE_REQUESTS.ACCEPTED_PRICE_JOIN('$1')}
           WHERE 'spawner' = ANY(i.tags)
           ORDER BY ${common_pg.PRICE_REQUESTS.LATEST_PER_ITEM_ORDER}`
        : `SELECT * FROM items i
           WHERE 'spawner' = ANY(i.tags)
           ORDER BY i.id ASC`;

    const params = req.query.selectedServer != null ? [Number(req.query.selectedServer)] : [];

        try {
        const result = await pgPool.query(sqlQuery, params)
        res.status(200).json({success: true, items: result.rows})
        } catch(err) {
            res.status(500).json({success: false, message: "Error: " + err})
        }
    })

    app.get('/api/search/simple', async (req, res) => {
        const input = req.query.query
        const server = req.query.selectedServer
        if (!input || (server && isNaN(Number(server)))) return res.status(400).json({success: false, message: "Missing or invalid search param", result: null})

        //strictly require anything in quotes
        const quotedPhrases = []
        const unquotedInput = String(input).replace(/"([^"]+)"/g, (_, phrase) => {
            const trimmedPhrase = phrase.trim()
            if (trimmedPhrase) quotedPhrases.push(trimmedPhrase)
            return ' '
        }).trim()
        const values = [input]
        const phraseConditions = quotedPhrases.map(phrase => {
            const placeholder = `$${values.length + 1}`
            values.push(`%${phrase}%`)
            return `i.item_name ILIKE ${placeholder}`
        })
        const trueMatchPlaceholder = `$${values.length + 1}`
        values.push(`%${String(input).replace(/"/g, '').trim()}%`)
        const serverPlaceholder = `$${values.length + 1}`

        if (server) values.push(Number(server))
        const searchConditions = [
            unquotedInput ? `(to_tsvector('simple', item_human) @@ plainto_tsquery('simple', $1)
                OR to_tsvector('english', item_human) @@ plainto_tsquery('english', $1))` : null,
            ...phraseConditions
        ].filter(Boolean).join(' AND ')
        const sqlQuery = `
        SELECT * FROM (
            SELECT DISTINCT ON (i.id)
                i.*,
                CASE
                    WHEN to_tsvector('simple', item_human) @@ plainto_tsquery('simple', $1) THEN 'exact'
                    ELSE 'fuzzy'
                END as match_type,
                (i.item_name ILIKE ${trueMatchPlaceholder}) AS true_match${server ? `,
            ${common_pg.ITEM_DATA_REQUESTS.PRICE_COLUMNS},
            ${common_pg.ITEM_DATA_REQUESTS.USER_COLUMNS}
            ` : ``}
            FROM items i
            ${server ? `
            ${common_pg.PRICE_REQUESTS.ACCEPTED_PRICE_JOIN(serverPlaceholder)}
            ` : ``}
            WHERE ${searchConditions || 'TRUE'}
            ORDER BY ${server ? common_pg.PRICE_REQUESTS.LATEST_PER_ITEM_ORDER : 'i.id'}
        ) as search_results
        ORDER BY
            CASE
                WHEN true_match THEN 0
                WHEN match_type = 'exact' THEN 1
                ELSE 2 
            END, id ASC
        LIMIT 151;
        `

        try {
            const result = await pgPool.query(sqlQuery, values)
            const truncated = result.rows.length > 150
            res.status(200).json({success: true, result: result.rows, truncated: truncated})
        } catch(err) {
            console.log(err)
            res.status(500).json({success: false, message: `Server ERR`, result: null})
        }
    })

    app.get('/api/cratelist', async (req, res) => {
        const sqlQuery = `
        SELECT id, "CrateName"
        FROM crates
        ORDER BY id DESC
        `
        try {
            const result = await pgPool.query(sqlQuery)
            res.status(200).json({success: true, result: result.rows})
        } catch(err) {
            res.status(500).json({success: false, message: `Server ERR`, result: null})
        }
    })

    app.get('/api/taglist', (req, res) => {
        res.status(200).json(tags)
    })

    app.get('/api/search/advanced', async (req, res) => {
        const input = req.query.query
        const server = req.query.selectedServer ? Number(req.query.selectedServer) : false
        const crate = req.query.crate ? Number(req.query.crate) : false
        const tags = req.query.tags
      ? (Array.isArray(req.query.tags) ? req.query.tags : [req.query.tags]) 
      : [];
      const minPrice = req.query.minPrice ? Number(req.query.minPrice) : false
      const maxPrice = req.query.maxPrice ? Number(req.query.maxPrice) : false
      const pricedOnly = req.query.pricedOnly
        if ((server !== false && ![0,1,2,3].includes(server)) || (crate && isNaN(crate)) || (minPrice && (isNaN(minPrice) || !Number.isInteger(minPrice))) || (maxPrice && (isNaN(maxPrice) || !Number.isInteger(maxPrice))) || tags.length > 50) return res.status(400).json({success: false, message: "Missing or invalid search param", result: null})
const values = input ? [input] : [];
let paramIndex = input ? 2 : 1;

//anything in quotes becomes strictly required
const quotedPhrases = [];
const unquotedInput = input ? String(input).replace(/"([^"]+)"/g, (_, phrase) => {
    const trimmedPhrase = phrase.trim();
    if (trimmedPhrase) quotedPhrases.push(trimmedPhrase);
    return ' ';
}).trim() : '';
const phraseConditions = quotedPhrases.map(phrase => {
    const placeholder = `$${paramIndex}`;
    values.push(`%${phrase}%`);
    paramIndex++;
    return `i.item_name ILIKE ${placeholder}`;
});

let serverCondition = "";
if (server) {
    serverCondition = common_pg.PRICE_REQUESTS.ACCEPTED_PRICE_JOIN(`$${paramIndex}`);
    values.push(Number(server));
    paramIndex++;
}

let crateCondition = "";
if (crate) {
    crateCondition = `i.crate_id = $${paramIndex}`;
    values.push(Number(crate));
    paramIndex++;
}

let tagCondition = ""
if (tags) {
    tagCondition = `tags @> $${paramIndex}::text[]`
    values.push(tags)
    paramIndex++
}

let minPriceCondition = ""
if (serverCondition && minPrice) {
    minPriceCondition = `(CASE WHEN p.is_range THEN p.max_price ELSE p.price END) >= $${paramIndex}::int`
    values.push(minPrice)
    paramIndex++
}

let maxPriceCondition = ""
if (serverCondition && maxPrice) {
    maxPriceCondition = `p.price <= $${paramIndex}::int`
    values.push(maxPrice)
    paramIndex++
}

let pricedOnlyCondition = ""
if (serverCondition && pricedOnly) pricedOnlyCondition = "p.price IS NOT NULL"

const selectedColumns = serverCondition ? common_pg.ITEM_DATA_REQUESTS.SELECTED_COLUMNS.WITH_SERVER : common_pg.ITEM_DATA_REQUESTS.SELECTED_COLUMNS.NO_SERVER

const conditions = [
    unquotedInput ? `(to_tsvector('simple', item_human) @@ plainto_tsquery('simple', $1)
        OR to_tsvector('english', item_human) @@ plainto_tsquery('english', $1))` : null,
    ...phraseConditions,
    crateCondition,
    tagCondition,
    minPriceCondition,
    maxPriceCondition,
    pricedOnlyCondition
].filter(Boolean).join(' AND ')

const filters = conditions ? `WHERE ${conditions}` : ''

const trueMatchPlaceholder = input ? `$${paramIndex}` : null;
if (input) {
    values.push(`%${String(input).replace(/"/g, '').trim()}%`);
    paramIndex++;
}

const inputFilter = input ? `,
        CASE 
            WHEN to_tsvector('simple', item_human) @@ plainto_tsquery('simple', $1) THEN 'exact'
            ELSE 'fuzzy'
        END as match_type,
        (i.item_name ILIKE ${trueMatchPlaceholder}) AS true_match
` : ''

const ordering = input
  ? `ORDER BY CASE WHEN true_match THEN 0 WHEN match_type = 'exact' THEN 1 ELSE 2 END, id ASC`
  : `ORDER BY id ASC`

const sqlQuery = `
SELECT * FROM (
    SELECT DISTINCT ON (i.id)
        ${selectedColumns}${inputFilter}
    FROM items i
    ${serverCondition}
    ${filters}
    ORDER BY ${serverCondition ? common_pg.PRICE_REQUESTS.LATEST_PER_ITEM_ORDER : 'i.id'}
) AS search_results
 ${ordering}
 LIMIT 151;
`

        try {
            const result = await pgPool.query(sqlQuery, values);
            const truncated = result.rows.length > 150
            if (truncated) result.rows = result.rows.slice(0, 150)
            res.status(200).json({success: true, result: result.rows, truncated: truncated})
        } catch(e) {
            res.status(500).json({success: false, message: `Likely server error: ${e}`, result: null})
            console.log(e)
        }
    })

    app.get('/api/countprices', async (req, res) => {
        const sqlQuery = `
        SELECT COUNT(DISTINCT item_id)
        FROM price_submissions
        WHERE status = 'accepted'`
        try {
            const result = await pgPool.query(sqlQuery)
            res.status(200).json({success: true, result: result.rows[0].count})
        } catch(e) {
            res.status(500).json({success: false, message: `ERROR: ${e}`})
        }
    })

    app.get('/api/recents/:serverid', async (req, res) => {
        const server = Number(req.params.serverid)
        if (![0, 1, 2, 3].includes(server)) return res.status(400).json({message: "Invalid server id", success: false, result: null})
        const sqlQuery = `
        SELECT *
        FROM (
            SELECT DISTINCT ON (i.id)
                i.*,
                ${common_pg.ITEM_DATA_REQUESTS.PRICE_COLUMNS},
                ${common_pg.ITEM_DATA_REQUESTS.USER_COLUMNS}
            FROM price_submissions p
            ${common_pg.PRICE_REQUESTS.ACCEPTED_PRICE_HISTORY_JOIN('$1')}
            ORDER BY ${common_pg.PRICE_REQUESTS.LATEST_PER_ITEM_ORDER}
        ) sub
        ORDER BY recom_timestamp DESC
        LIMIT 10;    
        `
        const values = [server]
        try {
            const result = await pgPool.query(sqlQuery, values)
            res.status(200).json({success: true, result: result.rows})
        } catch(e) {
            res.status(500).json({success: false, result: null})
        }
    })

    app.get('/api/checkpending/:serverid/:itemid', async (req, res) => {
        if (req.session?.user?.role !== 'staff' && req.session?.user?.role !== 'admin') return res.status(401).json({success: false, message: "Role required: staff"})
        const server = Number(req.params.serverid)
        const item = Number(req.params.itemid)
        if (isNaN(server) || isNaN(item)) return res.status(400).json({success: false, message: "Server ID and Item ID must be numbers."})
        const sqlQuery = `
        SELECT 
            EXISTS (
                SELECT 1 FROM price_submissions
                WHERE server_id = $1 AND item_id = $2 AND status = 'pending'
            ) AS has_pending,
            EXISTS (
                SELECT 1 FROM price_submissions
                WHERE server_id = $1 AND item_id = $2 AND status = 'pending' AND submitted_by = $3
            ) AS has_user_pending
        `
        const values = [server, item, req.session.user.id]
        try {
        const result = await pgPool.query(sqlQuery, values)
        res.status(200).json({success: true, isPending: result.rows[0].has_pending, isPersonal: result.rows[0].has_user_pending})
        } catch(e) {
            console.error(e)
            res.status(500).json({success: false, message: "Internal server error."})
        }
    })

    app.get('/api/groups/:page', async (req, res) => {
        if (req.session?.user?.role !== 'staff' && req.session?.user?.role !== 'admin') return res.status(401).json({success: false, message: "Role required: staff"})
        const adminview = !!JSON.parse(req.query.do_manage)
        if (adminview && req.session?.user?.role !== 'admin') return res.status(403).json({success: false, message: "Admin role required for management access"})
        let page = Number(req.params.page) || 1
        if (page > 100 || page < 1) page = 1;
        const limit = 100
        const offset = (page-1)*limit
        const sqlQuery = `
        SELECT
        gs.*,
        u.username AS username
        FROM group_submissions gs
        LEFT JOIN users u ON gs.submitted_by = u.discord_id
        ${adminview ? '' : `WHERE gs.submitted_by = $3`}
        ORDER BY gs.timestamp DESC, gs.group_id DESC
        LIMIT $1 OFFSET $2
        `
        const values = [limit, offset]
        if (!adminview) values.push(req.session.user.id)
        
        try {
            const result = await pgPool.query(sqlQuery, values)
            res.status(200).json({success: true, result: result.rows})
        } catch(e) {
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.get('/api/pagecount/groups', async (req, res) => {
        if (req.session?.user?.role !== 'staff' && req.session?.user?.role !== 'admin') return res.status(401).json({success: false, message: "Role required: staff"})
        const adminview = req.query.do_manage ? !!JSON.parse(req.query.do_manage) : false
        if (adminview && req.session?.user?.role !== 'admin') return res.status(403).json({success: false, message: "Admin role required for management access"})
        const sqlQuery = `
        SELECT COUNT(*) AS groups
        FROM group_submissions
        ${adminview ? '' : `WHERE submitted_by = $1`}    
        `
        const values = []
        if (!adminview) values.push(req.session.user.id)

        try {
            const result = await pgPool.query(sqlQuery, values)
            res.status(200).json({success: true, count: Math.ceil(result.rows[0].groups/100)})
        } catch(e) {
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.get('/api/viewgroup/:id', async (req, res) => {
        const group_id = Number(req.params.id)
        if (req.session?.user?.role !== 'staff' && req.session?.user?.role !== 'admin') return res.status(401).json({success: false, message: "Role required: staff"})
        if (isNaN(group_id)) return res.status(400).json({success: false, message: "Invalid group id"})
        const sqlQuery = `
        SELECT
        i.id,
        i.item_name,
        i.tags,
        i.updated_at,
        i.crate_id,
        i.win_chance,
        i.rarity_human,
        c."CrateName" AS crate_name
        FROM group_submissions gs
        CROSS JOIN LATERAL unnest(gs.item_id::INT[]) WITH ORDINALITY AS u(id, ord)
        JOIN items i ON i.id = u.id
        LEFT JOIN crates c ON i.crate_id = c.id
        WHERE gs.group_id = $1
        ORDER BY u.ord
        `

        try {
            const result = await pgPool.query(sqlQuery, [group_id])
            res.status(200).json({success: true, result: result.rows})
        } catch(e) {
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.post('/api/updatestatus/groups', async (req, res) => {
        if (req.session?.user?.role == 'admin') {
            const input = req.body
            if (!input.type || !input.submission_id || !['accepted', 'denied', 'pending'].includes(input.type)) return res.status(400).json({success: false, message: "Missing or invalid arguments"})
            const sqlQuery = `
            UPDATE group_submissions
            SET status = $1
            WHERE group_id = $2
            `
            const secondQuery = `
            UPDATE price_submissions
            SET status = $1
            WHERE group_id = $2
            `
            const data = [input.type, input.submission_id]

            try {
                const result = await pgPool.query(sqlQuery, data)
                const second = await pgPool.query(secondQuery, data)
                res.status(200).json({success: true, message: "Updated"})
            } catch(error) {
                res.status(500).json({success: false, message: `An error occurred.`})
                console.log(error)
            }
        } else {
            res.status(403).json({success: false, message: "Role required: admin"})
        }
    })

    app.get('/api/itemorder/:direction', async (req, res) => {
        const direction = req.params.direction
        const id = req.query.id
        if (!['next', 'previous'].includes(direction)) return res.status(400).json({success: false, message: "Invalid direction"})
        if (!id || isNaN(id) || id < 1) return res.status(400).json({success: false, message: "Invalid item id"})
        const sqlQuery = `
        SELECT id
        FROM items
        WHERE id ${direction == 'next' ? '>' : '<'} $1
        ORDER BY id ${direction == 'next' ? 'ASC' : 'DESC'}
        LIMIT 1
        `
        try {
            const result = await pgPool.query(sqlQuery, [id])
            res.status(200).json({success: true, id: result.rows[0].id})
        } catch(e) {
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.post('/api/purchaseplan/new', async (req, res) => {
        const input = req.body
        if (!input) return res.status(400).json({success: false, message: "what on earth could you possibly have done to achieve this"})
        if (!req.session || !req.session.user) return res.status(401).json({success: false, message: "Unauthenticated"})
        if (isNaN(Number(input.server)) || ![0,1,2,3].includes(input.server) || !Array.isArray(input.items) || input.items.length < 1 || !input.name || typeof input.name !== 'string' || !/^[\w ]+$/.test(input.name) || input.name.length > 50 || typeof input.is_public !== 'boolean' || input.items.length > 25) return res.status(400).json({success: false, message: "Invalid input"})
        if (matcher.hasMatch(input.name)) return res.status(418).json({success: false, message: "You can't name your purchase plan that."})

        let uploadItems = []
        const ids = []
        for (const item of input.items) {
            if (typeof item !== 'object' || item === null) {
                return res.status(400).json({success: false, message: "Invalid input (2)"})
            }
            const id = Number(item.id)
            if (!Number.isInteger(id) || id < 0 || id > 2147483647) {
                return res.status(400).json({success: false, message: "Invalid input (2)"})
            }
            if (typeof item.count !== 'number' || !Number.isInteger(item.count) || item.count < 1 || item.count > 10) {
                return res.status(400).json({success: false, message: "Invalid input (2)"})
            }
            uploadItems.push(JSON.stringify({id, count: item.count, obtained: 0}))
            ids.push(id)
        }

        const sqlQuery = `
        WITH requested AS (
            SELECT DISTINCT unnest($6::int[]) AS id
        ),
        valid AS (
            SELECT r.id FROM requested r
            JOIN items i ON i.id = r.id
        )
        
        INSERT INTO purchase_plans (user_id, is_public, is_preset, name, items, server_id)
        SELECT $1::text, $2::boolean, FALSE, $3::text, $4::jsonb[], $5::int
        WHERE (SELECT count(*) FROM valid) = (SELECT count(*) FROM requested)
        RETURNING *
        `
        const values = [req.session.user.id, input.is_public, input.name, uploadItems, input.server, ids]

        try {
            const response = await pgPool.query(sqlQuery, values)
            if (response.rows.length === 0) {
                return res.status(400).json({success: false, message: "Invalid item id (3)"})
            }
            res.status(200).json({success: true, redirect_id: response.rows[0].id, message: "Uploaded"})
        } catch(e) {
            console.error("/purchaseplan/new: " + e)
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.get('/api/itemset', async (req, res) => {
        let ids = req.query?.item
        if (!ids) return res.status(400).json({success: false, message: "You didn't request any items."})
        if (!Array.isArray(ids)) ids = [ids]
        if (ids.length > 50) return res.status(400).json({success: false, message: "Too many items"})

        const finalItems = []
        for (const item of ids) {
            const n = Number(item)
            if (isNaN(n) || Math.round(n) !== Number(item)) return res.status(400).json({success: false, message: "All ids must be valid integers."})
            finalItems.push(Number(item))
        }

        const server = Number(req.query.server)

        if (typeof server !== 'number' || ![0,1,2,3].includes(server)) return res.status(400).json({success: false, message: "No valid server detected."})

        const sqlQuery = `
        SELECT DISTINCT ON (i.id)
        ${common_pg.ITEM_DATA_REQUESTS.SELECTED_COLUMNS.WITH_SERVER}
        FROM items i
        ${common_pg.PRICE_REQUESTS.ACCEPTED_PRICE_JOIN('$2')}
        WHERE i.id = ANY($1::int[])
        ORDER BY ${common_pg.PRICE_REQUESTS.LATEST_PER_ITEM_ORDER};
        `

        try {
            const result = await pgPool.query(sqlQuery, [finalItems, server])
            res.status(200).json({success: true, result: result.rows})
        } catch(e) {
            console.error(e)
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.get('/api/purchaseplan/view/:id', async (req, res) => {
        const id = Number(req.params.id)
        if (!id || isNaN(id) || Math.round(id) !== id || id < 1) return res.status(400).json({success: false, message: "Plan ID not present or incorrect"})
        const sqlQuery = `
        SELECT plan.*, u.username AS username FROM purchase_plans plan
        LEFT JOIN users u ON u.discord_id = plan.user_id
        WHERE plan.id = $1
        `
        const secondQuery = `
        SELECT DISTINCT ON (i.id)
        ${common_pg.ITEM_DATA_REQUESTS.SELECTED_COLUMNS.WITH_SERVER}
        FROM items i
        ${common_pg.PRICE_REQUESTS.ACCEPTED_PRICE_JOIN('$2')}
        WHERE i.id = ANY($1::int[])
        ORDER BY ${common_pg.PRICE_REQUESTS.LATEST_PER_ITEM_ORDER};
        `

        try {
            const response1 = await pgPool.query(sqlQuery, [id])
            if (!response1.rows || response1.rows.length < 1) return res.status(404).json({success: false, message: "Couldn't find that plan."})
            if (!response1.rows[0].is_public && req.session?.user?.id !== response1.rows[0].user_id) return res.status(403).json({success: false, message: "No permission to access this plan"})

            const response2 = await pgPool.query(secondQuery, [response1.rows[0].items.map(item => item.id), response1.rows[0].server_id])

            res.status(200).json({success: true, plan: response1.rows[0], items: response2.rows})
        } catch(e) {
            console.error(e)
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.post('/api/purchaseplan/edit/:id', async (req, res) => {
        const plan_id = req.params.id
        const input = req.body
        if (!input || isNaN(input.server) || ![0,1,2,3].includes(input.server) || !Array.isArray(input.items) || input.items.length < 1 || typeof input.is_public !== 'boolean') return res.status(400).json({success: false, message: "Invalid parameters. Hint: Even if you aren't updating all properties, you must still include the items body, public status, and server id."})
        
        let uploadItems = []
        for (const item of input.items) {
            if (typeof item.id !== 'number' || typeof item.count !== 'number' || typeof item.obtained !== 'number' || item.count > 10 || item.count < 1 || item.obtained < 0 || item.obtained > item.count || !Number.isInteger(item.id) || !Number.isInteger(item.count) || !Number.isInteger(item.obtained)) return res.status(400).json({success: false, message: "Invalid item body"})
            uploadItems.push(JSON.stringify({id: item.id, count: item.count, obtained: item.obtained}))
        }

        const sqlQuery = `
        SELECT id, user_id
        FROM purchase_plans
        WHERE id = $1
        `
        const secondQuery = `
        UPDATE purchase_plans
        SET items = $1::jsonb[], is_public = $2, server_id = $3, updated_at = NOW()
        WHERE id = $4
        `
        try {
            const result = await pgPool.query(sqlQuery, [plan_id])
            if (result.rows.length < 1) return res.status(404).json({success: false, message: "Couldn't find that plan."})
            if (result.rows[0].user_id !== req.session.user?.id) return res.status(403).json({success: false, message: "That isn't your purchase plan."})

            const result2 = await pgPool.query(secondQuery, [uploadItems, input.is_public, input.server, plan_id])
            res.status(200).json({success: true, message: "Updated"})
        } catch(e) {
            console.error('/purchaseplan/edit: ' + e)
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.get('/api/purchaseplan/my-plans', async (req, res) => {
        if (!req.session || !req.session.user?.id) return res.status(401).json({success: false, message: "Not logged in"})

        const sqlQuery = `
        SELECT *
        FROM purchase_plans
        WHERE user_id = $1
        ORDER BY updated_at DESC
        `

        try {
            const result = await pgPool.query(sqlQuery, [req.session.user.id])
            res.status(200).json({success: true, result: result.rows})
        } catch(e) {
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.get('/api/purchaseplan/presets', async (req, res) => {
        const sqlQuery = `
        SELECT plan.*, u.username
        FROM purchase_plans plan
        LEFT JOIN users u ON plan.user_id = u.discord_id
        WHERE is_preset
        ORDER BY updated_at DESC
        LIMIT 5
        `

        try {
            const result = await pgPool.query(sqlQuery)
            res.status(200).json({success: true, result: result.rows})
        } catch(e) {
            console.log(e)
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.post('/api/requestprice/:itemid/:serverid', async (req, res) => {
        if (!req.session || !req.session.user?.id) return res.status(401).json({success: false, message: "Not logged in"})

        const item = Number(req.params.itemid)
        const server = Number(req.params.serverid)

        if (isNaN(item) || item < 1 || !Number.isInteger(item) || ![0,1,2,3].includes(server)) return res.status(400).json({success: false, message: "Invalid item or server ID"})

        const query = `
        INSERT INTO price_change_requests (item_id, server_id, user_id)
        VALUES ($1, $2, $3)
        `

        try {
            const result = await pgPool.query(query, [item, server, req.session.user.id])

            res.status(200).json({success: true, message: "Created request"})
        } catch(e) {
            if (e.code === '23503') {
                return res.status(404).json({success: false, message: "Item not found"})
            }
            if (e.code === '23505') {
                return res.status(409).json({ error: 'Already requested' });
            }
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.post('/api/notify-top-requested', async (req, res) => {
        if (!req.session || req.session?.user?.role !== 'admin') return res.status(403).json({success: false, message: "No permission"})

        try {
            const today = new Date().toISOString().slice(0,10)

            const tryA = await pgPool.query(`
                INSERT INTO job_log (job_name, run_date)
                VALUES ('top-requested-notification-manual', $1)
                ON CONFLICT (job_name, run_date) DO NOTHING
                RETURNING id
            `, [today])

            if (tryA.rowCount === 0) {
                console.log("Did not activate ping as one has already been manually triggered today")
                return res.status(409).json({success: false, message: "Manual trigger already occurred today"})
            }

            const result = await notifyTopRequested()

            if (!result) return res.status(500).json({success: false, message: "Internal server error"})
            return res.status(200).json({success: true, message: "Notified"})
        } catch(e) {
            console.error("An error occurred when notifying.")
            console.error(e)
            res.status(500).json({success: false, message: "Internal server error"})
        }
    })

    app.get('/api/mod/itemset/:server', async (req, res) => {
        const MAX_ITEMS = 150
        const MAX_NAME_LENGTH = 80
        try {
            if (!/^[0-3]$/.test(req.params.server)) {
                return res.status(400).json({ success: false, message: "Invalid server" });
            }
            const server = Number(req.params.server);

            const raw = req.query.item;
            const items = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [];

            if (items.length < 1) {
            if (MOD_DEBUG) console.log("[MOD DEBUG] Empty request")
            return res.status(400).json({ success: false, message: "No items" });
            }
            if (items.length > MAX_ITEMS) {
                if (MOD_DEBUG) console.log(`[MOD DEBUG] Too many items (${items.length})`)
                return res.status(413).json({ success: false, message: "Too many items" });
            }

            for (const s of items) {
                if (typeof s !== 'string' || s.length === 0 || s.length > MAX_NAME_LENGTH || s.includes('\u0000')) {
                    if (MOD_DEBUG) console.log(`[MOD DEBUG] Invalid item name (${s})`)
                    return res.status(400).json({ success: false, message: "Invalid item name" });
                }
            }
            const unique = [...new Set(items)];
        
            const sqlQuery = `
            WITH req AS (
                SELECT n.name AS requested,
                    public.normalize_item_name(n.name) AS norm
                FROM unnest($1::text[]) AS n(name)
            )
            SELECT r.requested, lp.price, lp.max_price, m.id IS NULL AS unmatched
            FROM req r
            LEFT JOIN LATERAL (
                SELECT c.id
                FROM (
                    SELECT i.id,
                        i.normalized_item_name = r.norm AS exact,
                        count(*) OVER (PARTITION BY i.normalized_item_name = r.norm) AS n
                    FROM items i
                    WHERE r.norm <> ''
                        AND (i.normalized_item_name = r.norm
                        OR i.normalized_item_name ~ ('^' || r.norm || ' [0-9]+$'))
                    ORDER BY exact DESC
                    LIMIT 1
                ) c
                WHERE c.n = 1
            ) m ON true
            LEFT JOIN LATERAL (
                SELECT p.price, p.max_price
                FROM price_submissions p
                WHERE p.item_id = m.id
                AND p.server_id = $2::int
                ORDER BY ${common_pg.PRICE_REQUESTS.EFFECTIVE_TIMESTAMP_DESC}
                LIMIT 1
            ) lp ON true;
            `

            const values = [unique, server]

            const response = await pgPool.query(sqlQuery, values)

            const toReturn = Object.create(null)

            for (const row of response.rows) {
                toReturn[row.requested] = row.unmatched ? 'UNMATCHED' : formatStringPriceRange(row)
            }

            res.status(200).json(toReturn)
        } catch (err) {
            console.error(err);
            res.status(500).json({ success: false, message: "Server error" });
        }
    })

    //   ----------------------------------------------------------------------
    //   [ ALL ENDPOINTS ABOVE THIS LINE                                      ]
    //   ----------------------------------------------------------------------

    process.on('uncaughtException', (err) => {
        console.error('UNCAUGHT EXCEPTION:', err.stack)
    })
    process.on('unhandledRejection', (err) => {
        console.error('UNHANDLED REJECTION:', err)
    })

    app.get('/~/*any', (req, res) => {
        res.sendFile(path.join(__dirname, '..', 'frontend', 'index.html'))
    })

    app.get(['/~', '/~/'], (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'frontend', 'index.html'))
})

    app.get("/*any", (req, res) => {
        if (req.path.startsWith('/api') || req.path.includes('.') || req.path.startsWith('/~')) {
        return res.status(404).send("404 Unknown asset")
    }
        res.redirect(302, `/~${req.originalUrl}`)
    })

    app.use((err, req, res, next) => {
        console.error(err.stack)
        res.set('X-Error-Source', 'app-error-handler')
        res.status(500).send('Internal server error')
    })

    let tags = []
app.listen(5000, '0.0.0.0', async () => {
    console.log("Fetching tags...")
    tags = await getTags()
    console.log(`BCpricer running at port 5000`);
});
