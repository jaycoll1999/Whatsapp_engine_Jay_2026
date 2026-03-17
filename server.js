/**
 * Unified Backend Server with Integrated WhatsApp Engine
 * - Single Node.js process
 * - WhatsApp Engine as internal module
 * - Persistent sessions
 * - Auto-reconnection
 * - Health checks
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const QRCode = require('qrcode');
// Dynamic imports for ES modules
let makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion;

async function loadBaileys() {
    try {
        const baileys = await import('@whiskeysockets/baileys');
        makeWASocket = baileys.makeWASocket;
        useMultiFileAuthState = baileys.useMultiFileAuthState;
        DisconnectReason = baileys.DisconnectReason;
        Browsers = baileys.Browsers;
        fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion || baileys.fetchLatestWaWebVersion;
        console.log('✅ Baileys loaded successfully');
    } catch (error) {
        console.error('❌ Failed to load Baileys:', error);
        process.exit(1);
    }
}

/* =========================
   GLOBAL CRASH PROTECTION
========================= */
process.on('unhandledRejection', (reason, promise) => {
    console.error('🔥 UNHANDLED REJECTION:', reason);
    // Keep process alive
});

process.on('uncaughtException', (error) => {
    console.error('🔥 UNCAUGHT EXCEPTION:', error);
    // Keep process alive
});

/* =========================
   APP SETUP
========================= */
const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Configuration
const WHATSAPP_ENGINE_PORT = process.env.WHATSAPP_ENGINE_PORT || 3002;
const SESSION_DIR = path.join(__dirname, 'whatsapp_sessions');

// WhatsApp Engine State
const sessions = new Map();
const qrCache = new Map();
const connectionPromises = new Map();
let isEngineInitialized = false;

/* =========================
   LOGGER
========================= */
function log(level, msg, data = null) {
    const time = new Date().toISOString();
    const prefix = `[${time}] [${level.toUpperCase()}]`;
    console.log(`${prefix} ${msg}`);
    if (data) {
        try {
            console.log(JSON.stringify(data, null, 2));
        } catch (e) {
            console.log('Data serialization failed:', e.message);
        }
    }
}

/* =========================
   AUTH STATE MANAGER
========================= */
async function ensureAuthDir(deviceId) {
    const authDir = path.join(SESSION_DIR, deviceId);
    try {
        if (!fs.existsSync(authDir)) {
            fs.mkdirSync(authDir, { recursive: true });
            log('info', `Created auth directory: ${authDir}`);
        }
        return authDir;
    } catch (error) {
        log('error', `Failed to create auth dir for ${deviceId}`, error);
        throw error;
    }
}

/* =========================
   QR HANDLER
========================= */
async function handleQR(deviceId, qr) {
    try {
        log('info', `QR received for device: ${deviceId}`);
        const base64 = await QRCode.toDataURL(qr);

        qrCache.set(deviceId, base64);

        const session = sessions.get(deviceId);
        if (session) {
            session.qr = base64;
            session.status = 'qr_ready';
            session.qrGeneratedAt = Date.now();
        }

        log('info', `✅ QR processed successfully for: ${deviceId}`);
        return base64;
    } catch (error) {
        log('error', `QR generation failed for ${deviceId}`, error);
        throw error;
    }
}

/* =========================
   CONNECTION MANAGER
========================= */
async function createConnection(deviceId) {
    // Ensure baileys is loaded
    if (!makeWASocket) {
        await loadBaileys();
    }

    const authDir = await ensureAuthDir(deviceId);

    log('info', `Creating Baileys socket for: ${deviceId}`);

    const { state, saveCreds } = await useMultiFileAuthState(authDir);

    let version = [2, 3000, 1015901307]; // Robust fallback
    try {
        if (fetchLatestBaileysVersion) {
            const result = await fetchLatestBaileysVersion();
            if (result && result.version) {
                version = result.version;
                log('info', `Using WA version: ${version.join('.')}`);
            }
        }
    } catch (e) {
        log('warn', `Failed to fetch latest WA version, using fallback: ${e.message}`);
    }

    const socket = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false, // Don't print QR in terminal
        browser: ['Ubuntu', 'Chrome', '20.0.04'], // Robust browser string
        connectTimeoutMs: 60000,
        retryRequestDelayMs: 5000,
        maxRetries: 5,
        keepAliveIntervalMs: 25000,
        emitOwnEvents: false,
        // Add store configuration for groups and chats
        store: {
            chats: new Map(),
            contacts: new Map(),
            messages: new Map(),
            groups: new Map(),
        },
    });

    const session = {
        socket,
        status: 'connecting',
        qr: null,
        reconnects: 0,
        lastDisconnect: null,
        createdAt: Date.now(),
        qrGeneratedAt: null,
    };

    sessions.set(deviceId, session);

    return { socket, session, saveCreds };
}

// Notify backend about device status changes with retry logic
async function updateBackendStatus(deviceId, status, retries = 3) {
    const backendUrl = process.env.BACKEND_URL || 'http://127.0.0.1:8000';
    for (let i = 0; i < retries; i++) {
        try {
            log('info', `📡 [${i + 1}/${retries}] Syncing status to backend for ${deviceId}: ${status}`);
            await axios.patch(`${backendUrl}/api/devices/${deviceId}/status`, {
                status: status,
                session_status: status
            }, { timeout: 5000 });
            log('info', `✅ Backend status synced successfully`);
            return true;
        } catch (err) {
            const detail = err.response?.data?.detail || err.message;
            log('error', `⚠️ [${i + 1}/${retries}] Failed to sync status to backend: ${JSON.stringify(detail)}`);
            if (i < retries - 1) await new Promise(r => setTimeout(r, 2000 * (i + 1)));
        }
    }
    return false;
}

// Health check to ensure backend is reachable
async function waitForBackend(retries = 10) {
    const backendUrl = process.env.BACKEND_URL || 'http://127.0.0.1:8000';
    log('info', `🔍 Checking backend availability at ${backendUrl}...`);
    for (let i = 0; i < retries; i++) {
        try {
            await axios.get(`${backendUrl}/health`, { timeout: 5000 });
            log('info', `✅ Backend is UP and reachable.`);
            return true;
        } catch (err) {
            log('warn', `⏳ [${i + 1}/${retries}] Backend not reachable yet. Retrying in 5s...`);
            await new Promise(r => setTimeout(r, 5000));
        }
    }
    log('error', `❌ Backend unreachable after ${retries} attempts. Engine starting anyway...`);
    return false;
}

