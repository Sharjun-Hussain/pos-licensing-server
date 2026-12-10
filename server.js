require('dotenv').config();
const express = require('express');
const path = require('path');
const bodyParser = require('body-parser');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const sequelize = require('./config/db');

const logger = require('./utils/logger');
require('./services/backupService'); // Start Automated DB Backups
const app = express();
app.set('trust proxy', 1);

const SECRET_TOKEN = process.env.APP_SECRET_TOKEN || 'INZEEDO_SECURE_2026_PROD';

// Security Middlewares
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            ...helmet.contentSecurityPolicy.getDefaultDirectives(),
            "script-src": ["'self'", "'unsafe-inline'", "cdn.tailwindcss.com"],
            "script-src-attr": ["'unsafe-inline'"],
            "style-src": ["'self'", "'unsafe-inline'", "cdnjs.cloudflare.com", "fonts.googleapis.com"],
            "font-src": ["'self'", "cdnjs.cloudflare.com", "fonts.gstatic.com"],
            "img-src": ["'self'", "data:", "https:"]
        },
    },
}));
app.use(cors());
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, 'public')));

// Security & Professional Logger Middleware
app.use((req, res, next) => {
    const token = req.headers['x-inzeedo-token'];
    
    // Log every request
    logger.info(`${req.method} ${req.url} - IP: ${req.ip} - Token: ${token ? 'Present' : 'Missing'}`);

    if (req.path === '/activate' || req.path === '/sync') {
        if (token !== SECRET_TOKEN) {
            logger.warn(`🚫 Unauthorized access attempt from ${req.ip} - Invalid Token`);
            return res.status(401).json({ success: false, message: 'Unauthorized access.' });
        }
    }
    next();
});

// Rate Limiting (Prevent brute force on activation, sync, and admin auth)
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // limit each IP to 100 requests per windowMs
    message: { success: false, message: 'Too many requests, please try again later.' }
});
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    message: { success: false, message: 'Too many login attempts, please try again later.' }
});
app.use('/activate', limiter);
app.use('/sync', limiter);
app.use('/auth/login', authLimiter);

// Routes
app.get('/', (req, res) => res.redirect('/admin.html'));
app.use('/', require('./routes/licenseRoutes'));
app.use('/auth', require('./routes/authRoutes'));

const PORT = process.env.PORT || 5050;

// Safe SQLite column migration for existing databases
async function ensureSchemaColumns() {
    const cols = [
        "ALTER TABLE Licenses ADD COLUMN maxDevices INTEGER NOT NULL DEFAULT 1;",
        "ALTER TABLE Licenses ADD COLUMN maxServers INTEGER NOT NULL DEFAULT 1;",
        "ALTER TABLE Licenses ADD COLUMN serverHwid TEXT;",
        "ALTER TABLE Licenses ADD COLUMN devices TEXT NOT NULL DEFAULT '[]';",
        "ALTER TABLE Licenses ADD COLUMN graceDays INTEGER NOT NULL DEFAULT 7;"
    ];
    for (const sql of cols) {
        try { await sequelize.query(sql); } catch { /* column already exists */ }
    }
}

// Database Sync and Start
sequelize.sync().then(async () => {
    await ensureSchemaColumns();
    app.listen(PORT, () => {
        console.log(`✅ Super Secure License Server running on port ${PORT}`);
        console.log(`🚀 MVC Architecture Active.`);
    });
});
