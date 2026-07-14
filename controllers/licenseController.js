const License = require('../models/License');
const ActivationLog = require('../models/ActivationLog');
const forge = require('node-forge');
const fs = require('fs');
const path = require('path');
const { Op } = require('sequelize');
const mailService = require('../services/mailService');

// Load Private Key with safety check
let privateKey;
try {
    const keyPath = path.join(__dirname, '../keys/private_key.pem');
    if (fs.existsSync(keyPath)) {
        const privateKeyPem = fs.readFileSync(keyPath, 'utf8');
        privateKey = forge.pki.privateKeyFromPem(privateKeyPem);
    }
} catch (err) {
    console.error('❌ CRITICAL: Failed to load RSA Private Key. Licenses cannot be signed.');
}

/**
 * Helper to log license activities
 */
const logActivity = async (req, license, action, status, message) => {
    try {
        await ActivationLog.create({
            licenseKey: license ? license.key : (req.body.licenseKey || 'UNKNOWN'),
            hwid: req.body.hwid || 'UNKNOWN',
            ipAddress: req.ip,
            action,
            status,
            message,
            userEmail: license ? license.customerEmail : null,
            organizationName: license ? license.organizationName : null
        });
    } catch (err) {
        console.error('Logging error:', err);
    }
};

/**
 * Validates the license and signs a certificate for the client
 */
exports.activate = async (req, res) => {
    const { licenseKey, hwid } = req.body;

    if (!licenseKey || !hwid) {
        return res.status(400).json({ success: false, message: 'License key and Hardware ID are required.' });
    }

    try {
        const license = await License.findOne({ where: { key: licenseKey } });

        if (!license) {
            await logActivity(req, null, 'activate', 'failure', 'License key not found');
            return res.status(404).json({ success: false, message: 'License key not found. Please check your spelling.' });
        }

        // Validation Logic
        if (license.status === 'revoked') {
            await logActivity(req, license, 'activate', 'failure', 'License revoked');
            return res.status(403).json({ success: false, message: 'This license has been revoked. Contact support.' });
        }

        if (license.hwid && license.hwid !== hwid) {
            await logActivity(req, license, 'activate', 'failure', 'Hardware ID mismatch');
            return res.status(403).json({ success: false, message: 'This license is already active on another device.' });
        }

        const now = new Date();
        if (license.expiry && new Date(license.expiry) < now) {
            license.status = 'expired';
            await license.save();
            await logActivity(req, license, 'activate', 'failure', 'License expired');
            return res.status(403).json({ success: false, message: 'Your license expired on ' + new Date(license.expiry).toLocaleDateString() });
        }

        // Bind HWID if first time
        if (!license.hwid) {
            license.hwid = hwid;
            license.status = 'active';
            license.activatedAt = now;
            await license.save();
        }

        // Sign the certificate
        if (!privateKey) {
            return res.status(500).json({ success: false, message: 'Server configuration error (Keys missing).' });
        }

        const payload = JSON.stringify({
            licenseKey: license.key,
            hwid: license.hwid,
            expiry: license.expiry,
            plan: license.planType,
            issuedAt: now.toISOString()
        });

        const md = forge.md.sha256.create();
        md.update(payload, 'utf8');
        const signature = forge.util.encode64(privateKey.sign(md));

        await logActivity(req, license, 'activate', 'success', 'License activated successfully');
        console.log(`✅ Activated: ${licenseKey} for HWID: ${hwid}`);
        return res.json({ success: true, certificate: { payload, signature } });

    } catch (error) {
        console.error('Activation error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error during activation.' });
    }
};

/**
 * Periodically re-signs a certificate to update local state (e.g. renewals)
 */
exports.sync = async (req, res) => {
    const { licenseKey, hwid } = req.body;
    
    if (!licenseKey || !hwid) return res.status(400).json({ success: false });

    try {
        const license = await License.findOne({ where: { key: licenseKey, hwid: hwid } });
        
        if (!license || license.status !== 'active') {
            await logActivity(req, license, 'sync', 'failure', 'Invalid or inactive license');
            return res.status(403).json({ success: false, message: 'Invalid or inactive license.' });
        }

        const payload = JSON.stringify({
            licenseKey: license.key,
            hwid: license.hwid,
            expiry: license.expiry,
            plan: license.planType,
            issuedAt: new Date().toISOString()
        });

        const md = forge.md.sha256.create();
        md.update(payload, 'utf8');
        const signature = forge.util.encode64(privateKey.sign(md));

        await logActivity(req, license, 'sync', 'success', 'License synced successfully');
        return res.json({ success: true, certificate: { payload, signature } });
    } catch (error) {
        console.error('Sync error:', error);
        return res.status(500).json({ success: false });
    }
};