/* =========================
   INIT SESSION (SINGLETON)
========================= */
async function initSession(deviceId) {
    log('info', `🚀 Initializing session: ${deviceId}`);

    if (connectionPromises.has(deviceId)) {
        log('info', `Session already initializing: ${deviceId}`);
        return connectionPromises.get(deviceId);
    }

    const initPromise = (async () => {
        try {
            // Cleanup existing session if any
            const existingSession = sessions.get(deviceId);
            if (existingSession?.socket) {
                try {
                    existingSession.socket.ev.removeAllListeners();
                    existingSession.socket.end(undefined);
                } catch (e) {
                    log('warn', `Error cleaning up existing socket for ${deviceId}`, e);
                }
            }

            const { socket, session, saveCreds } = await createConnection(deviceId);

            // Connection update handler
            socket.ev.on('connection.update', async (update) => {
                const { connection, qr, lastDisconnect } = update;

                log('info', `Connection update for ${deviceId}`, {
                    connection,
                    hasQR: !!qr,
                    lastDisconnect: lastDisconnect?.error?.output?.statusCode
                });

                // Handle QR
                if (qr) {
                    await handleQR(deviceId, qr);
                }

                // Handle successful connection
                if (connection === 'open') {
                    log('info', `✅ WHATSAPP CONNECTED: ${deviceId}`);
                    session.status = 'connected';
                    session.qr = null;
                    session.reconnects = 0;
                    session.connectedAt = Date.now();
                    qrCache.delete(deviceId);

                    // Tell backend
                    await updateBackendStatus(deviceId, 'connected');

                    // Add store event listeners for chats and groups
                    socket.ev.on('messaging-history:set', async ({ chats, contacts, messages, isLatest }) => {
                        log('info', `📚 [STORE] Messaging history set for ${deviceId}`);
                        try {
                            // Forward historical messages that we might have missed
                            if (messages && messages.length > 0) {
                                log('info', `📥 Processing ${messages.length} historical messages from sync`);
                                const backendUrl = process.env.BACKEND_URL || 'http://127.0.0.1:8000';

                                for (const msg of messages) {
                                    if (!msg.key.fromMe) {
                                        const remoteJid = msg.key.remoteJid;
                                        if (!remoteJid || remoteJid === 'status@broadcast' || remoteJid.endsWith('@g.us')) continue;

                                        const phone = remoteJid.split('@')[0];
                                        const text = msg.message?.conversation ||
                                            msg.message?.extendedTextMessage?.text ||
                                            msg.message?.imageMessage?.caption ||
                                            '';

                                        if (!text) continue;

                                        try {
                                            await axios.post(`${backendUrl}/api/webhooks/whatsapp/incoming`, {
                                                device_id: deviceId,
                                                remoteJid: remoteJid,
                                                jid: remoteJid,
                                                remote_jid: remoteJid,
                                                phone_number: phone,
                                                phone: phone,
                                                message: text,
                                                push_name: msg.pushName || '',
                                                message_id: msg.key.id,
                                                from_me: msg.key.fromMe || false,
                                                timestamp: typeof msg.messageTimestamp === 'number' ? msg.messageTimestamp : Date.now() / 1000
                                            }, { timeout: 10000 });
                                        } catch (err) {
                                            log('error', `❌ Failed to sync historical message to backend: ${err.message}`);
                                        }
                                    }
                                }
                                log('info', `✅ Finished processing historical messages`);
                            }
                        } catch (e) {
                            log('error', 'Error processing messaging history', e);
                        }
                    });

                    socket.ev.on('chats.set', () => {
                        log('info', `💬 [STORE] Chats set for ${deviceId}`);
                    });

                    socket.ev.on('contacts.set', () => {
                        log('info', `👥 [STORE] Contacts set for ${deviceId}`);
                    });

                    socket.ev.on('chats.upsert', () => {
                        log('info', `🔄 [STORE] Chats upserted for ${deviceId}`);
                    });

                    socket.ev.on('chats.update', () => {
                        log('info', `🔄 [STORE] Chats updated for ${deviceId}`);
                    });

                    socket.ev.on('chats.delete', () => {
                        log('info', `🗑️ [STORE] Chats deleted for ${deviceId}`);
                    });

                    // Health check log
                    log('info', `📱 WhatsApp Client Ready: ${deviceId}`);
                    log('info', `📤 Ready to Send Messages: ${deviceId}`);
                }

                // Handle disconnection
                if (connection === 'close') {
                    const code = lastDisconnect?.error?.output?.statusCode;

                    // 🔥 TASK 1 & 4: Prevent Auto Reconnect if 401 Logged Out
                    const shouldReconnect = code !== DisconnectReason.loggedOut;

                    session.lastDisconnect = { code, shouldReconnect, timestamp: Date.now() };

                    if (!shouldReconnect) {
                        // 📱 User logged out from mobile or session is permanently invalidated
                        log('warn', `❌ WHATSAPP DISCONNECTED ${deviceId} - MOBILE LOGOUT (401)`, {
                            code,
                            reason: lastDisconnect?.error?.message
                        });

                        session.status = 'logged_out';

                        // 🔥 Ensure backend gets "logged_out" status immediately
                        await updateBackendStatus(deviceId, 'logged_out');

                        // 🔥 Clear Redis/Memory/Filesystem session completely
                        log('info', `🗑️ Session permanently logged out, destroying local state: ${deviceId}`);
                        sessions.delete(deviceId);
                        qrCache.delete(deviceId);
                        try {
                            fs.rmSync(path.join(SESSION_DIR, deviceId), { recursive: true, force: true });
                        } catch (e) {
                            log('warn', `Failed to delete session dir for ${deviceId}`, e);
                        }
                    } else if (code === 405) {
                        // ⚠️ 405 Conflict - Stream Errored
                        session.status = 'connecting';
                        log('warn', `⚠️ 405 Error (Not Allowed). Waiting 15s to reuse auth state without spamming...`);
                        setTimeout(() => initSession(deviceId), 15000);
                    } else {
                        // 🔄 Normal transient disconnect (e.g., network drop)
                        session.status = 'disconnected';
                        await updateBackendStatus(deviceId, 'disconnected');

                        session.reconnects++;
                        const delay = Math.min(30000, Math.pow(2, session.reconnects) * 1000);

                        log('warn', `🔌 WHATSAPP DISCONNECTED ${deviceId} - TRANSIENT`, {
                            code,
                            reason: lastDisconnect?.error?.message
                        });

                        log('info', `🔄 Auto-reconnecting ${deviceId} in ${delay}ms (attempt ${session.reconnects})`);
                        setTimeout(() => initSession(deviceId), delay);
                    }
                }
            });

            // Handle Incoming Messages
            socket.ev.on('messages.upsert', async (upsert) => {
                try {
                    const { messages, type } = upsert;
                    if (type === 'notify' || type === 'append') {
                        for (const msg of messages) {
                            if (!msg.key.fromMe) {
                                // Extract info
                                const remoteJid = msg.key.remoteJid;
                                const isGroup = remoteJid.endsWith('@g.us');

                                // Logic: For now handle direct messages
                                if (!remoteJid || remoteJid === 'status@broadcast') continue;

                                const phone = remoteJid.split('@')[0];
                                const text = msg.message?.conversation ||
                                    msg.message?.extendedTextMessage?.text ||
                                    msg.message?.imageMessage?.caption ||
                                    '';

                                log('info', `📨 Incoming message preview: ${text.substring(0, 30)}... from ${phone}`);

                                if (!text) {
                                    log('info', 'Skipping empty message');
                                    continue;
                                }

                                // Send to backend webhook
                                try {
                                    log('info', `🚀 Forwarding to backend webhook...`);
                                    const backendUrl = process.env.BACKEND_URL || 'http://127.0.0.1:8000';
                                    const webhookRes = await axios.post(`${backendUrl}/api/webhooks/whatsapp/incoming`, {
                                        device_id: deviceId,
                                        remoteJid: remoteJid,
                                        jid: remoteJid,
                                        remote_jid: remoteJid,
                                        phone_number: phone,
                                        phone: phone, // Dual support
                                        message: text,
                                        push_name: msg.pushName || '',
                                        message_id: msg.key.id,
                                        from_me: msg.key.fromMe || false,
                                        timestamp: typeof msg.messageTimestamp === 'number' ? msg.messageTimestamp : Date.now() / 1000
                                    }, { timeout: 10000 });
                                    log('info', `✅ Backend accepted message: ${JSON.stringify(webhookRes.data)}`);
                                } catch (err) {
                                    log('error', `❌ Failed to send webhook to backend: ${err.message}`);
                                    if (err.response) {
                                        log('error', `   Status: ${err.response.status}`);
                                        log('error', `   Data: ${JSON.stringify(err.response.data)}`);
                                    }
                                }
                            }
                        }
                    }
                } catch (e) {
                    log('error', 'Error handling incoming message', e);
                }
            });

            // Credentials update handler
            socket.ev.on('creds.update', saveCreds);

            // Error handler
            socket.ev.on('error', (err) => {
                log('error', `Socket error for ${deviceId}`, err);
            });

            log('info', `✅ Session initialized successfully: ${deviceId}`);
            return session;

        } catch (error) {
            log('error', `❌ Failed to initialize session: ${deviceId}`, error);
            connectionPromises.delete(deviceId);
            throw error;
        }
    })();

    connectionPromises.set(deviceId, initPromise);

    try {
        return await initPromise;
    } finally {
        connectionPromises.delete(deviceId);
    }
}

/* =========================
   VALIDATE DEVICE IN BACKEND DB
========================= */
async function isDeviceInDatabase(deviceId) {
    const backendUrl = process.env.BACKEND_URL || 'http://127.0.0.1:8000';
    try {
        const response = await axios.get(`${backendUrl}/api/devices/${deviceId}`, { timeout: 5000 });
        return response.status === 200;
    } catch (err) {
        if (err.response && err.response.status === 404) {
            return false;
        }
        // If backend is unreachable or other error, assume device exists to be safe
        log('warn', `⚠️ Could not verify device ${deviceId} in backend: ${err.message}. Assuming it exists.`);
        return true;
    }
}

/* =========================
   AUTO-RESTORE SESSIONS
========================= */
async function restoreSessions() {
    if (!fs.existsSync(SESSION_DIR)) {
        log('info', 'No sessions directory found, starting fresh');
        return;
    }

    try {
        const dirs = fs.readdirSync(SESSION_DIR);
        log('info', `📂 Found ${dirs.length} stored sessions to restore...`);

        for (const deviceId of dirs) {
            // Skip non-directories or system files
            if (deviceId.startsWith('.')) continue;

            try {
                // Validate device exists in backend database before restoring
                const existsInDb = await isDeviceInDatabase(deviceId);
                if (!existsInDb) {
                    log('warn', `🗑️ Device ${deviceId} NOT found in database. Removing orphaned session...`);
                    try {
                        fs.rmSync(path.join(SESSION_DIR, deviceId), { recursive: true, force: true });
                        log('info', `✅ Orphaned session directory deleted for: ${deviceId}`);
                    } catch (rmErr) {
                        log('error', `Failed to delete orphaned session dir for ${deviceId}`, rmErr);
                    }
                    continue;
                }

                log('info', `🔄 Restoring session: ${deviceId} (verified in database)`);
                await initSession(deviceId);
            } catch (e) {
                log('error', `Failed to restore ${deviceId}`, e);
            }
        }
    } catch (e) {
        log('error', 'Failed to read sessions directory', e);
    }
}

/* =========================
   WHATSAPP ENGINE API ROUTES
========================= */

// Health Check
app.get('/health', (req, res) => {
    const connectedCount = [...sessions.values()].filter(s => s.status === 'connected').length;
    const qrReadyCount = [...sessions.values()].filter(s => s.status === 'qr_ready').length;

    const healthData = {
        status: 'ok',
        engine: 'running',
        port: WHATSAPP_ENGINE_PORT,
        total_sessions: sessions.size,
        connected: connectedCount,
        qr_ready: qrReadyCount,
        uptime: process.uptime(),
        pid: process.pid,
        memory: process.memoryUsage(),
        initialized: isEngineInitialized
    };

    if (connectedCount > 0) {
        healthData.whatsapp = 'connected';
        healthData.message = 'WhatsApp engine is connected and ready';
    } else if (qrReadyCount > 0) {
        healthData.whatsapp = 'qr_ready';
        healthData.message = 'WhatsApp engine is waiting for QR scan';
    } else {
        healthData.whatsapp = 'disconnected';
        healthData.message = 'WhatsApp engine is running but no active sessions';
    }

    res.json(healthData);
});

