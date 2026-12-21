/**
 * Knight Bot - A WhatsApp Bot
 * Copyright (c) 2024 Professor
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the MIT License.
 */
require('./settings')
const fs = require('fs')
const { rmSync } = fs
const chalk = require('chalk')
const PhoneNumber = require('awesome-phonenumber')
const { handleMessages, handleGroupParticipantUpdate, handleStatus } = require('./main')
const { handleAntibotDetection } = require('./commands/antibot')
const { smsg } = require('./lib/myfunc')
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    jidDecode,
    jidNormalizedUser,
    makeCacheableSignalKeyStore,
    delay,
    Browsers
} = require('@whiskeysockets/baileys')
const viewOnce = require('./lib/viewOnce')
const NodeCache = require('node-cache')
const pino = require('pino')
const readline = require('readline')
const qrcode = require('qrcode-terminal')
const store = require('./lib/lightweight_store')
const settings = require('./settings')

// Initialize store
store.readFromFile()
setInterval(() => store.writeToFile(), settings.storeWriteInterval || 10000)

// Memory optimization - Force garbage collection if available
setInterval(() => {
    if (global.gc) {
        global.gc()
        console.log('🧹 Garbage collection completed')
    }
}, 60_000)

// Memory monitoring (trigger GC instead of killing the process on Termux)
setInterval(() => {
    const used = process.memoryUsage().rss / 1024 / 1024
    if (used > 400) {
        console.log(`⚠️ RAM high (${Math.round(used)}MB)`)
        if (global.gc) global.gc()
    }
}, 30_000)

const owner = JSON.parse(fs.readFileSync('./data/owner.json'))
global.botname = 'KNIGHT BOT'
global.themeemoji = '•'

const useMobile = process.argv.includes('--mobile')
let authMode = process.argv.includes('--qr')
    ? 'qr'
    : process.argv.includes('--pairing-code')
        ? 'pairing'
        : null
let pendingPhoneNumber = null
let isReconnecting = false

function ask(promptText) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
        rl.question(promptText, (answer) => {
            rl.close()
            resolve(answer.trim())
        })
    })
}

async function resolveAuthChoice(isRegistered) {
    if (isRegistered) return

    if (!authMode) {
        if (process.stdin.isTTY) {
            console.log(chalk.cyan('\n=== KnightBot Login Method ==='))
            console.log(chalk.white('1. QR Code'))
            console.log(chalk.white('2. Phone Number (Pairing Code)'))
            const choice = await ask(chalk.green('Choose option (1 or 2): '))
            authMode = choice === '1' ? 'qr' : 'pairing'
        } else {
            // Non-interactive fallback (panels/pm2)
            authMode = settings.ownerNumber ? 'pairing' : 'qr'
        }
    }

    if (authMode === 'pairing' && !pendingPhoneNumber) {
        if (useMobile) throw new Error('Cannot use pairing code with mobile api')

        let rawNumber = ''
        if (process.stdin.isTTY) {
            rawNumber = await ask(
                chalk.greenBright('\nEnter your WhatsApp number (with country code, no + or spaces)\nExample: 254712345678 : ')
            )
        } else {
            rawNumber = String(settings.ownerNumber || global.phoneNumber || '')
        }

        const cleaned = rawNumber.replace(/[^0-9]/g, '')
        if (!cleaned || !PhoneNumber('+' + cleaned).isValid()) {
            console.log(chalk.red('❌ Invalid phone number. Include country code, digits only (e.g., 254712345678).'))
            process.exit(1)
        }
        pendingPhoneNumber = cleaned
    }
}