/**
 * Lists all licenses for the Admin Dashboard
 */
exports.list = async (req, res) => {
    try {
        const licenses = await License.findAll({ 
            order: [['createdAt', 'DESC']],
            limit: 1000 
        });
        return res.json({ success: true, licenses });
    } catch (err) {
        console.error('List error:', err);
        return res.status(500).json({ success: false, message: 'Failed to fetch licenses.' });
    }
};

/**
 * Generates a batch of new license keys
 */
exports.generate = async (req, res) => {
    const { organizationName, userCount, email, planType, billingCycle, expiryMonths } = req.body;
    
    if (!email) return res.status(400).json({ success: false, message: 'Customer email is required.' });
    if (!organizationName) return res.status(400).json({ success: false, message: 'Organization name is required.' });

    const keys = [];
    const expiry = new Date();
    expiry.setMonth(expiry.getMonth() + (expiryMonths || 12));

    try {
        const count = parseInt(userCount || 1);
        const batchCount = Math.min(count, 100); // Increased limit to 100

        for (let i = 0; i < batchCount; i++) {
            const key = `POS-${Math.random().toString(36).substr(2, 9).toUpperCase()}`;
            await License.create({ 
                key, 
                organizationName,
                customerEmail: email, 
                planType: planType || 'Essentials',
                billingCycle: billingCycle || 'Yearly',
                expiry, 
                status: 'pending' 
            });
            keys.push(key);
        }
        
        console.log(`🎁 Generated ${batchCount} keys for ${organizationName} (${email})`);
        
        // Send Email to customer
        await mailService.sendLicenseEmail(email, keys, planType || 'Essentials', organizationName, new Date());

        return res.json({ success: true, keys });
    } catch (err) {
        console.error('Generation error:', err);
        return res.status(500).json({ success: false, message: 'Failed to generate keys.' });
    }
};

/**
 * Resets the hardware lock for a license key
 */
exports.reset = async (req, res) => {
    const { licenseKey } = req.body;
    
    if (!licenseKey) return res.status(400).json({ success: false, message: 'License key is required.' });

    try {
        const license = await License.findOne({ where: { key: licenseKey } });
        if (license) {
            license.hwid = null;
            license.status = 'pending';
            await license.save();
            console.log(`🔄 Reset HWID for: ${licenseKey}`);
            return res.json({ success: true, message: 'Hardware ID reset successfully. Customer can now activate on a new device.' });
        }
        return res.status(404).json({ success: false, message: 'License key not found.' });
    } catch (err) {
        console.error('Reset error:', err);
        return res.status(500).json({ success: false, message: 'Failed to reset hardware lock.' });
    }
};

/**
 * Renews a license by extending the expiry date.
 * If the license is still active, extends from the current expiry.
 * If already expired, extends from today.
 */
exports.renew = async (req, res) => {
    const { licenseKey, additionalMonths, lifetime } = req.body;

    if (!licenseKey) {
        return res.status(400).json({ success: false, message: 'License key is required.' });
    }

    try {
        const license = await License.findOne({ where: { key: licenseKey } });

        if (!license) {
            return res.status(404).json({ success: false, message: 'License key not found.' });
        }

        if (license.status === 'revoked') {
            return res.status(403).json({ success: false, message: 'Cannot renew a revoked license.' });
        }

        const previousExpiry = license.expiry;

        if (lifetime === true) {
            // Lifetime: clear the expiry entirely
            license.expiry = null;
            license.billingCycle = 'Lifetime';
            license.status = 'active';
            await license.save();

            await logActivity(req, license, 'renew', 'success',
                `License upgraded to Lifetime. Previous expiry: ${previousExpiry ? new Date(previousExpiry).toLocaleDateString() : 'N/A'}`
            );
            console.log(`♾ Upgraded to Lifetime: ${licenseKey}`);
            return res.json({
                success: true,
                message: 'License upgraded to Lifetime successfully.',
                newExpiry: null,
                previousExpiry: previousExpiry
            });
        }

        const months = parseInt(additionalMonths) || 12;
        if (months < 1 || months > 120) {
            return res.status(400).json({ success: false, message: 'Additional months must be between 1 and 120.' });
        }

        // Extend from current expiry if still in the future, otherwise extend from today
        const baseDate = (license.expiry && new Date(license.expiry) > new Date())
            ? new Date(license.expiry)
            : new Date();

        baseDate.setMonth(baseDate.getMonth() + months);

        license.expiry = baseDate;
        license.status = 'active';
        await license.save();

        await logActivity(req, license, 'renew', 'success',
            `License renewed for ${months} month(s). Previous expiry: ${previousExpiry ? new Date(previousExpiry).toLocaleDateString() : 'N/A'} → New expiry: ${baseDate.toLocaleDateString()}`
        );

        console.log(`🔁 Renewed: ${licenseKey} for ${months} month(s). New expiry: ${baseDate.toISOString()}`);
        return res.json({
            success: true,
            message: `License renewed successfully for ${months} month(s).`,
            newExpiry: baseDate.toISOString(),
            previousExpiry: previousExpiry
        });

    } catch (err) {
        console.error('Renewal error:', err);
        return res.status(500).json({ success: false, message: 'Failed to renew license.' });
    }
};