// Get all sessions
app.get('/sessions', (req, res) => {
    const data = {};
    sessions.forEach((session, id) => {
        data[id] = {
            status: session.status,
            has_qr: !!session.qr,
            reconnects: session.reconnects,
            created_at: session.createdAt,
            connected_at: session.connectedAt || null,
            qr_generated_at: session.qrGeneratedAt || null,
            last_disconnect: session.lastDisconnect || null,
        };
    });
    res.json(data);
});

// Get QR for device
app.get('/session/:deviceId/qr', async (req, res) => {
    const { deviceId } = req.params;

    log('info', `QR requested for device: ${deviceId}`);

    let session = sessions.get(deviceId);

    // Auto-initialize if session doesn't exist
    if (!session) {
        // Validate device exists in database before initializing
        const existsInDb = await isDeviceInDatabase(deviceId);
        if (!existsInDb) {
            log('warn', `❌ QR requested for device ${deviceId} which does NOT exist in database. Rejecting.`);
            return res.status(404).json({
                status: 'error',
                message: 'Device not found in database'
            });
        }

        log('info', `Auto-initializing session for: ${deviceId}`);
        try {
            await initSession(deviceId);
            session = sessions.get(deviceId);

            // Wait a bit for QR generation
            if (session && session.status === 'connecting') {
                await new Promise(resolve => setTimeout(resolve, 3000));
                session = sessions.get(deviceId);
            }
        } catch (error) {
            log('error', `Failed to auto-init session for ${deviceId}`, error);
            return res.status(500).json({
                status: 'error',
                message: 'Failed to initialize session'
            });
        }
    }

    if (!session) {
        return res.status(500).json({
            status: 'error',
            message: 'Session creation failed'
        });
    }

    // Return based on session status
    if (session.status === 'connected') {
        return res.json({ status: 'connected' });
    }

    if (session.qr) {
        return res.json({
            status: 'qr_ready',
            qr: session.qr,
            generated_at: session.qrGeneratedAt
        });
    }

    // Still generating QR
    res.status(202).json({
        status: 'generating',
        message: 'QR code is being generated'
    });
});

// Get device status
app.get('/session/:deviceId/status', (req, res) => {
    const { deviceId } = req.params;
    const session = sessions.get(deviceId);

    if (!session) {
        return res.status(404).json({
            status: 'not_found',
            message: 'Device session not found'
        });
    }

    res.json({
        status: session.status,
        has_qr: !!session.qr,
        reconnects: session.reconnects,
        created_at: session.createdAt,
        connected_at: session.connectedAt || null,
    });
});
// Start session manually
app.post('/session/:deviceId/start', async (req, res) => {
    const { deviceId } = req.params;
    log('info', `Manual session start requested for: ${deviceId}`);

    try {
        let session = sessions.get(deviceId);

        if (!session) {
            // Validate device exists in database before starting
            const existsInDb = await isDeviceInDatabase(deviceId);
            if (!existsInDb) {
                log('warn', `❌ Session start requested for device ${deviceId} which does NOT exist in database. Rejecting.`);
                return res.status(404).json({
                    status: 'error',
                    message: 'Device not found in database'
                });
            }

            // initSession is async and will set up the connection
            await initSession(deviceId);
            session = sessions.get(deviceId);

            // Wait briefly to allow state change
            if (session && session.status === 'connecting') {
                await new Promise(resolve => setTimeout(resolve, 2000));
                session = sessions.get(deviceId);
            }
        }

        res.json({
            status: session?.status || 'connecting',
            message: 'Session initialization started'
        });
    } catch (error) {
        log('error', `Failed to start session for ${deviceId}`, error);
        res.status(500).json({
            status: 'error',
            message: 'Failed to start session: ' + error.message
        });
    }
});