async function startXeonBotInc() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState('./session')

        // Prompt BEFORE opening the WebSocket so it cannot time out while you type
        await resolveAuthChoice(state.creds.registered)

        let version
        try {
            const latest = await fetchLatestBaileysVersion()
            version = latest.version
        } catch (err) {
            console.log(chalk.yellow('⚠️ Could not fetch latest Baileys version, using built-in default.'))
        }

        const msgRetryCounterCache = new NodeCache()
        let pairingRequested = false
        let pairingTimer = null

        const androidBrowser = typeof Browsers.android === 'function'
            ? Browsers.android('13')
            : ['Ubuntu', 'Chrome', '20.0.04']

        const socketOptions = {
            logger: pino({ level: 'silent' }),
            // WhatsApp only delivers view-once media to Android identities; pair as web, then switch
            browser: state.creds.me ? androidBrowser : ['Ubuntu', 'Chrome', '20.0.04'],
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(
                    state.keys,
                    pino({ level: 'fatal' }).child({ level: 'fatal' })
                ),
            },
            markOnlineOnConnect: true,
            generateHighQualityLinkPreview: true,
            syncFullHistory: false,
            getMessage: async (key) => {
                const jid = jidNormalizedUser(key.remoteJid)
                const msg = await store.loadMessage(jid, key.id)
                return msg?.message || ''
            },
            msgRetryCounterCache,
            defaultQueryTimeoutMs: 60000,
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 10000,
        }
        if (version) socketOptions.version = version

        const XeonBotInc = makeWASocket(socketOptions)

        const requestPairingOnce = async () => {
            if (
                pairingRequested ||
                authMode !== 'pairing' ||
                state.creds.registered ||
                !pendingPhoneNumber
            ) {
                return
            }
            pairingRequested = true
            try {
                let code = await XeonBotInc.requestPairingCode(pendingPhoneNumber)
                code = code?.match(/.{1,4}/g)?.join('-') || code
                console.log('\n' + chalk.black(chalk.bgGreen(' Your Pairing Code: ')), chalk.bold.white(` ${code} `))
                console.log(chalk.yellow(
                    '\nEnter this code in WhatsApp:\n' +
                    '1. Open WhatsApp > Settings > Linked Devices\n' +
                    '2. Tap "Link a Device" > "Link with phone number instead"\n' +
                    '3. Enter the code above\n'
                ))
            } catch (error) {
                pairingRequested = false
                console.error(chalk.red('Failed to request pairing code:'), error?.message || error)
            }
        }

        // Save credentials when they update
        XeonBotInc.ev.on('creds.update', saveCreds)
        store.bind(XeonBotInc.ev)

        // Message handling (single listener — handles status@broadcast too)
        XeonBotInc.ev.on('messages.upsert', async (chatUpdate) => {
            try {
                for (const m of chatUpdate.messages) viewOnce.cacheViewOnce(m)
                const mek = chatUpdate.messages[0]
                if (!mek?.message) return

                mek.message = Object.keys(mek.message)[0] === 'ephemeralMessage'
                    ? mek.message.ephemeralMessage.message
                    : mek.message

                if (mek.key?.remoteJid === 'status@broadcast') {
                    await handleStatus(XeonBotInc, chatUpdate)
                    return
                }

                if (!XeonBotInc.public && !mek.key?.fromMe && chatUpdate.type === 'notify') {
                    const isGroup = mek.key?.remoteJid?.endsWith('@g.us')
                    if (!isGroup) return
                }

                // Antibot must run before BAE5 drop
                if (mek.key?.remoteJid?.endsWith('@g.us') && !mek.key.fromMe) {
                    try {
                        await handleAntibotDetection(XeonBotInc, mek)
                    } catch (abErr) {
                        console.error('[antibot] upsert hook:', abErr?.message || abErr)
                    }
                }

                if (mek.key?.id?.startsWith('BAE5') && mek.key.id.length === 16) return

                if (XeonBotInc?.msgRetryCounterCache) {
                    XeonBotInc.msgRetryCounterCache.clear()
                }

                try {
                    await handleMessages(XeonBotInc, chatUpdate, true)
                } catch (err) {
                    console.error('Error in handleMessages:', err)
                    if (mek.key?.remoteJid) {
                        await XeonBotInc.sendMessage(mek.key.remoteJid, {
                            text: '❌ An error occurred while processing your message.',
                            contextInfo: {
                                forwardingScore: 1,
                                isForwarded: true,
                                forwardedNewsletterMessageInfo: {
                                    newsletterJid: '120363161513685998@newsletter',
                                    newsletterName: 'KnightBot MD',
                                    serverMessageId: -1
                                }
                            }
                        }).catch(console.error)
                    }
                }
            } catch (err) {
                console.error('Error in messages.upsert:', err)
            }
        })

        XeonBotInc.decodeJid = (jid) => {
            if (!jid) return jid
            if (/:\d+@/gi.test(jid)) {
                const decode = jidDecode(jid) || {}
                return decode.user && decode.server ? `${decode.user}@${decode.server}` : jid
            }
            return jid
        }

        XeonBotInc.ev.on('contacts.update', (update) => {
            for (const contact of update) {
                const id = XeonBotInc.decodeJid(contact.id)
                if (store && store.contacts) store.contacts[id] = { id, name: contact.notify }
            }
        })

        XeonBotInc.getName = (jid, withoutContact = false) => {
            const id = XeonBotInc.decodeJid(jid)
            withoutContact = XeonBotInc.withoutContact || withoutContact
            let v
            if (id.endsWith('@g.us')) {
                return new Promise(async (resolve) => {
                    v = store.contacts[id] || {}
                    if (!(v.name || v.subject)) v = (await XeonBotInc.groupMetadata(id).catch(() => ({}))) || {}
                    resolve(v.name || v.subject || PhoneNumber('+' + id.replace('@s.whatsapp.net', '')).getNumber('international'))
                })
            }
            const selfId = XeonBotInc.user?.id ? XeonBotInc.decodeJid(XeonBotInc.user.id) : ''
            v = id === '0@s.whatsapp.net'
                ? { id, name: 'WhatsApp' }
                : id === selfId
                    ? XeonBotInc.user
                    : (store.contacts[id] || {})
            return (withoutContact ? '' : v.name) || v.subject || v.verifiedName || PhoneNumber('+' + jid.replace('@s.whatsapp.net', '')).getNumber('international')
        }

        XeonBotInc.public = true
        XeonBotInc.serializeM = (m) => smsg(XeonBotInc, m, store)

        // Connection handling
        XeonBotInc.ev.on('connection.update', async (s) => {
            const { connection, lastDisconnect, qr } = s

            if (qr) {
                if (authMode === 'qr') {
                    console.log(chalk.yellow('\n📱 Scan this QR Code in WhatsApp > Linked Devices:\n'))
                    qrcode.generate(qr, { small: true })
                } else if (authMode === 'pairing' && !state.creds.registered) {
                    if (pairingTimer) clearTimeout(pairingTimer)
                    await requestPairingOnce()
                }
            }

            if (connection === 'connecting') {
                console.log(chalk.yellow('🔄 Connecting to WhatsApp...'))
                if (authMode === 'pairing' && !state.creds.registered && !pairingRequested) {
                    if (pairingTimer) clearTimeout(pairingTimer)
                    pairingTimer = setTimeout(requestPairingOnce, 3500)
                }
            }

            if (connection === 'open') {
                if (pairingTimer) clearTimeout(pairingTimer)
                console.log(chalk.yellow(`\n🌿 Connected to => ` + JSON.stringify(XeonBotInc.user, null, 2)))

                try {
                    const botNumber = XeonBotInc.user.id.split(':')[0] + '@s.whatsapp.net'
                    await XeonBotInc.sendMessage(botNumber, {
                        text: `🤖 Bot Connected Successfully!\n\n⏰ Time: ${new Date().toLocaleString()}\n✅ Status: Online and Ready!\n\n✅ Make sure to join below channel`,
                        contextInfo: {
                            forwardingScore: 1,
                            isForwarded: true,
                            forwardedNewsletterMessageInfo: {
                                newsletterJid: '120363161513685998@newsletter',
                                newsletterName: 'KnightBot MD',
                                serverMessageId: -1
                            }
                        }
                    })
                } catch (error) {
                    console.error('Error sending connection message:', error.message)
                }

                await delay(1999)
                console.log(chalk.yellow(`\n\n                  ${chalk.bold.blue(`[ ${global.botname || 'KNIGHT BOT'} ]`)}\n\n`))
                console.log(chalk.cyan('< ================================================== >'))
                console.log(chalk.magenta(`\n${global.themeemoji || '•'} YT CHANNEL: MR UNIQUE HACKER`))
                console.log(chalk.magenta(`${global.themeemoji || '•'} GITHUB: mrunqiuehacker`))
                console.log(chalk.magenta(`${global.themeemoji || '•'} WA NUMBER: ${owner}`))
                console.log(chalk.magenta(`${global.themeemoji || '•'} CREDIT: MR UNIQUE HACKER`))
                console.log(chalk.green(`${global.themeemoji || '•'} 🤖 Bot Connected Successfully! ✅`))
                console.log(chalk.blue(`Bot Version: ${settings.version}`))
            }

            if (connection === 'close') {
                if (pairingTimer) clearTimeout(pairingTimer)
                const statusCode = lastDisconnect?.error?.output?.statusCode
                const errMsg = String(lastDisconnect?.error?.message || lastDisconnect?.error || '')
                const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401
                const isConflict =
                    statusCode === DisconnectReason.connectionReplaced ||
                    statusCode === 440 ||
                    /conflict|replaced/i.test(errMsg)
                const shouldReconnect = !isLoggedOut && !isConflict

                console.log(chalk.red(`Connection closed (${statusCode}): ${errMsg} — reconnecting: ${shouldReconnect}`))

                if (isConflict) {
                    console.log(chalk.yellow('⚠️ Session conflict: stop other running instances, then restart once.'))
                    return
                }

                if (isLoggedOut) {
                    try {
                        rmSync('./session', { recursive: true, force: true })
                        console.log(chalk.yellow('Session folder deleted. Run the bot again to re-authenticate.'))
                    } catch (error) {
                        console.error('Error deleting session:', error)
                    }
                    return
                }

                if (shouldReconnect && !isReconnecting) {
                    isReconnecting = true
                    console.log(chalk.yellow('Reconnecting in 5s...'))
                    await delay(5000)
                    isReconnecting = false
                    startXeonBotInc()
                }
            }
        })

        // Anticall handler
        const antiCallNotified = new Set()
        XeonBotInc.ev.on('call', async (calls) => {
            try {
                const { readState: readAnticallState } = require('./commands/anticall')
                const callState = readAnticallState()
                if (!callState.enabled) return
                for (const call of calls) {
                    const callerJid = call.from || call.peerJid || call.chatId
                    if (!callerJid) continue
                    try {
                        try {
                            if (typeof XeonBotInc.rejectCall === 'function' && call.id) {
                                await XeonBotInc.rejectCall(call.id, callerJid)
                            } else if (typeof XeonBotInc.sendCallOfferAck === 'function' && call.id) {
                                await XeonBotInc.sendCallOfferAck(call.id, callerJid, 'reject')
                            }
                        } catch {}

                        if (!antiCallNotified.has(callerJid)) {
                            antiCallNotified.add(callerJid)
                            setTimeout(() => antiCallNotified.delete(callerJid), 60000)
                            await XeonBotInc.sendMessage(callerJid, {
                                text: '📵 Anticall is enabled. Your call was rejected and you will be blocked.'
                            })
                        }
                    } catch {}
                    setTimeout(async () => {
                        try { await XeonBotInc.updateBlockStatus(callerJid, 'block') } catch {}
                    }, 800)
                }
            } catch {}
        })

        XeonBotInc.ev.on('group-participants.update', async (update) => {
            await handleGroupParticipantUpdate(XeonBotInc, update)
        })

        XeonBotInc.ev.on('status.update', async (status) => {
            await handleStatus(XeonBotInc, status)
        })

        XeonBotInc.ev.on('messages.reaction', async (status) => {
            await handleStatus(XeonBotInc, status)
        })

        return XeonBotInc
    } catch (error) {
        console.error('Error in startXeonBotInc:', error)
        if (!isReconnecting) {
            isReconnecting = true
            await delay(5000)
            isReconnecting = false
            startXeonBotInc()
        }
    }
}

startXeonBotInc().catch((error) => {
    console.error('Fatal error:', error)
    process.exit(1)
})

process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err)
})

process.on('unhandledRejection', (err) => {
    console.error('Unhandled Rejection:', err)
})