/**
 * Returns full per-license renewal history for the Renewal History sheet.
 * Groups all activate + renew events by license key and joins current License state.
 */
exports.renewalHistory = async (req, res) => {
    try {
        const [licenses, logs] = await Promise.all([
            License.findAll({ order: [['createdAt', 'ASC']] }),
            ActivationLog.findAll({
                where: { action: ['activate', 'renew'] },
                order: [['createdAt', 'ASC']]
            })
        ]);

        // Index logs by licenseKey
        const logsByKey = {};
        logs.forEach(log => {
            if (!logsByKey[log.licenseKey]) logsByKey[log.licenseKey] = [];
            logsByKey[log.licenseKey].push(log);
        });

        // Build per-license history record
        const history = licenses.map(lic => {
            const events = (logsByKey[lic.key] || []).map(log => ({
                date: log.createdAt,
                action: log.action,
                status: log.status,
                message: log.message || '',
                ipAddress: log.ipAddress || 'N/A'
            }));

            // Count how many successful renewals have occurred
            const renewalCount = events.filter(e => e.action === 'renew' && e.status === 'success').length;
            const firstActivation = events.find(e => e.action === 'activate' && e.status === 'success');

            return {
                key: lic.key,
                organizationName: lic.organizationName || 'Individual',
                customerEmail: lic.customerEmail,
                planType: lic.planType,
                billingCycle: lic.billingCycle,
                status: lic.status,
                hwid: lic.hwid,
                createdAt: lic.createdAt,
                activatedAt: lic.activatedAt || (firstActivation ? firstActivation.date : null),
                expiry: lic.expiry,
                renewalCount,
                events
            };
        });

        // Summary stats
        const totalRenewals = history.reduce((sum, l) => sum + l.renewalCount, 0);
        const expiringSoon = history.filter(l => {
            if (!l.expiry) return false;
            const daysLeft = Math.ceil((new Date(l.expiry) - new Date()) / (1000 * 60 * 60 * 24));
            return daysLeft >= 0 && daysLeft <= 30;
        }).length;

        return res.json({
            success: true,
            summary: {
                totalLicenses: licenses.length,
                totalRenewals,
                expiringSoon,
                activeLicenses: licenses.filter(l => l.status === 'active').length,
                lifetimeLicenses: licenses.filter(l => l.billingCycle === 'Lifetime').length
            },
            history
        });
    } catch (err) {
        console.error('Renewal history error:', err);
        return res.status(500).json({ success: false, message: 'Failed to fetch renewal history.' });
    }
};

/**
 * Fetches all activation logs for the Admin Dashboard
 */
exports.logs = async (req, res) => {
    try {
        const logs = await ActivationLog.findAll({
            order: [['createdAt', 'DESC']],
            limit: 1000
        });
        return res.json({ success: true, logs });
    } catch (err) {
        console.error('Logs fetch error:', err);
        return res.status(500).json({ success: false, message: 'Failed to fetch logs.' });
    }
};

/**
 * Fetches activation logs for a specific license key
 */
exports.getLicenseLogs = async (req, res) => {
    try {
        const { key } = req.params;
        const logs = await ActivationLog.findAll({
            where: { licenseKey: key },
            order: [['createdAt', 'DESC']]
        });
        return res.json({ success: true, logs });
    } catch (err) {
        console.error('License logs fetch error:', err);
        return res.status(500).json({ success: false, message: 'Failed to fetch license logs.' });
    }
};