// Send message
app.post('/session/:deviceId/message', async (req, res) => {
    const { deviceId } = req.params;
    const { to, message, type = 'text' } = req.body;

    // Always return a response immediately
    const immediateResponse = (status, data, statusCode = 200) => {
        if (status === 'error') {
            return res.status(statusCode).json({
                status: 'error',
                error: data.error,
                message: data.message,
                timestamp: new Date().toISOString()
            });
        } else {
            return res.status(statusCode).json({
                status: 'accepted',
                messageId: data.messageId || `pending_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                to: data.to || to,
                timestamp: new Date().toISOString(),
                note: 'Message queued for delivery'
            });
        }
    };

    // Validation
    if (!to || !message) {
        return immediateResponse('error', {
            error: 'missing_parameters',
            message: 'Both "to" and "message" are required'
        }, 400);
    }

    const session = sessions.get(deviceId);
    if (!session) {
        return immediateResponse('error', {
            error: 'device_not_found',
            message: 'Device session not found'
        }, 404);
    }

    if (session.status !== 'connected') {
        return immediateResponse('error', {
            error: 'device_not_connected',
            status: session.status,
            message: 'Device is not connected'
        }, 400);
    }

    // Generate immediate response with pending message ID
    const pendingMessageId = `pending_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    // Preserve any valid JID suffix. Previously this only preserved @s.whatsapp.net and @g.us,
    // which caused @lid JIDs (e.g. 211067695300766@lid) to be wrongly converted to @s.whatsapp.net.
    const jid = to.includes('@') ? to : `${to}@s.whatsapp.net`;

    // Send immediate response
    immediateResponse('success', {
        messageId: pendingMessageId,
        to: jid
    });

    // Process message asynchronously in background
    setImmediate(async () => {
        try {
            let messageObj = { text: message };

            if (type === 'image' && message.startsWith('http')) {
                messageObj = { image: { url: message }, caption: message };
            }

            const result = await session.socket.sendMessage(jid, messageObj);

            log('info', `Message sent successfully from ${deviceId}`, {
                to: jid,
                pendingMessageId,
                actualMessageId: result.key.id,
                type
            });

            // Optional: Store message status in memory for status checking
            if (!session.messageStatus) {
                session.messageStatus = new Map();
            }
            session.messageStatus.set(pendingMessageId, {
                status: 'sent',
                actualMessageId: result.key.id,
                timestamp: new Date().toISOString()
            });

        } catch (error) {
            log('error', `Send message failed for ${deviceId}`, {
                to: jid,
                pendingMessageId,
                error: error.message
            });

            // Store failure status
            if (!session.messageStatus) {
                session.messageStatus = new Map();
            }
            session.messageStatus.set(pendingMessageId, {
                status: 'failed',
                error: error.message,
                timestamp: new Date().toISOString()
            });
        }
    });
});

// Send file
app.post('/session/:deviceId/file', async (req, res) => {
    const { deviceId } = req.params;
    const { to, file_path } = req.body;

    log('info', `📤 [FILE_ENDPOINT] Received file send request`);
    log('info', `📤 [FILE_ENDPOINT] Device: ${deviceId}, To: ${to}`);
    log('info', `📤 [FILE_ENDPOINT] Raw file_path: ${file_path}`);
    log('info', `📤 [FILE_ENDPOINT] Request body keys: ${Object.keys(req.body)}`);

    // Always return a response immediately
    const immediateResponse = (status, data, statusCode = 200) => {
        log('info', `📤 [FILE_ENDPOINT] Sending response: ${status}, status: ${statusCode}`);
        if (status === 'error') {
            return res.status(statusCode).json({
                success: false,
                error: data.error,
                message: data.message,
                timestamp: new Date().toISOString()
            });
        } else {
            return res.status(statusCode).json({
                success: true,
                result: data,
                timestamp: new Date().toISOString()
            });
        }
    };

    // Validation
    if (!to || !file_path) {
        log('error', `❌ [FILE_ENDPOINT] Missing parameters - to: ${!!to}, file_path: ${!!file_path}`);
        return immediateResponse('error', {
            error: 'missing_parameters',
            message: 'Both "to" and "file_path" are required'
        }, 400);
    }

    const session = sessions.get(deviceId);
    if (!session) {
        log('error', `❌ [FILE_ENDPOINT] Session not found for device: ${deviceId}`);
        return immediateResponse('error', {
            error: 'device_not_found',
            message: 'Device session not found'
        }, 404);
    }

    if (session.status !== 'connected') {
        log('error', `❌ [FILE_ENDPOINT] Device not connected - status: ${session.status}`);
        return immediateResponse('error', {
            error: 'device_not_active',
            message: 'Device is not connected'
        }, 400);
    }

    try {
        log('info', `📤 [FILE_ENDPOINT] Starting file send process`);
        log('info', `� [FILE_ENDPOINT] Original file path: ${file_path}`);

        // Handle Windows path escaping - convert double backslashes to single
        const normalizedPath = file_path.replace(/\\\\/g, '\\');
        log('info', `� [FILE_ENDPOINT] Normalized file path: ${normalizedPath}`);

        // Check if file_path is a URL or local path
        let fileData;
        if (normalizedPath.startsWith('http')) {
            log('info', `📤 [FILE_ENDPOINT] Processing URL file: ${normalizedPath}`);
            // URL - send as document message
            fileData = { document: { url: normalizedPath } };
            try {
                await session.socket.sendMessage(to, fileData);
                log('info', `✅ [FILE_ENDPOINT] URL file sent successfully via WhatsApp`);
            } catch (whatsappError) {
                log('error', `❌ [FILE_ENDPOINT] WhatsApp URL send failed: ${whatsappError.message}`);
                return immediateResponse('error', {
                    error: 'whatsapp_send_failed',
                    message: `Failed to send URL file via WhatsApp: ${whatsappError.message}`
                }, 500);
            }
        } else {
            log('info', `📤 [FILE_ENDPOINT] Processing local file: ${normalizedPath}`);
            // Local file - read and send as document
            const fs = require('fs').promises;

            // Check if file exists before attempting to read
            try {
                await fs.access(normalizedPath);
                log('info', `✅ [FILE_ENDPOINT] File exists and is accessible: ${normalizedPath}`);
            } catch (accessError) {
                log('error', `❌ [FILE_ENDPOINT] File not accessible: ${normalizedPath} - ${accessError.message}`);
                return immediateResponse('error', {
                    error: 'file_not_found',
                    message: `File not found or not accessible: ${normalizedPath}`
                }, 404);
            }

            log('info', `📤 [FILE_ENDPOINT] Reading file buffer...`);
            let fileBuffer;
            try {
                fileBuffer = await fs.readFile(normalizedPath);
                log('info', `📤 [FILE_ENDPOINT] File read successfully, size: ${fileBuffer.length} bytes`);
            } catch (readError) {
                log('error', `❌ [FILE_ENDPOINT] File read failed: ${readError.message}`);
                return immediateResponse('error', {
                    error: 'file_read_failed',
                    message: `Failed to read file: ${readError.message}`
                }, 500);
            }

            const fileName = normalizedPath.split('\\').pop() || normalizedPath.split('/').pop();
            log('info', `📤 [FILE_ENDPOINT] File details - Name: ${fileName}, Size: ${fileBuffer.length} bytes`);

            log('info', `📤 [FILE_ENDPOINT] Sending via WhatsApp socket...`);

            try {
                // Fix phone number format for WhatsApp
                let formattedNumber = to;
                if (!formattedNumber.includes('@')) {
                    // Remove any non-digit characters
                    formattedNumber = formattedNumber.replace(/\D/g, '');

                    // Ensure it has country code and add @s.whatsapp.net
                    if (!formattedNumber.startsWith('91')) {
                        formattedNumber = '91' + formattedNumber;
                    }
                    formattedNumber = formattedNumber + '@s.whatsapp.net';
                }

                log('info', `📤 [FILE_ENDPOINT] Original number: ${to}, Formatted: ${formattedNumber}`);

                // Detect file type from extension
                const ext = (fileName || '').split('.').pop().toLowerCase();
                const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'];
                const videoExts = ['mp4', 'avi', 'mov', 'mkv', '3gp', 'webm'];
                const audioExts = ['mp3', 'ogg', 'wav', 'aac', 'm4a', 'opus'];

                let message;
                if (imageExts.includes(ext)) {
                    message = { image: fileBuffer, caption: `📷 ${fileName}` };
                    log('info', `📤 [FILE_ENDPOINT] Detected IMAGE type for ext: .${ext}`);
                } else if (videoExts.includes(ext)) {
                    message = { video: fileBuffer, caption: `🎬 ${fileName}` };
                    log('info', `📤 [FILE_ENDPOINT] Detected VIDEO type for ext: .${ext}`);
                } else if (audioExts.includes(ext)) {
                    message = { audio: fileBuffer, mimetype: 'audio/mpeg' };
                    log('info', `📤 [FILE_ENDPOINT] Detected AUDIO type for ext: .${ext}`);
                } else {
                    // Determine mimetype from extension
                    const mimeMap = {
                        'pdf': 'application/pdf',
                        'doc': 'application/msword',
                        'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                        'xls': 'application/vnd.ms-excel',
                        'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                        'ppt': 'application/vnd.ms-powerpoint',
                        'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                        'zip': 'application/zip',
                        'txt': 'text/plain',
                        'csv': 'text/csv',
                    };
                    const mimetype = mimeMap[ext] || 'application/octet-stream';
                    message = { document: fileBuffer, fileName: fileName, mimetype: mimetype, caption: `📄 ${fileName}` };
                    log('info', `📤 [FILE_ENDPOINT] Detected DOCUMENT type for ext: .${ext}, mimetype: ${mimetype}`);
                }

                log('info', `📤 [FILE_ENDPOINT] Sending message to ${formattedNumber} with filename: ${fileName}`);
                await session.socket.sendMessage(formattedNumber, message);
                log('info', `✅ [FILE_ENDPOINT] File sent successfully via WhatsApp`);

            } catch (whatsappError) {
                log('error', `❌ [FILE_ENDPOINT] WhatsApp send failed: ${whatsappError.message}`);
                log('error', `❌ [FILE_ENDPOINT] WhatsApp error stack: ${whatsappError.stack}`);

                // Try alternative approach - send as message with document
                try {
                    log('info', `🔄 [FILE_ENDPOINT] Trying alternative document format...`);

                    // Use same formatted number
                    let formattedNumber = to;
                    if (!formattedNumber.includes('@')) {
                        formattedNumber = formattedNumber.replace(/\D/g, '');
                        if (!formattedNumber.startsWith('91')) {
                            formattedNumber = '91' + formattedNumber;
                        }
                        formattedNumber = formattedNumber + '@s.whatsapp.net';
                    }

                    // Try with direct buffer and explicit filename
                    const altMessage = {
                        document: {
                            url: `data:application/pdf;base64,${fileBuffer.toString('base64')}`,
                            fileName: fileName,
                            mimetype: 'application/pdf'
                        },
                        caption: `📄 ${fileName}`
                    };

                    await session.socket.sendMessage(formattedNumber, altMessage);
                    log('info', `✅ [FILE_ENDPOINT] File sent successfully via WhatsApp (alternative)`);

                } catch (altError) {
                    log('error', `❌ [FILE_ENDPOINT] Alternative WhatsApp send also failed: ${altError.message}`);
                    return immediateResponse('error', {
                        error: 'whatsapp_send_failed',
                        message: `Failed to send file via WhatsApp: ${whatsappError.message}. Alternative also failed: ${altError.message}`
                    }, 500);
                }
            }
        }

        log('info', `✅ [FILE_ENDPOINT] File sent successfully to ${to}`);

        return immediateResponse('success', {
            status: 'sent',
            message: 'File sent successfully',
            to: to,
            file_path: normalizedPath,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        log('error', `❌ [FILE_ENDPOINT] Error sending file: ${error.message}`);
        log('error', `❌ [FILE_ENDPOINT] Full error stack: ${error.stack}`);
        return immediateResponse('error', {
            error: 'send_failed',
            message: `Failed to send file: ${error.message}`
        }, 500);
    }
});

// Send file with caption
app.post('/session/:deviceId/file-caption', async (req, res) => {
    const { deviceId } = req.params;
    const { to, file_path, caption } = req.body;

    log('info', `📤 [FILE_CAPTION_ENDPOINT] Received file with caption send request`);
    log('info', `📤 [FILE_CAPTION_ENDPOINT] Device: ${deviceId}, To: ${to}`);
    log('info', `📤 [FILE_CAPTION_ENDPOINT] Raw file_path: ${file_path}`);
    log('info', `📤 [FILE_CAPTION_ENDPOINT] Caption: ${caption}`);
    log('info', `📤 [FILE_CAPTION_ENDPOINT] Request body keys: ${Object.keys(req.body)}`);

    // Always return a response immediately
    const immediateResponse = (status, data, statusCode = 200) => {
        log('info', `📤 [FILE_CAPTION_ENDPOINT] Sending response: ${status}, status: ${statusCode}`);
        if (status === 'error') {
            return res.status(statusCode).json({
                success: false,
                error: data.error,
                message: data.message,
                timestamp: new Date().toISOString()
            });
        } else {
            return res.status(statusCode).json({
                success: true,
                result: data,
                timestamp: new Date().toISOString()
            });
        }
    };

    // Validation
    if (!to || !file_path || !caption) {
        log('error', `❌ [FILE_CAPTION_ENDPOINT] Missing parameters - to: ${!!to}, file_path: ${!!file_path}, caption: ${!!caption}`);
        return immediateResponse('error', {
            error: 'missing_parameters',
            message: 'All "to", "file_path", and "caption" are required'
        }, 400);
    }

    const session = sessions.get(deviceId);
    if (!session) {
        log('error', `❌ [FILE_CAPTION_ENDPOINT] Session not found for device: ${deviceId}`);
        return immediateResponse('error', {
            error: 'device_not_found',
            message: 'Device session not found'
        }, 404);
    }

    if (session.status !== 'connected') {
        log('error', `❌ [FILE_CAPTION_ENDPOINT] Device not connected - status: ${session.status}`);
        return immediateResponse('error', {
            error: 'device_not_active',
            message: 'Device is not connected'
        }, 400);
    }

    try {
        log('info', `📤 [FILE_CAPTION_ENDPOINT] Starting file with caption send process`);
        log('info', `📤 [FILE_CAPTION_ENDPOINT] Original file path: ${file_path}`);

        // Handle Windows path escaping - convert double backslashes to single
        const normalizedPath = file_path.replace(/\\\\/g, '\\');
        log('info', `📤 [FILE_CAPTION_ENDPOINT] Normalized file path: ${normalizedPath}`);

        // Fix phone number format for WhatsApp early
        let formattedNumber = to;
        if (!formattedNumber.includes('@')) {
            // Remove any non-digit characters
            formattedNumber = formattedNumber.replace(/\D/g, '');

            // Ensure it has country code and add @s.whatsapp.net
            if (!formattedNumber.startsWith('91') && formattedNumber.length === 10) {
                formattedNumber = '91' + formattedNumber;
            }
            formattedNumber = formattedNumber + '@s.whatsapp.net';
        }

        log('info', `📤 [FILE_CAPTION_ENDPOINT] Original number: ${to}, Formatted: ${formattedNumber}`);

        // Check if file_path is a URL or local path
        if (normalizedPath.startsWith('http')) {
            log('info', `📤 [FILE_CAPTION_ENDPOINT] Processing URL file: ${normalizedPath}`);

            // Detect type from extension or default to document
            const ext = normalizedPath.split('?')[0].split('.').pop().toLowerCase();
            const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'];
            const videoExts = ['mp4', 'avi', 'mov', 'mkv', '3gp', 'webm'];

            let fileMessage;
            if (imageExts.includes(ext)) {
                fileMessage = { image: { url: normalizedPath }, caption: caption };
            } else if (videoExts.includes(ext)) {
                fileMessage = { video: { url: normalizedPath }, caption: caption };
            } else {
                fileMessage = { document: { url: normalizedPath }, caption: caption, fileName: normalizedPath.split('/').pop() || 'file' };
            }

            try {
                await session.socket.sendMessage(formattedNumber, fileMessage);
                log('info', `✅ [FILE_CAPTION_ENDPOINT] URL file sent successfully via WhatsApp`);
            } catch (whatsappError) {
                log('error', `❌ [FILE_CAPTION_ENDPOINT] WhatsApp URL send failed: ${whatsappError.message}`);
                return immediateResponse('error', {
                    error: 'whatsapp_send_failed',
                    message: `Failed to send URL file via WhatsApp: ${whatsappError.message}`
                }, 500);
            }
        } else {
            log('info', `📤 [FILE_CAPTION_ENDPOINT] Processing local file: ${normalizedPath}`);
            // Local file - read and send as document
            const fs = require('fs').promises;

            // Check if file exists before attempting to read
            try {
                await fs.access(normalizedPath);
                log('info', `✅ [FILE_CAPTION_ENDPOINT] File exists and is accessible: ${normalizedPath}`);
            } catch (accessError) {
                log('error', `❌ [FILE_CAPTION_ENDPOINT] File not accessible: ${normalizedPath} - ${accessError.message}`);
                return immediateResponse('error', {
                    error: 'file_not_found',
                    message: `File not found or not accessible: ${normalizedPath}`
                }, 404);
            }

            log('info', `📤 [FILE_CAPTION_ENDPOINT] Reading file buffer...`);
            let fileBuffer;
            try {
                fileBuffer = await fs.readFile(normalizedPath);
                log('info', `📤 [FILE_CAPTION_ENDPOINT] File read successfully, size: ${fileBuffer.length} bytes`);
            } catch (readError) {
                log('error', `❌ [FILE_CAPTION_ENDPOINT] File read failed: ${readError.message}`);
                return immediateResponse('error', {
                    error: 'file_read_failed',
                    message: `Failed to read file: ${readError.message}`
                }, 500);
            }

            const fileName = normalizedPath.split('\\').pop() || normalizedPath.split('/').pop();
            log('info', `📤 [FILE_CAPTION_ENDPOINT] File details - Name: ${fileName}, Size: ${fileBuffer.length} bytes`);

            log('info', `📤 [FILE_CAPTION_ENDPOINT] Sending via WhatsApp socket...`);

            try {
                // Detect file type from extension
                const ext = (fileName || '').split('.').pop().toLowerCase();
                const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'];
                const videoExts = ['mp4', 'avi', 'mov', 'mkv', '3gp', 'webm'];
                const audioExts = ['mp3', 'ogg', 'wav', 'aac', 'm4a', 'opus'];

                let message;
                if (imageExts.includes(ext)) {
                    message = { image: fileBuffer, caption: caption };
                    log('info', `📤 [FILE_CAPTION_ENDPOINT] Detected IMAGE type for ext: .${ext}`);
                } else if (videoExts.includes(ext)) {
                    message = { video: fileBuffer, caption: caption };
                    log('info', `📤 [FILE_CAPTION_ENDPOINT] Detected VIDEO type for ext: .${ext}`);
                } else if (audioExts.includes(ext)) {
                    message = { audio: fileBuffer, mimetype: 'audio/mpeg' };
                    log('info', `📤 [FILE_CAPTION_ENDPOINT] Detected AUDIO type for ext: .${ext}, caption ignored (audio does not support caption)`);
                } else {
                    // Determine mimetype from extension
                    const mimeMap = {
                        'pdf': 'application/pdf',
                        'doc': 'application/msword',
                        'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                        'xls': 'application/vnd.ms-excel',
                        'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                        'ppt': 'application/vnd.ms-powerpoint',
                        'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                        'zip': 'application/zip',
                        'txt': 'text/plain',
                        'csv': 'text/csv',
                    };
                    const mimetype = mimeMap[ext] || 'application/octet-stream';
                    message = { document: fileBuffer, fileName: fileName, mimetype: mimetype, caption: caption };
                    log('info', `📤 [FILE_CAPTION_ENDPOINT] Detected DOCUMENT type for ext: .${ext}, mimetype: ${mimetype}`);
                }

                log('info', `📤 [FILE_CAPTION_ENDPOINT] Sending message to ${formattedNumber} with filename: ${fileName} and caption: ${caption}`);
                await session.socket.sendMessage(formattedNumber, message);
                log('info', `✅ [FILE_CAPTION_ENDPOINT] File with caption sent successfully via WhatsApp`);

            } catch (whatsappError) {
                log('error', `❌ [FILE_CAPTION_ENDPOINT] WhatsApp send failed: ${whatsappError.message}`);
                log('error', `❌ [FILE_CAPTION_ENDPOINT] WhatsApp error stack: ${whatsappError.stack}`);

                // Try alternative approach - send as message with document
                try {
                    log('info', `🔄 [FILE_CAPTION_ENDPOINT] Trying alternative document format...`);

                    // Try with direct buffer and explicit filename
                    const altMessage = {
                        document: {
                            url: `data:application/pdf;base64,${fileBuffer.toString('base64')}`,
                            fileName: fileName,
                            mimetype: 'application/pdf'
                        },
                        caption: caption
                    };

                    await session.socket.sendMessage(formattedNumber, altMessage);
                    log('info', `✅ [FILE_CAPTION_ENDPOINT] File with caption sent successfully via WhatsApp (alternative)`);

                } catch (altError) {
                    log('error', `❌ [FILE_CAPTION_ENDPOINT] Alternative WhatsApp send also failed: ${altError.message}`);
                    return immediateResponse('error', {
                        error: 'whatsapp_send_failed',
                        message: `Failed to send file via WhatsApp: ${whatsappError.message}. Alternative also failed: ${altError.message}`
                    }, 500);
                }
            }
        }

        log('info', `✅ [FILE_CAPTION_ENDPOINT] File with caption sent successfully to ${to}`);

        return immediateResponse('success', {
            status: 'sent',
            message: 'File with caption sent successfully',
            to: to,
            file_path: normalizedPath,
            caption: caption,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        log('error', `❌ [FILE_CAPTION_ENDPOINT] Error sending file with caption: ${error.message}`);
        log('error', `❌ [FILE_CAPTION_ENDPOINT] Full error stack: ${error.stack}`);
        return immediateResponse('error', {
            error: 'send_failed',
            message: `Failed to send file with caption: ${error.message}`
        }, 500);
    }
});

// Send file with base64 data
app.post('/session/:deviceId/base64-file', async (req, res) => {
    const { deviceId } = req.params;
    const { to, base64_data, filename } = req.body;

    log('info', `📤 [BASE64_FILE_ENDPOINT] Received base64 file send request`);
    log('info', `📤 [BASE64_FILE_ENDPOINT] Device: ${deviceId}, To: ${to}`);
    log('info', `📤 [BASE64_FILE_ENDPOINT] Filename: ${filename}`);
    log('info', `📤 [BASE64_FILE_ENDPOINT] Base64 data length: ${base64_data ? base64_data.length : 'null'}`);
    log('info', `📤 [BASE64_FILE_ENDPOINT] Request body keys: ${Object.keys(req.body)}`);

    // Always return a response immediately
    const immediateResponse = (status, data, statusCode = 200) => {
        log('info', `📤 [BASE64_FILE_ENDPOINT] Sending response: ${status}, status: ${statusCode}`);
        if (status === 'error') {
            return res.status(statusCode).json({
                success: false,
                error: data.error,
                message: data.message,
                timestamp: new Date().toISOString()
            });
        } else {
            return res.status(statusCode).json({
                success: true,
                result: data,
                timestamp: new Date().toISOString()
            });
        }
    };

    // Validation
    if (!to || !base64_data || !filename) {
        log('error', `❌ [BASE64_FILE_ENDPOINT] Missing parameters - to: ${!!to}, base64_data: ${!!base64_data}, filename: ${!!filename}`);
        return immediateResponse('error', {
            error: 'missing_parameters',
            message: 'All "to", "base64_data", and "filename" are required'
        }, 400);
    }

    const session = sessions.get(deviceId);
    if (!session) {
        log('error', `❌ [BASE64_FILE_ENDPOINT] Session not found for device: ${deviceId}`);
        return immediateResponse('error', {
            error: 'device_not_found',
            message: 'Device session not found'
        }, 404);
    }

    if (session.status !== 'connected') {
        log('error', `❌ [BASE64_FILE_ENDPOINT] Device not connected - status: ${session.status}`);
        return immediateResponse('error', {
            error: 'device_not_active',
            message: 'Device is not connected'
        }, 400);
    }

    try {
        log('info', `📤 [BASE64_FILE_ENDPOINT] Starting base64 file send process`);

        // Convert base64 to buffer
        let fileBuffer;
        try {
            // Remove data URL prefix if present
            let base64String = base64_data;
            if (base64String.startsWith('data:')) {
                base64String = base64String.split(',')[1];
            }

            fileBuffer = Buffer.from(base64String, 'base64');
            log('info', `📤 [BASE64_FILE_ENDPOINT] Base64 converted to buffer, size: ${fileBuffer.length} bytes`);
        } catch (bufferError) {
            log('error', `❌ [BASE64_FILE_ENDPOINT] Base64 conversion failed: ${bufferError.message}`);
            return immediateResponse('error', {
                error: 'invalid_base64',
                message: `Invalid base64 data: ${bufferError.message}`
            }, 400);
        }

        // Fix phone number format for WhatsApp
        let formattedNumber = to;
        if (!formattedNumber.includes('@')) {
            // Remove any non-digit characters
            formattedNumber = formattedNumber.replace(/\D/g, '');

            // Ensure it has country code and add @s.whatsapp.net
            if (!formattedNumber.startsWith('91')) {
                formattedNumber = '91' + formattedNumber;
            }
            formattedNumber = formattedNumber + '@s.whatsapp.net';
        }

        log('info', `📤 [BASE64_FILE_ENDPOINT] Original number: ${to}, Formatted: ${formattedNumber}`);

        // Use proper Baileys document format
        const message = {
            document: fileBuffer,
            fileName: filename,
            mimetype: 'application/pdf',
            caption: `📄 ${filename}`
        };

        log('info', `📤 [BASE64_FILE_ENDPOINT] Sending document message to ${formattedNumber} with filename: ${filename}`);
        await session.socket.sendMessage(formattedNumber, message);
        log('info', `✅ [BASE64_FILE_ENDPOINT] Base64 file sent successfully via WhatsApp`);

        log('info', `✅ [BASE64_FILE_ENDPOINT] Base64 file sent successfully to ${to}`);

        return immediateResponse('success', {
            status: 'sent',
            message: 'Base64 file sent successfully',
            to: to,
            filename: filename,
            file_size: fileBuffer.length,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        log('error', `❌ [BASE64_FILE_ENDPOINT] Error sending base64 file: ${error.message}`);
        log('error', `❌ [BASE64_FILE_ENDPOINT] Full error stack: ${error.stack}`);

        // Try alternative approach - send as message with document
        try {
            log('info', `🔄 [BASE64_FILE_ENDPOINT] Trying alternative document format...`);

            // Use same formatted number
            let formattedNumber = to;
            if (!formattedNumber.includes('@')) {
                formattedNumber = formattedNumber.replace(/\D/g, '');
                if (!formattedNumber.startsWith('91')) {
                    formattedNumber = '91' + formattedNumber;
                }
                formattedNumber = formattedNumber + '@s.whatsapp.net';
            }

            // Try with data URL format
            let base64String = base64_data;
            if (base64String.startsWith('data:')) {
                base64String = base64String.split(',')[1];
            }

            const altMessage = {
                document: {
                    url: `data:application/pdf;base64,${base64String}`,
                    fileName: filename,
                    mimetype: 'application/pdf'
                },
                caption: `📄 ${filename}`
            };

            await session.socket.sendMessage(formattedNumber, altMessage);
            log('info', `✅ [BASE64_FILE_ENDPOINT] Base64 file sent successfully via WhatsApp (alternative)`);

            return immediateResponse('success', {
                status: 'sent',
                message: 'Base64 file sent successfully (alternative)',
                to: to,
                filename: filename,
                timestamp: new Date().toISOString()
            });

        } catch (altError) {
            log('error', `❌ [BASE64_FILE_ENDPOINT] Alternative WhatsApp send also failed: ${altError.message}`);
            return immediateResponse('error', {
                error: 'whatsapp_send_failed',
                message: `Failed to send base64 file via WhatsApp: ${error.message}. Alternative also failed: ${altError.message}`
            }, 500);
        }
    }
});

// Send group message
app.post('/session/:deviceId/group-message', async (req, res) => {
    const { deviceId } = req.params;
    const { group_name, message } = req.body;

    log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Received group message send request`);
    log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Device: ${deviceId}, Group: ${group_name}`);
    log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Message: ${message}`);
    log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Request body keys: ${Object.keys(req.body)}`);

    // Always return a response immediately
    const immediateResponse = (status, data, statusCode = 200) => {
        log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Sending response: ${status}, status: ${statusCode}`);
        if (status === 'error') {
            return res.status(statusCode).json({
                success: false,
                error: data.error,
                message: data.message,
                timestamp: new Date().toISOString()
            });
        } else {
            return res.status(statusCode).json({
                success: true,
                result: data,
                timestamp: new Date().toISOString()
            });
        }
    };

    // Validation
    if (!group_name || !message) {
        log('error', `❌ [GROUP_MESSAGE_ENDPOINT] Missing parameters - group_name: ${!!group_name}, message: ${!!message}`);
        return immediateResponse('error', {
            error: 'missing_parameters',
            message: 'Both "group_name" and "message" are required'
        }, 400);
    }

    const session = sessions.get(deviceId);
    if (!session) {
        log('error', `❌ [GROUP_MESSAGE_ENDPOINT] Session not found for device: ${deviceId}`);
        return immediateResponse('error', {
            error: 'device_not_found',
            message: 'Device session not found'
        }, 404);
    }

    if (session.status !== 'connected') {
        log('error', `❌ [GROUP_MESSAGE_ENDPOINT] Device not connected - status: ${session.status}`);
        return immediateResponse('error', {
            error: 'device_not_active',
            message: 'Device is not connected'
        }, 400);
    }

    try {
        log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Starting group message send process`);

        // Try different methods to get chats
        let chats = [];

        // Method 1: Try to get from store
        if (session.socket.store && session.socket.store.chats) {
            chats = Array.from(session.socket.store.chats.values());
            log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Found ${chats.length} chats from store`);
        } else {
            // Method 2: Try to fetch chats directly
            try {
                const fetchedChats = await session.socket.fetchChats();
                chats = fetchedChats;
                log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Found ${chats.length} chats from fetchChats`);
            } catch (fetchError) {
                log('warn', `⚠️ [GROUP_MESSAGE_ENDPOINT] fetchChats failed: ${fetchError.message}`);

                // Method 3: Use a simple approach - try to send directly by group ID
                log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Trying direct group ID approach`);

                // Try common group ID formats
                const possibleGroupIds = [
                    group_name,
                    `${group_name}@g.us`,
                    `918767647149-${group_name}@g.us`
                ];

                for (const groupId of possibleGroupIds) {
                    try {
                        log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Trying group ID: ${groupId}`);
                        await session.socket.sendMessage(groupId, { text: message });

                        log('info', `✅ [GROUP_MESSAGE_ENDPOINT] Group message sent successfully to '${group_name}' using ID: ${groupId}`);

                        return immediateResponse('success', {
                            status: 'sent',
                            message: 'Group message sent successfully',
                            group_name: group_name,
                            group_id: groupId,
                            message: message,
                            timestamp: new Date().toISOString()
                        });
                    } catch (sendError) {
                        log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Group ID ${groupId} failed: ${sendError.message}`);
                        continue;
                    }
                }

                // If all direct attempts failed
                log('error', `❌ [GROUP_MESSAGE_ENDPOINT] All group ID attempts failed for '${group_name}'`);
                return immediateResponse('error', {
                    error: 'group_not_found',
                    message: `Group '${group_name}' not found. Tried: ${possibleGroupIds.join(', ')}`
                }, 404);
            }
        }

        if (chats.length === 0) {
            log('error', `❌ [GROUP_MESSAGE_ENDPOINT] No chats found`);
            return immediateResponse('error', {
                error: 'no_chats',
                message: 'No chats available. Please wait for chats to load or try again.'
            }, 400);
        }

        // Find the group by name
        let targetGroup = null;
        for (const chat of chats) {
            // Check if it's a group and matches the name
            if (chat.id && chat.id.endsWith('@g.us')) {
                if (chat.name === group_name || chat.id === group_name) {
                    targetGroup = chat;
                    log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Found target group: ${chat.name} (${chat.id})`);
                    break;
                }
            }
        }

        if (!targetGroup) {
            log('error', `❌ [GROUP_MESSAGE_ENDPOINT] Group '${group_name}' not found`);
            const availableGroups = chats
                .filter(c => c.id && c.id.endsWith('@g.us'))
                .map(c => c.name || c.id)
                .join(', ');

            return immediateResponse('error', {
                error: 'group_not_found',
                message: `Group '${group_name}' not found. Available groups: ${availableGroups}`
            }, 404);
        }

        // Send message to the group
        log('info', `📤 [GROUP_MESSAGE_ENDPOINT] Sending message to group: ${targetGroup.id}`);
        await session.socket.sendMessage(targetGroup.id, { text: message });

        log('info', `✅ [GROUP_MESSAGE_ENDPOINT] Group message sent successfully to '${group_name}'`);

        return immediateResponse('success', {
            status: 'sent',
            message: 'Group message sent successfully',
            group_name: group_name,
            group_id: targetGroup.id,
            message: message,
            timestamp: new Date().toISOString()
        });

    } catch (error) {
        log('error', `❌ [GROUP_MESSAGE_ENDPOINT] Error sending group message: ${error.message}`);
        log('error', `❌ [GROUP_MESSAGE_ENDPOINT] Full error stack: ${error.stack}`);
        return immediateResponse('error', {
            error: 'send_failed',
            message: `Failed to send group message: ${error.message}`
        }, 500);
    }
});

// Get all groups
app.get('/session/:deviceId/groups', async (req, res) => {
    const { deviceId } = req.params;

    log('info', `📤 [GROUPS_ENDPOINT] Received get all groups request`);
    log('info', `📤 [GROUPS_ENDPOINT] Device: ${deviceId}`);

    // Always return a response immediately
    const immediateResponse = (status, data, statusCode = 200) => {
        log('info', `📤 [GROUPS_ENDPOINT] Sending response: ${status}, status: ${statusCode}`);
        if (status === 'error') {
            return res.status(statusCode).json({
                success: false,
                error: data.error,
                message: data.message,
                timestamp: new Date().toISOString()
            });
        } else {
            return res.status(statusCode).json({
                success: true,
                result: data,
                timestamp: new Date().toISOString()
            });
        }
    };

    const session = sessions.get(deviceId);
    if (!session) {
        log('error', `❌ [GROUPS_ENDPOINT] Session not found for device: ${deviceId}`);
        return immediateResponse('error', {
            error: 'device_not_found',
            message: 'Device session not found'
        }, 404);
    }

    // Check if device is connected - be more lenient with connection check
    const isConnected = session.status === 'connected' ||
        (session.socket && session.socket.ws && session.socket.ws.readyState === 1);

    if (!isConnected) {
        log('error', `❌ [GROUPS_ENDPOINT] Device not connected - status: ${session.status}, ws state: ${session.socket?.ws?.readyState}`);
        return immediateResponse('error', {
            error: 'device_not_active',
            message: 'Device is not connected'
        }, 400);
    }

    try {
        log('info', `📤 [GROUPS_ENDPOINT] Starting get all groups process`);

        // Try different methods to get chats
        let chats = [];

        // Method 1: Try to get from store
        if (session.socket.store && session.socket.store.chats) {
            chats = Array.from(session.socket.store.chats.values());
            log('info', `📤 [GROUPS_ENDPOINT] Found ${chats.length} chats from store`);
        } else {
            log('warn', `⚠️ [GROUPS_ENDPOINT] Store not available, trying alternative methods`);

            // Method 2: Try to use session.chats if available
            if (session.socket.chats) {
                chats = Array.from(session.socket.chats.values());
                log('info', `📤 [GROUPS_ENDPOINT] Found ${chats.length} chats from session.chats`);
            } else {
                // Method 3: Return empty result for now
                log('warn', `⚠️ [GROUPS_ENDPOINT] No chats available, returning empty result`);
                return immediateResponse('success', {
                    groups: [],
                    total: 0,
                    message: "No chats available yet. Please try again later."
                });
            }
        }

        // Filter only groups
        const groups = chats.filter(chat =>
            chat.id && chat.id.endsWith('@g.us')
        ).map(chat => ({
            id: chat.id,
            name: chat.name || chat.id,
            subject: chat.subject || chat.name || chat.id,
            desc: chat.desc || '',
            owner: chat.owner || '',
            creation: chat.creation || null,
            participants: chat.participants?.length || 0,
            isAdmin: chat.isAdmin || false
        }));

        log('info', `✅ [GROUPS_ENDPOINT] Found ${groups.length} groups`);

        return immediateResponse('success', {
            groups: groups,
            total: groups.length
        });

    } catch (error) {
        log('error', `❌ [GROUPS_ENDPOINT] Error getting groups: ${error.message}`);
        log('error', `❌ [GROUPS_ENDPOINT] Full error stack: ${error.stack}`);
        return immediateResponse('error', {
            error: 'fetch_failed',
            message: `Failed to get groups: ${error.message}`
        }, 500);
    }
});

// Get group members
app.post('/session/:deviceId/group-members', async (req, res) => {
    const { deviceId } = req.params;
    const { group_name } = req.body;

    log('info', `📤 [GROUP_MEMBERS_ENDPOINT] Received get group members request`);
    log('info', `📤 [GROUP_MEMBERS_ENDPOINT] Device: ${deviceId}, Group: ${group_name}`);

    // Always return a response immediately
    const immediateResponse = (status, data, statusCode = 200) => {
        log('info', `📤 [GROUP_MEMBERS_ENDPOINT] Sending response: ${status}, status: ${statusCode}`);
        if (status === 'error') {
            return res.status(statusCode).json({
                success: false,
                error: data.error,
                message: data.message,
                timestamp: new Date().toISOString()
            });
        } else {
            return res.status(statusCode).json({
                success: true,
                result: data,
                timestamp: new Date().toISOString()
            });
        }
    };

    // Validation
    if (!group_name) {
        log('error', `❌ [GROUP_MEMBERS_ENDPOINT] Missing group_name parameter`);
        return immediateResponse('error', {
            error: 'missing_parameters',
            message: 'Group name is required'
        }, 400);
    }

    const session = sessions.get(deviceId);
    if (!session) {
        log('error', `❌ [GROUP_MEMBERS_ENDPOINT] Session not found for device: ${deviceId}`);
        return immediateResponse('error', {
            error: 'device_not_found',
            message: 'Device session not found'
        }, 404);
    }

    if (session.status !== 'connected') {
        log('error', `❌ [GROUP_MEMBERS_ENDPOINT] Device not connected - status: ${session.status}`);
        return immediateResponse('error', {
            error: 'device_not_active',
            message: 'Device is not connected'
        }, 400);
    }

    try {
        log('info', `📤 [GROUP_MEMBERS_ENDPOINT] Starting get group members process`);

        // Try different methods to get chats
        let chats = [];

        // Method 1: Try to get from store
        if (session.socket.store && session.socket.store.chats) {
            chats = Array.from(session.socket.store.chats.values());
            log('info', `📤 [GROUP_MEMBERS_ENDPOINT] Found ${chats.length} chats from store`);
        } else {
            log('warn', `⚠️ [GROUP_MEMBERS_ENDPOINT] Store not available, trying alternative methods`);

            // Method 2: Try to use session.chats if available
            if (session.socket.chats) {
                chats = Array.from(session.socket.chats.values());
                log('info', `📤 [GROUP_MEMBERS_ENDPOINT] Found ${chats.length} chats from session.chats`);
            } else {
                // Method 3: Return empty result for now
                log('warn', `⚠️ [GROUP_MEMBERS_ENDPOINT] No chats available, returning empty result`);
                return immediateResponse('error', {
                    error: 'no_chats',
                    message: 'No chats available yet. Please try again later.'
                }, 400);
            }
        }

        // Find the target group
        let targetGroup = null;
        for (const chat of chats) {
            // Check if it's a group and matches the name
            if (chat.id && chat.id.endsWith('@g.us')) {
                if (chat.name === group_name || chat.id === group_name || chat.subject === group_name) {
                    targetGroup = chat;
                    log('info', `📤 [GROUP_MEMBERS_ENDPOINT] Found target group: ${chat.name || chat.subject} (${chat.id})`);
                    break;
                }
            }
        }

        if (!targetGroup) {
            log('error', `❌ [GROUP_MEMBERS_ENDPOINT] Group '${group_name}' not found`);
            return immediateResponse('error', {
                error: 'group_not_found',
                message: `Group '${group_name}' not found`
            }, 404);
        }

        // Get group metadata
        const groupMetadata = await session.socket.groupMetadata(targetGroup.id);

        const members = groupMetadata.participants.map(participant => ({
            id: participant.id,
            name: participant.name || participant.id.split('@')[0],
            isAdmin: participant.admin === 'admin' || participant.admin === 'superadmin',
            isSuperAdmin: participant.admin === 'superadmin'
        }));

        log('info', `✅ [GROUP_MEMBERS_ENDPOINT] Found ${members.length} members for group '${group_name}'`);

        return immediateResponse('success', {
            group_id: targetGroup.id,
            group_name: targetGroup.name || targetGroup.subject,
            members: members,
            total: members.length
        });

    } catch (error) {
        log('error', `❌ [GROUP_MEMBERS_ENDPOINT] Error getting group members: ${error.message}`);
        log('error', `❌ [GROUP_MEMBERS_ENDPOINT] Full error stack: ${error.stack}`);
        return immediateResponse('error', {
            error: 'fetch_failed',
            message: `Failed to get group members: ${error.message}`
        }, 500);
    }
});

// Check message status
app.get('/session/:deviceId/message/:messageId/status', (req, res) => {
    const { deviceId, messageId } = req.params;

    const session = sessions.get(deviceId);
    if (!session) {
        return res.status(404).json({
            error: 'device_not_found',
            message: 'Device session not found'
        });
    }

    if (!session.messageStatus || !session.messageStatus.has(messageId)) {
        return res.status(404).json({
            error: 'message_not_found',
            message: 'Message status not found'
        });
    }

    const status = session.messageStatus.get(messageId);
    res.json({
        messageId,
        deviceId,
        ...status,
        timestamp: new Date().toISOString()
    });
});

// Reconnect device
app.post('/session/:deviceId/reconnect', async (req, res) => {
    const { deviceId } = req.params;

    log('info', `Manual reconnect requested for: ${deviceId}`);

    const oldSession = sessions.get(deviceId);
    if (oldSession?.socket) {
        try {
            oldSession.socket.ev.removeAllListeners();
            oldSession.socket.end(undefined);
        } catch (e) {
            log('warn', `Error closing old socket for ${deviceId}`, e);
        }
    }

    sessions.delete(deviceId);
    qrCache.delete(deviceId);
    connectionPromises.delete(deviceId);

    try {
        await initSession(deviceId);
        res.json({
            status: 'reconnecting',
            deviceId,
            message: 'Reconnection initiated'
        });
    } catch (error) {
        log('error', `Failed to start reconnection for ${deviceId}`, error);
        res.status(500).json({
            status: 'error',
            message: 'Reconnection failed'
        });
    }
});

// Delete session
app.delete('/session/:deviceId', async (req, res) => {
    const { deviceId } = req.params;

    log('info', `Session deletion requested for: ${deviceId}`);

    try {
        const session = sessions.get(deviceId);

        if (session && session.socket) {
            // Close WhatsApp connection
            await session.socket.logout();
            session.socket.end();
        }

        // Clean up session data
        sessions.delete(deviceId);
        qrCache.delete(deviceId);
        connectionPromises.delete(deviceId);

        // Delete session directory
        try {
            fs.rmSync(path.join(SESSION_DIR, deviceId), { recursive: true, force: true });
            log('info', `Session directory deleted for: ${deviceId}`);
        } catch (e) {
            log('warn', `Failed to delete session dir for ${deviceId}`, e);
        }

        res.json({
            status: 'deleted',
            deviceId,
            message: 'Session deleted successfully'
        });

    } catch (error) {
        log('error', `Failed to delete session for ${deviceId}`, error);
        res.status(500).json({
            status: 'error',
            message: 'Session deletion failed'
        });
    }
});

// Create group
app.post('/session/:deviceId/create-group', async (req, res) => {
    const { deviceId } = req.params;
    const { group_name, description } = req.body;

    log('info', `📥 [CREATE_GROUP] Creating group '${group_name}' from device ${deviceId}`);

    // Validation
    if (!group_name) {
        return res.status(400).json({
            success: false,
            error: 'missing_parameters',
            message: 'Group name is required'
        });
    }

    const session = sessions.get(deviceId);
    if (!session) {
        return res.status(404).json({
            success: false,
            error: 'device_not_found',
            message: 'Device session not found'
        });
    }

    if (session.status !== 'connected') {
        return res.status(400).json({
            success: false,
            error: 'device_not_connected',
            status: session.status,
            message: 'Device is not connected'
        });
    }

    try {
        log('info', `📥 [CREATE_GROUP] Creating group with name: ${group_name}`);

        // Create group using Baileys group creation
        const groupMetadata = await session.socket.groupCreate(group_name, []);

        log('info', `✅ [CREATE_GROUP] Group created successfully: '${group_name}'`);

        return res.json({
            success: true,
            result: {
                groupId: groupMetadata.id,
                subject: groupMetadata.subject,
                owner: groupMetadata.owner,
                creation: groupMetadata.creation,
                participants: groupMetadata.participants
            },
            message: `Group '${group_name}' created successfully`
        });

    } catch (error) {
        log('error', `❌ [CREATE_GROUP] Failed to create group: ${error.message}`);
        return res.status(500).json({
            success: false,
            error: 'group_creation_failed',
            message: `Failed to create group: ${error.message}`
        });
    }
});

// Add contacts to group
app.post('/session/:deviceId/group/:groupId/contacts', async (req, res) => {
    const { deviceId, groupId } = req.params;
    const { contacts } = req.body.request || {};

    log('info', `📥 [GROUP_CONTACTS_ENDPOINT] Adding ${contacts.length} contacts to group ${groupId} from device ${deviceId}`);

    // Validation
    if (!contacts || !Array.isArray(contacts) || contacts.length === 0) {
        return res.status(400).json({
            success: false,
            error: 'missing_contacts',
            message: 'Contacts array is required'
        });
    }

    const session = sessions.get(deviceId);
    if (!session) {
        return res.status(404).json({
            success: false,
            error: 'device_not_found',
            message: 'Device session not found'
        });
    }

    if (session.status !== 'connected') {
        return res.status(400).json({
            success: false,
            error: 'device_not_connected',
            status: session.status,
            message: 'Device is not connected'
        });
    }

    try {
        log('info', `📥 [GROUP_CONTACTS_ENDPOINT] Starting to add ${contacts.length} contacts to group ${groupId}`);

        const addedContacts = [];
        let successCount = 0;
        let failCount = 0;

        for (const contact of contacts) {
            try {
                const phoneNumber = contact.phone.includes('@s.whatsapp.net')
                    ? contact.phone
                    : `${contact.phone.replace(/\D/g, '')}@s.whatsapp.net`;

                log('info', `📥 [GROUP_CONTACTS_ENDPOINT] Adding ${contact.name} (${phoneNumber}) to group ${groupId}`);

                // Add participant to group using Baileys (try groupAdd first)
                let result;
                try {
                    result = await session.socket.groupParticipantsUpdate(
                        groupId,
                        [phoneNumber]
                    );
                    log('info', `📥 [GROUP_CONTACTS_ENDPOINT] Added ${contact.name} using groupParticipantsUpdate`);
                } catch (groupError) {
                    log('error', `❌ [GROUP_CONTACTS_ENDPOINT] Group operation failed: ${groupError.message}`);
                    result = null;
                }

                if (result) {
                    addedContacts.push({
                        name: contact.name,
                        phone: contact.phone,
                        group_id: groupId,
                        status: 'added'
                    });
                    successCount++;
                    log('info', `✅ [GROUP_CONTACTS_ENDPOINT] Successfully added ${contact.name} to group`);
                } else {
                    addedContacts.push({
                        name: contact.name,
                        phone: contact.phone,
                        group_id: groupId,
                        status: 'failed'
                    });
                    failCount++;
                    log('error', `❌ [GROUP_CONTACTS_ENDPOINT] Failed to add ${contact.name} to group`);
                }

                // Add delay to avoid rate limiting
                await new Promise(resolve => setTimeout(resolve, 1000));

            } catch (error) {
                addedContacts.push({
                    name: contact.name,
                    phone: contact.phone,
                    group_id: groupId,
                    status: 'failed',
                    error: error.message
                });
                failCount++;
                log('error', `❌ [GROUP_CONTACTS_ENDPOINT] Error adding ${contact.name}: ${error.message}`);
            }
        }

        log('info', `✅ [GROUP_CONTACTS_ENDPOINT] Completed: ${successCount} added, ${failCount} failed`);

        return res.json({
            success: true,
            added_count: successCount,
            failed_count: failCount,
            contacts: addedContacts,
            device_id: deviceId,
            message: `Added ${successCount} contacts to group successfully`
        });

    } catch (error) {
        log('error', `❌ [GROUP_CONTACTS_ENDPOINT] Error adding contacts to group: ${error.message}`);
        return res.status(500).json({
            success: false,
            error: 'group_contact_addition_failed',
            message: `Failed to add contacts to group: ${error.message}`
        });
    }
});

/* =========================
   FRONTEND API ROUTES (Proxy)
========================= */

// Proxy any other requests to Next.js development server if available
app.use('/api/*', (req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
});

/**
 * Checks if backend is available before proceeding
 */
async function waitForBackend(maxRetries = 10) {
    const backendUrl = process.env.BACKEND_URL || 'http://127.0.0.1:8000';
    for (let i = 0; i < maxRetries; i++) {
        try {
            log('info', `🔍 [${i + 1}/${maxRetries}] Checking backend availability at ${backendUrl}/health...`);
            await axios.get(`${backendUrl}/health`, { timeout: 3000 });
            log('info', `✅ Backend is UP and reachable.`);
            return true;
        } catch (err) {
            log('warn', `⚠️ Backend unreachable (${err.message}). Retrying in 5s...`);
            await new Promise(r => setTimeout(r, 5000));
        }
    }
    log('error', `🛑 Backend still unreachable after ${maxRetries} attempts. Proceeding with caution.`);
    return false;
}

/* =========================
   STARTUP & INITIALIZATION
   ========================= */
async function startServer() {
    try {
        // Load baileys first
        await loadBaileys();

        // Ensure sessions directory exists
        if (!fs.existsSync(SESSION_DIR)) {
            fs.mkdirSync(SESSION_DIR, { recursive: true });
            log('info', `Created sessions directory: ${SESSION_DIR}`);
        }

        // Start Express server
        app.listen(WHATSAPP_ENGINE_PORT, '0.0.0.0', async () => {
            log('info', `🚀 WhatsApp Engine Server STARTED`);
            log('info', `📡 Engine running on port ${WHATSAPP_ENGINE_PORT}`);
            log('info', `📱 WhatsApp Engine initialized`);

            // Check if backend is available before restoring sessions
            await waitForBackend(5);

            // Mark engine as initialized
            isEngineInitialized = true;

            // Restore existing sessions
            restoreSessions();
        });

        // Log engine status every 5 minutes
        setInterval(() => {
            const connectedCount = [...sessions.values()].filter(s => s.status === 'connected').length;
            const qrReadyCount = [...sessions.values()].filter(s => s.status === 'qr_ready').length;

            log('info', '📊 Engine Status Check', {
                sessions: sessions.size,
                connected: connectedCount,
                qr_ready: qrReadyCount,
                uptime: process.uptime(),
            });
        }, 300000);

    } catch (error) {
        log('error', 'Failed to start server', error);
        process.exit(1);
    }
}

// Start the server
startServer();

// Graceful shutdown
process.on('SIGINT', () => {
    log('info', '🛑 SIGINT received - shutting down gracefully');
    process.exit(0);
});

process.on('SIGTERM', () => {
    log('info', '🛑 SIGTERM received - shutting down gracefully');
    process.exit(0);
});
